import { createPlan, assignSubscription } from '../subscriptions/manager'
import { listUserUsage } from '../users/manager'
import { emptyUsage } from '../providers/types'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

// Opt-in against a local disposable database. Every run owns a unique schema.
const database = vi.hoisted(() => {
  const raw = process.env.TEST_DATABASE_URL
  if (!raw) return null
  const url = new URL(raw)
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || !url.pathname.endsWith('_test')) {
    throw new Error('TEST_DATABASE_URL must identify a local *_test database')
  }
  const schema = `qa_${Date.now()}_${Math.random().toString(16).slice(2)}`
  url.searchParams.set('options', `-c search_path=${schema}`)
  return { url: url.toString(), schema }
})

vi.mock('../config', async importOriginal => {
  const original = await importOriginal<typeof import('../config')>()
  return { ...original, config: { ...original.config, DATABASE_URL: database?.url ?? original.config.DATABASE_URL } }
})

import { db, pool } from '../db/index'
import { initDb } from '../db/init'
import { accounts } from '../db/schema'
import { accountAvailability, clearObservedClaudeCooldown, clearExpiredAccountCooldowns, disableAccount, markAccountUsed, penalizeAccount, penalizeAccountModel, pickAccount } from './scheduler'
import { createGroup, deleteGroup, listGroups, updateGroup } from './groups'
import { accountHealth } from './health'
import { createApiKey, findApiKeyBySecret } from '../keys/manager'
import { cachedAntigravityModels } from './antigravityModels'
import { setAccountGroups } from './groups'
import { cachedAccountCatalogs, catalogSourceKey } from './modelCatalog'
import { initPricing, reloadPricing, resolvePrice } from '../usage/pricing'
import { parseNativeImageUsage } from '../providers/openai/directImages'
import { listRequestLogs } from '../usage/requestLogs'
import { recordUsage } from '../usage/recorder'
import { dashboardRecentLogs } from '../usage/stats'
import { createAccount, ensureFreshToken, getAccount, refreshAccountToken } from './manager'
import { getProvider } from '../providers/registry'
import { decrypt, encrypt } from '../crypto'
import { PermanentRefreshError } from './refreshErrors'

describe.runIf(database)('upstream update database regressions', () => {
  beforeAll(async () => {
    await pool.query(`CREATE SCHEMA ${database!.schema}`)
    await initDb()
  })
  afterAll(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS ${database!.schema} CASCADE`)
    await pool.end()
  })

  it('uses tokens committed by another replica while waiting for the account row lock', async () => {
    const { id } = await createAccount({ provider: 'openai', name: 'refresh waiting',
      tokens: { accessToken: 'old-access', refreshToken: 'old-refresh', expiresAt: Date.now() - 1 } })
    const refresh = vi.spyOn(getProvider('openai')!, 'refreshToken').mockRejectedValue(new Error('refresh_token_reused'))
    const transaction = vi.spyOn(db, 'transaction')
    const worker = await pool.connect()
    await worker.query('BEGIN')
    await worker.query('SELECT id FROM accounts WHERE id = $1 FOR UPDATE', [id])
    const pending = refreshAccountToken(id).then(token => ({ token }), error => ({ error }))
    try {
      await vi.waitFor(() => expect(transaction).toHaveBeenCalled())
      await worker.query('UPDATE accounts SET oauth_access_token = $2, oauth_refresh_token = $3, token_expires_at = $4 WHERE id = $1',
        [id, encrypt('other-worker-access'), encrypt('other-worker-refresh'), Date.now() + 3600000])
      await worker.query('COMMIT')
      expect(await pending).toEqual({ token: 'other-worker-access' })
      expect(refresh).not.toHaveBeenCalled()
      expect((await getAccount(id))?.status).toBe('active')
    } finally {
      await worker.query('ROLLBACK')
      worker.release()
      await pending
      await pool.query('DELETE FROM accounts WHERE id = $1', [id])
      transaction.mockRestore()
      refresh.mockRestore()
    }
  })

  it('shares rotating refreshes, persists fresh metadata and ignores later stale snapshots', async () => {
    const { id } = await createAccount({ provider: 'openai', name: 'refresh shared',
      tokens: { accessToken: 'old-access', refreshToken: 'old-refresh', expiresAt: Date.now() - 1 },
      metadata: { quota: { updatedAt: 123 } } })
    const snapshot = (await getAccount(id))!
    const refresh = vi.spyOn(getProvider('openai')!, 'refreshToken').mockResolvedValue({ accessToken: 'fresh-access',
      refreshToken: 'fresh-refresh', expiresAt: Date.now() + 3600000, metadata: { openai: { chatgptAccountId: 'identity' } } })
    try {
      expect(await Promise.all([ensureFreshToken(snapshot), ensureFreshToken(snapshot), refreshAccountToken(id)]))
        .toEqual(['fresh-access', 'fresh-access', 'fresh-access'])
      expect(await ensureFreshToken(snapshot)).toBe('fresh-access')
      expect(refresh).toHaveBeenCalledOnce()
      const stored = (await getAccount(id))!
      expect(decrypt(stored.oauthRefreshToken!)).toBe('fresh-refresh')
      expect(stored.metadata).toMatchObject({ quota: { updatedAt: 123 }, openai: { chatgptAccountId: 'identity' } })
      expect(stored.status).toBe('active')
    } finally {
      await pool.query('DELETE FROM accounts WHERE id = $1', [id])
      refresh.mockRestore()
    }
  })

  it('commits genuine permanent refresh failures but rolls back transient failures', async () => {
    const { id } = await createAccount({ provider: 'openai', name: 'refresh failure',
      tokens: { accessToken: 'old-access', refreshToken: 'old-refresh', expiresAt: Date.now() - 1 } })
    const refresh = vi.spyOn(getProvider('openai')!, 'refreshToken').mockRejectedValueOnce(new Error('network unavailable'))
      .mockRejectedValueOnce(new Error('refresh_token_reused'))
    try {
      await expect(refreshAccountToken(id)).rejects.toThrow('network unavailable')
      expect((await getAccount(id))?.status).toBe('active')
      await expect(refreshAccountToken(id)).rejects.toBeInstanceOf(PermanentRefreshError)
      const stored = (await getAccount(id))!
      expect(stored.status).toBe('disabled')
      expect(stored.metadata).toMatchObject({ reauth: { required: true, reason: 'refresh_token_reused' } })
    } finally {
      await pool.query('DELETE FROM accounts WHERE id = $1', [id])
      refresh.mockRestore()
    }
  })

  it('replays initialization and migration while preserving group policy and partial updates', async () => {
    const { id } = await createGroup({ name: 'MiniMax', allowedModels: ['MiniMax-*'], rateMultiplier: 1.2 })
    await updateGroup(id, { description: 'description only' })
    await initDb()
    const migration = await readFile(new URL('../db/migrations/0012_perpetual_wolfsbane.sql', import.meta.url), 'utf8')
    await pool.query(migration)
    await pool.query(migration)
    expect((await listGroups()).find(x => x.id === id)).toMatchObject({ allowedModels: ['MiniMax-*'], rateMultiplier: 1.2 })
    await updateGroup(id, { allowedModels: null })
    expect((await listGroups()).find(x => x.id === id)?.allowedModels).toBeNull()
    // Simulate a restored old schema: startup repairs the absent column.
    await pool.query('ALTER TABLE account_groups DROP COLUMN allowed_models')
    await initDb()
    expect((await listGroups()).find(x => x.id === id)?.allowedModels).toBeNull()
  })

  it('lists each eligible provider once and excludes disabled accounts from import selection', async () => {
    const group = await createGroup({ name: 'CC Switch' })
    const fixtures = [
      { id: randomUUID(), name: 'Claude one', provider: 'claude' },
      { id: randomUUID(), name: 'Claude two', provider: 'claude' },
      { id: randomUUID(), name: 'OpenAI cooling', provider: 'openai', status: 'rate_limited' },
      { id: randomUUID(), name: 'Gemini disabled', provider: 'gemini', status: 'disabled' },
    ]
    try {
      expect((await listGroups()).find(g => g.id === group.id)?.providers).toEqual([])
      await db.insert(accounts).values(fixtures)
      for (const account of fixtures) await setAccountGroups(account.id, [group.id])
      expect((await listGroups()).find(g => g.id === group.id)).toMatchObject({
        accountCount: 4, providers: ['claude', 'openai'],
      })
    } finally {
      await deleteGroup(group.id)
      await pool.query('DELETE FROM accounts WHERE id = ANY($1::text[])', [fixtures.map(a => a.id)])
    }
  })

  it('keeps a concurrent cooldown, never shortens it, and never revives a disabled account', async () => {
    const id = randomUUID()
    await db.insert(accounts).values({ id, name: 'race', provider: 'minimax' })
    const until = Date.now() + 86400000
    await penalizeAccount(id, 'rate_limited', until)
    await Promise.all([markAccountUsed(id), penalizeAccount(id, 'error', Date.now() + 1000)])
    let row = (await pool.query('SELECT * FROM accounts WHERE id = $1', [id])).rows[0]
    expect(row.cooldown_until).toBe(until)
    expect(row.status).not.toBe('active')
    await disableAccount(id)
    await Promise.all([markAccountUsed(id), penalizeAccount(id, 'error')])
    row = (await pool.query('SELECT * FROM accounts WHERE id = $1', [id])).rows[0]
    expect(row.status).toBe('disabled')
    expect(row.cooldown_until).toBeNull()
    await pool.query("UPDATE accounts SET status = 'rate_limited', cooldown_until = $2 WHERE id = $1", [id, Date.now() - 1000])
    await clearExpiredAccountCooldowns()
    expect((await pool.query('SELECT status FROM accounts WHERE id = $1', [id])).rows[0].status).toBe('active')
  })

  it('loads current group policy for existing keys after a group edit', async () => {
    const { id } = await createGroup({ name: 'policy', allowedModels: ['MiniMax-*'] })
    const { key } = await createApiKey({ name: 'existing key', accountGroupId: id })
    expect((await findApiKeyBySecret(key))?.groupAllowedModels).toEqual(['MiniMax-*'])
    await updateGroup(id, { allowedModels: ['claude-*'] })
    expect((await findApiKeyBySecret(key))?.groupAllowedModels).toEqual(['claude-*'])
  })

  it('diagnoses availability within the same group or default pool as scheduling', async () => {
    const now = Date.now()
    const provider = `availability-${randomUUID()}`
    const defaultId = randomUUID(), coolingId = randomUUID(), otherId = randomUUID()
    const first = await createGroup({ name: 'availability cooling' })
    const other = await createGroup({ name: 'availability other' })
    const empty = await createGroup({ name: 'availability empty' })
    await db.insert(accounts).values([
      { id: defaultId, name: 'default', provider },
      { id: coolingId, name: 'cooling', provider, status: 'error', cooldownUntil: now + 60_000 },
      { id: otherId, name: 'other', provider },
    ])
    await setAccountGroups(coolingId, [first.id])
    await setAccountGroups(otherId, [other.id])
    expect((await pickAccount(provider))?.id).toBe(defaultId)
    expect(await accountAvailability(provider, [], null, null, now)).toMatchObject({ total: 1, active: 1, cooling: 0 })
    expect(await pickAccount(provider, [], null, first.id)).toBeNull()
    expect(await accountAvailability(provider, [], null, first.id, now)).toMatchObject({ total: 1, active: 0, cooling: 1, earliestCooldownUntil: now + 60_000 })
    expect((await pickAccount(provider, [], null, other.id))?.id).toBe(otherId)
    expect(await accountAvailability(provider, [], null, other.id, now)).toMatchObject({ total: 1, active: 1, cooling: 0 })
    expect(await accountAvailability(provider, [], null, empty.id, now)).toMatchObject({ total: 0, active: 0, cooling: 0 })
  })

  it('derives image-pool cooldown from accounts capable of the requested size', async () => {
    const now = Date.now()
    const group = await createGroup({ name: 'image availability' })
    const small = randomUUID(), large = randomUUID()
    await db.insert(accounts).values([
      { id: small, provider: 'openai', name: 'small', metadata: { imageSizeTiers: ['1K'] } },
      { id: large, provider: 'openai', name: 'large', metadata: { imageSizeTiers: ['4K'] }, cooldownUntil: now + 60_000 },
    ])
    await setAccountGroups(small, [group.id])
    await setAccountGroups(large, [group.id])
    expect(await accountAvailability('openai', [], 'gpt-image-2', group.id, now, '4K'))
      .toMatchObject({ total: 1, active: 0, cooling: 1, earliestCooldownUntil: now + 60_000 })
  })

  it('does not count client cancellation as provider health degradation', async () => {
    const id = randomUUID()
    await pool.query(`INSERT INTO usage_logs (id, ts, api_key_id, account_id, provider, model, status, error_code)
      VALUES ($1, $2, 'test-key', $3, 'minimax', 'MiniMax-M3', 'error', 'client_disconnected')`, [randomUUID(), Date.now(), id])
    expect((await accountHealth([id])).get(id)?.sampleSize).toBe(0)
  })

  it('does not let a Claude probe release a newer cooldown or a disabled account', async () => {
    const id = randomUUID()
    const until = Date.now() + 60_000
    await db.insert(accounts).values({ id, name: 'probe-race', provider: 'claude', status: 'rate_limited', cooldownUntil: until })
    const original = (await getAccount(id))!
    await penalizeAccount(id, 'rate_limited', until + 5000)
    expect(await clearObservedClaudeCooldown(original)).toBe(false)
    const extended = (await getAccount(id))!
    expect(extended.cooldownUntil).toBe(until + 5000)
    await penalizeAccount(id, 'rate_limited', until + 5000)
    expect(await clearObservedClaudeCooldown(extended)).toBe(false)
    const latest = (await getAccount(id))!
    expect(await clearObservedClaudeCooldown(latest)).toBe(true)
    expect((await getAccount(id))?.status).toBe('active')
    await disableAccount(id)
    expect(await clearObservedClaudeCooldown(latest)).toBe(false)
    expect((await getAccount(id))?.status).toBe('disabled')
  })

  it('stores opt-in Gemini query prices and settles group markup once with an auditable snapshot', async () => {
    const migration = await readFile(new URL('../db/migrations/0024_gemini_search_price.sql', import.meta.url), 'utf8')
    await pool.query(migration)
    await pool.query(migration)
    const userId = randomUUID()
    await pool.query("INSERT INTO users (id, name, email, balance_micros) VALUES ($1, 'Search QA', $2, 1000000)", [userId, `${userId}@example.test`])
    const group = await createGroup({ name: 'search-group', rateMultiplier: 1.5 })
    const key = await createApiKey({ name: 'search-key', userId, accountGroupId: group.id })
    expect((await findApiKeyBySecret(key.key))?.geminiSearchPricePer1k).toBe(0)
    await updateGroup(group.id, { geminiSearchPricePer1k: 14 })
    const info = (await findApiKeyBySecret(key.key))!
    expect(info.geminiSearchPricePer1k).toBe(14)
    const usage = { ...emptyUsage(), inputTokens: 100_000, serviceTier: 'priority',
      geminiSearch: { count: 2, pricePer1k: info.geminiSearchPricePer1k! } }
    const record = { apiKeyId: key.id, userId, accountId: null, provider: 'gemini', model: 'gemini-3.5-flash-lite',
      status: 'success', latencyMs: 5, multiplier: info.groupMultiplier!, idempotencyKey: 'gemini-test-' + userId, usage }
    expect(await recordUsage(record)).toBe(true)
    expect(await recordUsage(record)).toBe(true)
    await updateGroup(group.id, { geminiSearchPricePer1k: 0 })
    const rows = (await pool.query('SELECT base_cost,cost,billing_price FROM usage_logs WHERE api_key_id=$1', [key.id])).rows
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ base_cost: 0.082, cost: 0.123, billing_price: { geminiSearch: { count: 2, pricePer1k: 14 } } })
    expect((await pool.query('SELECT balance_micros FROM users WHERE id = $1', [userId])).rows[0].balance_micros).toBe(877000)
    expect((await listUserUsage(userId)).logs[0]?.geminiSearchCount).toBe(2)
    expect((await listRequestLogs(1, 10, {}, userId)).logs[0]?.geminiSearchCount).toBe(2)
    expect((await dashboardRecentLogs(1, 10, { key: 'search-key' })).logs[0]).toMatchObject({ geminiSearchCount: 2, geminiSearchCost: 0.028 })
  })

  it('merges parallel model cooldowns without losing project metadata or shortening pauses', async () => {
    const id = randomUUID()
    await db.insert(accounts).values({ id, name: 'model-race', provider: 'antigravity', metadata: { project: 'project-1', modelCooldowns: { expired: 1, invalid: 'bad' } } })
    const until = Date.now() + 3600000
    await Promise.all([
      penalizeAccountModel(id, 'gemini-3.8-flash', 'rate_limited', until),
      penalizeAccountModel(id, 'claude-sonnet-5', 'rate_limited', until + 1000),
    ])
    await penalizeAccountModel(id, 'gemini-3.8-flash', 'error', Date.now() + 1000)
    const row = (await pool.query('SELECT metadata, status FROM accounts WHERE id = $1', [id])).rows[0]
    expect(row.metadata).toEqual({ project: 'project-1', modelCooldowns: { 'gemini-3.8-flash': until, 'claude-sonnet-5': until + 1000 } })
    expect(row.status).toBe('active')
  })

  it('does not expose another group’s native Antigravity model catalog', async () => {
    const first = await createGroup({ name: 'native-first' })
    const second = await createGroup({ name: 'native-second' })
    const id = randomUUID()
    await db.insert(accounts).values({ id, name: 'catalog', provider: 'antigravity', metadata: { antigravityModels: [{ id: 'gemini-private-test' }] } })
    await setAccountGroups(id, [first.id])
    expect(await cachedAntigravityModels(first.id)).toContain('gemini-private-test')
    expect(await cachedAntigravityModels(second.id)).toEqual([])
    expect((await cachedAntigravityModels(null)) ?? []).not.toContain('gemini-private-test')
  })

  it('isolates dynamic catalogs by current pool and excludes disabled or reconfigured accounts', async () => {
    const first = await createGroup({ name: 'catalog-first' })
    const second = await createGroup({ name: 'catalog-second' })
    const id = randomUUID()
    await db.insert(accounts).values({ id, name: 'dynamic', provider: 'openai', metadata: { modelCatalog: {
      version: 1, sourceKey: catalogSourceKey('openai', null), syncedAt: Date.now(), models: [{ id: 'gpt-private-model', context_window: 100000 }],
    } } })
    await setAccountGroups(id, [first.id])
    expect((await cachedAccountCatalogs(first.id, ['openai'])).providerModels.openai).toEqual(['gpt-private-model'])
    expect((await cachedAccountCatalogs(second.id, ['openai'])).providerModels.openai).toEqual([])
    expect((await cachedAccountCatalogs(null, ['openai'])).providerModels.openai).not.toContain('gpt-private-model')
    await disableAccount(id)
    expect((await cachedAccountCatalogs(first.id, ['openai'])).providerModels.openai).toEqual([])
    await pool.query("UPDATE accounts SET status = 'active', proxy_url = 'https://example.com' WHERE id = $1", [id])
    expect((await cachedAccountCatalogs(first.id, ['openai'])).catalogModels.openai).toBeUndefined()
  })

  it('replays Image 2.5 migration and persists distinct image cache costs in wallet and history', async () => {
    const migration = await readFile(new URL('../db/migrations/0013_image25_native.sql', import.meta.url), 'utf8')
    await pool.query(migration)
    await pool.query(migration)
    await initDb()
    await initPricing()
    const model = 'gpt-image-2.5-flare', userId = randomUUID()
    await pool.query("INSERT INTO users (id, name, email, password_hash, balance_micros) VALUES ($1, 'Image QA', $2, 'unused', 1000000)", [userId, `${userId}@example.test`])
    const key = await createApiKey({ name: 'image-cache-key', userId })
    const usage = { ...parseNativeImageUsage({ input_tokens: 1000, output_tokens: 500, input_tokens_details: {
      image_tokens: 600, cached_tokens: 300, cached_tokens_details: { image_tokens: 200, text_tokens: 100 },
    } }), imageModel: model, imageCount: 1 }
    expect(await recordUsage({ apiKeyId: key.id, userId, accountId: null, provider: 'openai', model, usage, status: 'success', latencyMs: 1000 })).toBe(true)
    const row = (await pool.query('SELECT image_cache_read_tokens, cache_read_tokens, cost FROM usage_logs WHERE user_id = $1', [userId])).rows[0]
    expect(row).toMatchObject({ image_cache_read_tokens: 200, cache_read_tokens: 100, cost: 0.020225 })
    expect((await pool.query('SELECT balance_micros FROM users WHERE id = $1', [userId])).rows[0].balance_micros).toBe(979775)
    await pool.query("UPDATE model_pricing SET image_cache_read_price = 99 WHERE provider = 'openai' AND model = $1", [model])
    await reloadPricing()
    expect(resolvePrice('openai', model)?.imageCacheRead).toBe(99)
    await initPricing()
    expect(resolvePrice('openai', model)?.imageCacheRead).toBe(99)
    const logs = await dashboardRecentLogs(1, 10, { key: 'image-cache-key' })
    expect(logs.logs[0]).toMatchObject({ imageCacheReadTokens: 200, imageCacheReadPrice: 2, imageCacheReadCost: 0.0004, cost: 0.020225 })
  })

  it('migrates usage provenance idempotently without repricing historical rows', async () => {
    const id = randomUUID()
    await pool.query('ALTER TABLE usage_logs DROP COLUMN usage_source')
    await pool.query("INSERT INTO usage_logs (id, provider, cost, input_tokens) VALUES ($1, 'grok', 0.123456, 0)", [id])
    const migration = await readFile(new URL('../db/migrations/0014_usage_source.sql', import.meta.url), 'utf8')
    await pool.query(migration)
    await pool.query(migration)
    await initDb()
    expect((await pool.query('SELECT usage_source, cost, input_tokens FROM usage_logs WHERE id = $1', [id])).rows[0])
      .toEqual({ usage_source: 'unknown', cost: 0.123456, input_tokens: 0 })
  })

  it('persists sources with consistent wallet, subscription and key ledgers', async () => {
    await initPricing()
    const userId = randomUUID(), model = 'grok-4.7'
    await pool.query("INSERT INTO users (id, name, email, password_hash, balance_micros) VALUES ($1, 'Usage QA', $2, 'unused', 1000000)", [userId, `${userId}@example.test`])
    const key = await createApiKey({ name: 'usage-source-key', userId })
    const usage = { ...emptyUsage(), inputTokens: 1000, outputTokens: 100, usageSource: 'partial' as const }
    const record = { apiKeyId: key.id, userId, accountId: null, provider: 'grok', model, usage, status: 'error', latencyMs: 10 }
    expect(await recordUsage(record)).toBe(true)
    const group = await createGroup({ name: 'usage-subscription' })
    const plan = await createPlan({ name: 'usage-plan', groupId: group.id, dailyLimitUsd: 1 })
    const subscription = await assignSubscription({ userId, planId: plan.id, assignedBy: 'qa' })
    expect(await recordUsage({ ...record, status: 'success', usage: { ...usage, usageSource: 'upstream' }, billTo: 'subscription', subscriptionId: subscription.id })).toBe(true)
    expect(await recordUsage({ ...record, usage: { ...emptyUsage(), usageSource: 'missing' } })).toBe(true)
    const records = (await pool.query('SELECT usage_source, cost, bill_to FROM usage_logs WHERE user_id = $1 ORDER BY usage_source', [userId])).rows
    expect(records).toEqual([
      { usage_source: 'missing', cost: 0, bill_to: 'balance' },
      { usage_source: 'partial', cost: 0.0026, bill_to: 'balance' },
      { usage_source: 'upstream', cost: 0.0026, bill_to: 'subscription' },
    ])
    expect((await pool.query('SELECT balance_micros FROM users WHERE id = $1', [userId])).rows[0].balance_micros).toBe(997400)
    expect((await pool.query('SELECT quota_used FROM api_keys WHERE id = $1', [key.id])).rows[0].quota_used).toBeCloseTo(0.0052)
    expect((await pool.query('SELECT daily_usage_usd FROM user_subscriptions WHERE id = $1', [subscription.id])).rows[0].daily_usage_usd).toBeCloseTo(0.0026)
    expect((await pool.query('SELECT COUNT(*)::int AS count FROM wallet_transactions WHERE user_id = $1', [userId])).rows[0].count).toBe(1)
    expect((await listUserUsage(userId)).logs.map(x => x.usageSource).sort()).toEqual(['missing', 'partial', 'upstream'])
    expect((await dashboardRecentLogs(1, 10, { key: 'usage-source-key' })).logs.map(x => x.usageSource).sort()).toEqual(['missing', 'partial', 'upstream'])
    await pool.query("UPDATE model_pricing SET cache_read_price = 0.123 WHERE provider = 'grok' AND model = $1", [model])
    await initPricing()
    expect(resolvePrice('grok', model)?.cacheRead).toBe(0.123)
  })

})
