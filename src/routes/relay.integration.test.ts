import { gunzipSync } from 'node:zlib'
import { upstreamSignal } from '../http/cancellation'
import * as settings from '../db/settings'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import Fastify from 'fastify'

const mocks = vi.hoisted(() => ({
  balance: 1_000, quota: 0, logs: [] as unknown[][], transactions: [] as unknown[][],
  cost: 0.01, key: {} as Record<string, unknown>,
  reservations: new Map<string, { apiKeyId: string; userId: string; accountId: string | null; estimated: number; balanceReserved: number; expiresAt: number }>(),
  fetch: vi.fn(), query: vi.fn(), connect: vi.fn(),
  consumeSubscriptionUsage: vi.fn(), resolveActiveSubscription: vi.fn(),
  consumeWeightedSubscriptionUsage: vi.fn(),
  pickAccount: vi.fn(), accountAvailability: vi.fn(), markAccountUsed: vi.fn(), penalizeAccount: vi.fn(), penalizeAccountModel: vi.fn(), clearAccountModelCooldown: vi.fn(), disableAccount: vi.fn(),
  ensureFreshToken: vi.fn(), reloadRotatedAccessToken: vi.fn(),
  cachedAntigravityModels: vi.fn(),
  cachedAccountCatalogs: vi.fn(),
  resolvePrice: vi.fn(),
  accounts: [] as Array<{ id: string; concurrencyLimit: number | null; metadata: Record<string, unknown> | null; proxyUrl?: string | null }>,
}))

vi.mock('../db/index', () => ({
  db: {
    select: () => ({ from: () => ({ where: async () => [] }) }),
    update: () => ({ set: () => ({ where: async () => undefined }) }),
  },
  pool: { query: mocks.query, connect: mocks.connect },
}))
vi.mock('../keys/manager', () => ({
  findApiKeyBySecret: async () => ({ ...mocks.key, userBalanceMicros: mocks.balance }),
}))
vi.mock('../accounts/antigravityModels', () => ({ cachedAntigravityModels: mocks.cachedAntigravityModels }))
vi.mock('../accounts/modelCatalog', () => ({ cachedAccountCatalogs: mocks.cachedAccountCatalogs }))
vi.mock('../accounts/scheduler', async importOriginal => ({
  ...await importOriginal<typeof import('../accounts/scheduler')>(),
  accountAvailability: mocks.accountAvailability,
  pickAccount: mocks.pickAccount,
  markAccountUsed: mocks.markAccountUsed,
  penalizeAccount: mocks.penalizeAccount,
  penalizeAccountModel: mocks.penalizeAccountModel,
  clearAccountModelCooldown: mocks.clearAccountModelCooldown,
  modelCooldownUntil: (metadata: unknown, model: string): number | null => {
    const map = (metadata as { modelCooldowns?: Record<string, unknown> } | null)?.modelCooldowns
    const value = map?.[model] ?? map?.['claude-fable-5']
    return typeof value === 'number' ? value : null
  },
  disableAccount: mocks.disableAccount,
}))
vi.mock('../accounts/manager', () => ({
  ensureFreshToken: mocks.ensureFreshToken,
  reloadRotatedAccessToken: mocks.reloadRotatedAccessToken,
  accountConcurrencyKey: (id: string) => `account:${id}`,
  updateAccountQuota: async () => undefined,
}))
vi.mock('../usage/pricing', () => ({ calculateUsageCost: () => mocks.cost, estimateCost: () => mocks.cost, resolvePrice: (...args: unknown[]) => mocks.resolvePrice(...args), resolveUsagePrice: () => null }))
vi.mock('../subscriptions/manager', () => ({
  resolveActiveSubscription: mocks.resolveActiveSubscription,
  hasWindowHeadroom: async () => true,
  consumeSubscriptionUsage: mocks.consumeSubscriptionUsage,
  consumeWeightedSubscriptionUsage: mocks.consumeWeightedSubscriptionUsage,
}))
vi.mock('../http/upstream', () => ({ fetchWithConnectTimeout: mocks.fetch }))

import { registerRelayRoutes } from './relay'
import { waitForPendingUsage } from '../usage/recorder'
import { adjustWalletUsd } from '../wallet/manager'
import { resetLimits, currentConcurrency } from '../middleware/limits'
import { resetInflightReservations } from '../wallet/inflight'
import { resetCodexCatalogCache } from '../providers/openai/codexCatalog'
import { bindStickyAccount, computeSessionKey, getStickyAccountId } from '../accounts/session'
import { config } from '../config'

function sse(events: unknown[]): Response {
  return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  })
}

function events(body: string): Array<Record<string, any>> {
  return body.split('\n').filter(line => line.startsWith('data: ') && line !== 'data: [DONE]')
    .map(line => JSON.parse(line.slice(6)))
}

function antigravityBody(init: { headers: Record<string, string>; body: Buffer }) {
  expect(new Headers(init.headers).get('content-encoding')).toBe('gzip')
  return JSON.parse(gunzipSync(init.body).toString('utf8'))
}

function openaiResponse(): Response {
  return sse([{ type: 'response.completed', response: {
    id: 'resp_test', object: 'response', model: 'gpt-5.4', status: 'completed',
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Paid answer' }] }],
    usage: { input_tokens: 100, output_tokens: 100 },
  } }])
}

function claudeResponse(): Response {
  return sse([
    { type: 'message_start', message: { id: 'msg_test', model: 'claude-sonnet-5', usage: { input_tokens: 100 } } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello' } },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 100 } },
    { type: 'message_stop' },
  ])
}

beforeEach(async () => {
  vi.clearAllMocks()
  mocks.fetch.mockReset()
  await resetLimits()
  resetInflightReservations()
  resetCodexCatalogCache()
  config.BALANCE_INFLIGHT_RESERVATION_ENABLED = false
  mocks.resolvePrice.mockReturnValue(null)
  mocks.balance = 1_000
  mocks.quota = 0
  mocks.logs = []
  mocks.transactions = []
  mocks.reservations.clear()
  mocks.cost = 0.01
  mocks.accounts = [{ id: 'account-1', concurrencyLimit: null, metadata: null }]
  mocks.accountAvailability.mockResolvedValue({ total: 0, active: 0, cooling: 0, disabled: 0, coolingSticky: 0, earliestCooldownUntil: null })
  mocks.pickAccount.mockImplementation(async (_provider: string, excluded: string[], sessionKey?: string | null) => {
    const account = mocks.accounts.find(candidate => !excluded.includes(candidate.id))
    return account ? { ...account, stickyAccountId: sessionKey ? await getStickyAccountId(sessionKey) : null } : null
  })
  mocks.markAccountUsed.mockResolvedValue(undefined)
  mocks.penalizeAccount.mockResolvedValue(undefined)
  mocks.penalizeAccountModel.mockResolvedValue(undefined)
  mocks.clearAccountModelCooldown.mockResolvedValue(undefined)
  mocks.ensureFreshToken.mockResolvedValue('test-upstream-token')
  mocks.reloadRotatedAccessToken.mockResolvedValue(null)
  mocks.cachedAntigravityModels.mockResolvedValue(['gemini-3.8-flash', 'claude-sonnet-5'])
  mocks.cachedAccountCatalogs.mockResolvedValue({ providerModels: {}, catalogModels: {} })
  mocks.key = {
    id: 'key-1', name: 'Test', enabled: true, expiresAt: null,
    quotaLimit: null, quotaUsed: 0, userId: 'user-1', userStatus: 'active',
    accountGroupId: null, modelMappings: null, allowedProviders: null,
    allowedModels: null, rateLimit: null, concurrencyLimit: null,
    userConcurrencyLimit: null, groupMultiplier: 1,
  }
  mocks.resolveActiveSubscription.mockResolvedValue({ subscriptionId: 'sub-1', planLimits: {} })
  mocks.consumeSubscriptionUsage.mockResolvedValue(false)
  mocks.consumeWeightedSubscriptionUsage.mockImplementation(async (_client, _id, points) => points)
  mocks.fetch.mockImplementation(async () => openaiResponse())

  // Transactional storage double. Real auth, relay, usage recording, wallet
  // arithmetic, and SQL calls run; transactions serialize as row locks would.
  let tail = Promise.resolve()
  mocks.connect.mockImplementation(async () => {
    const previous = tail
    let unlock!: () => void
    tail = new Promise<void>(resolve => { unlock = resolve })
    await previous
    const snapshot = {
      balance: mocks.balance, quota: mocks.quota,
      logs: [...mocks.logs], transactions: [...mocks.transactions],
      reservations: new Map(mocks.reservations),
    }
    return {
      query: async (sql: string, values: unknown[] = []) => {
        if (sql === 'ROLLBACK') Object.assign(mocks, snapshot)
        return mocks.query(sql, values)
      },
      release: unlock,
    }
  })
  mocks.query.mockImplementation(async (sql: string, values: unknown[] = []) => {
    if (sql.startsWith('WITH active AS')) {
      const [key, user, account, now] = values
      const active = [...mocks.reservations.values()].filter(row => row.expiresAt > Number(now))
      const keyRows = active.filter(row => row.apiKeyId === key)
      const userRows = active.filter(row => row.userId === user)
      return { rows: [{ key_count: keyRows.length, user_count: userRows.length,
        account_count: active.filter(row => row.accountId === account).length,
        key_reserved: keyRows.reduce((sum, row) => sum + row.estimated, 0),
        reserved: userRows.reduce((sum, row) => sum + row.balanceReserved, 0),
        key_media_count: 0, balance_media_count: 0 }] }
    }
    if (sql.startsWith('INSERT INTO relay_reservations')) {
      mocks.reservations.set(String(values[0]), { apiKeyId: String(values[1]), userId: String(values[2]), accountId: null,
        estimated: Number(values[3]), balanceReserved: Number(values[4]), expiresAt: Number(values[5]) })
      return { rows: [], rowCount: 1 }
    }
    if (sql.startsWith('DELETE FROM relay_reservations')) {
      if (sql.includes('WHERE id =')) mocks.reservations.delete(String(values[0]))
      else for (const [id, row] of mocks.reservations) if (row.expiresAt <= Number(values[0])) mocks.reservations.delete(id)
      return { rows: [], rowCount: 1 }
    }
    if (sql.includes('(SELECT COUNT(*) FROM relay_reservations WHERE account_id')) {
      return { rows: [{ count: [...mocks.reservations.entries()].filter(([id, row]) =>
        row.accountId === values[0] && row.expiresAt > Number(values[1]) && id !== values[2]).length }] }
    }
    if (sql.startsWith('UPDATE relay_reservations')) {
      const row = mocks.reservations.get(String(values[0]))
      if (!row) return { rows: [], rowCount: 0 }
      if (sql.includes('SET account_id = NULL')) row.accountId = null
      else if (sql.includes('SET account_id = $2')) row.accountId = String(values[1])
      else row.expiresAt = Number(values[1])
      return { rows: [], rowCount: 1 }
    }
    if (sql.startsWith('INSERT INTO usage_logs')) mocks.logs.push(values)
    if (sql.startsWith('UPDATE api_keys SET quota_used')) mocks.quota += Number(values[0])
    if (sql.startsWith('SELECT balance_micros FROM users')) return { rows: [{ balance_micros: mocks.balance }] }
    if (sql.startsWith('UPDATE users SET balance_micros')) mocks.balance = Number(values[0])
    if (sql.startsWith('INSERT INTO wallet_transactions')) {
      mocks.transactions.push(values)
      return { rows: [{
        id: values[0], user_id: values[1], type: values[2], amount_micros: values[3],
        balance_after_micros: values[4], usage_log_id: values[5], created_at: Date.now(),
      }] }
    }
    return { rows: [], rowCount: 0 }
  })
})

async function withRelay(run: (request: (
  payload: Record<string, unknown> | string, url?: string, headers?: Record<string, string>,
) => Promise<{ status: number; headers: Headers; contentType: string; body: string }>) => Promise<void>) {
  const app = Fastify()
  registerRelayRoutes(app)
  // Real loopback sockets cover hijacked streaming replies as well as JSON.
  const origin = await app.listen({ host: '127.0.0.1', port: 0 })
  try {
    await run(async (payload, url = '/v1/responses', headers = {}) => {
      const response = await fetch(`${origin}${url}`, {
        method: 'POST', headers: { authorization: 'Bearer mb-test', 'content-type': 'application/json', ...headers },
        body: typeof payload === 'string' ? payload : JSON.stringify(payload), signal: AbortSignal.timeout(5_000),
      })
      const body = await response.text()
      await waitForPendingUsage()
      return { status: response.status, headers: response.headers, contentType: response.headers.get('content-type') ?? '', body }
    })
  } finally {
    await app.close()
    await waitForPendingUsage()
  }
}

describe('upstream recovery and client responses', () => {
  const prompt = { model: 'gpt-5.4', input: 'hello' }
  const socketReset = () => new TypeError('fetch failed', { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) })

  it.each(['headers', 'stream'])('replays one pre-output %s reset on the selected OpenAI account', point => withRelay(async request => {
    if (point === 'headers') mocks.fetch.mockRejectedValueOnce(socketReset())
    else mocks.fetch.mockResolvedValueOnce(new Response(new ReadableStream({ start(controller) { controller.error(socketReset()) } }),
      { headers: { 'content-type': 'text/event-stream' } }))
    mocks.fetch.mockResolvedValueOnce(openaiResponse())
    const response = await request(prompt)
    expect(response.body).toContain('Paid answer')
    expect(mocks.fetch).toHaveBeenCalledTimes(2)
    expect(mocks.pickAccount).toHaveBeenCalledTimes(1)
    expect(mocks.penalizeAccount).not.toHaveBeenCalled()
    expect(mocks.logs).toHaveLength(1)
    expect(mocks.logs[0]?.[26]).toBe(2)
  }))

  it('preserves partial output without replaying a committed stream', () => withRelay(async request => {
    let first = true
    const body = new ReadableStream<Uint8Array>({ pull(controller) {
      if (!first) { controller.error(socketReset()); return }
      first = false
      controller.enqueue(new TextEncoder().encode('data: {"type":"response.output_text.delta","response_id":"r","delta":"partial"}\n\n'))
    } }, { highWaterMark: 0 })
    mocks.fetch.mockResolvedValueOnce(new Response(body, { headers: { 'content-type': 'text/event-stream' } }))
    const res = await request(prompt)
    expect(res.body).toContain('partial')
    expect(mocks.fetch).toHaveBeenCalledTimes(1)
    expect(mocks.logs).toHaveLength(1)
  }))

  it('forwards a safe public error for a buffered Chat request', () => withRelay(async request => {
    mocks.fetch.mockResolvedValueOnce(Response.json({ error: { code: 'invalid_request_error', message: 'Request declined', misalignment: 'private-review' } }, { status: 400 }))
    const response = await request({ model: 'gpt-5.4', messages: [{ role: 'user', content: 'hi' }] }, '/api/openai/v1/chat/completions')
    expect(response.status).toBe(400)
    expect(JSON.parse(response.body).error).toEqual({ code: 'invalid_request_error', message: 'Request declined' })
  }))

  it.each(['flat JSON', 'SSE'])('preserves only public fields when synthesizing a failure from HTTP %s', format => withRelay(async request => {
    const error = { type: 'error', code: 'invalid_request_error', message: 'Declined', misalignment: { detail: 'test-private-detail' } }
    const response = format === 'SSE'
      ? new Response('event: error\ndata: ' + JSON.stringify({ error }) + '\n\n', { status: 400, headers: { 'content-type': 'text/event-stream' } })
      : Response.json(error, { status: 400 })
    mocks.fetch.mockResolvedValueOnce(response)
    const res = await request(prompt)
    expect(events(res.body).at(-1)?.response?.error).toMatchObject({ code: 'invalid_request_error', message: 'Declined' })
    expect(res.body).not.toContain('test-private-detail')
  }))

  it('bounds same-account replay and preserves ordinary failover on a second reset', () => withRelay(async request => {
    mocks.accounts.push({ id: 'account-2', concurrencyLimit: null, metadata: null })
    mocks.fetch.mockRejectedValueOnce(socketReset()).mockRejectedValueOnce(socketReset()).mockResolvedValueOnce(openaiResponse())
    expect((await request(prompt)).body).toContain('Paid answer')
    expect(mocks.ensureFreshToken.mock.calls.map(([account]) => account.id)).toEqual(['account-1', 'account-2'])
    expect(mocks.penalizeAccount).toHaveBeenCalledTimes(1)
  }))

  it('removes private failure details on the client stream and keeps the public error', () => withRelay(async request => {
    const error = { code: 'invalid_request_error', message: 'Request declined', misalignment: { detail: 'sample-private-review' } }
    mocks.fetch.mockResolvedValueOnce(new Response('event: response.failed\ndata: ' + JSON.stringify({ response: { status: 'failed', error } }) + '\n\n',
      { headers: { 'content-type': 'text/event-stream' } }))
    const response = await request(prompt)
    expect(response.body).toContain('Request declined')
    expect(response.body).not.toContain('sample-private-review')
    expect(events(response.body).at(-1)?.type).toBe('response.failed')
  }))

  it.each([[0, '300'], [1, null]] as const)('hints full-pool cooldown only with known recovery (active=%i)', (active, expected) => withRelay(async request => {
    mocks.pickAccount.mockResolvedValue(null)
    mocks.accountAvailability.mockResolvedValue({ total: active + 1, active, cooling: 1, disabled: 0, coolingSticky: 0, earliestCooldownUntil: Date.now() + 600_000 })
    const response = await request(prompt)
    expect(response.status).toBe(503)
    expect(response.headers.get('retry-after')).toBe(expected)
  }))

  it('forwards a bounded Retry-After on the terminal upstream 429', () => withRelay(async request => {
    mocks.accounts.push(...['b', 'c'].map(id => ({ id, concurrencyLimit: null, metadata: null })))
    mocks.fetch.mockImplementation(async () => Response.json({ error: { type: 'rate_limit_error', message: 'Rate limit', headers: { 'retry-after-ms': '900000' } } }, { status: 429 }))
    const response = await request({ model: 'claude-sonnet-5', messages: [{ role: 'user', content: 'hi' }] }, '/api/claude/v1/messages')
    expect(response.status).toBe(429)
    expect(response.headers.get('retry-after')).toBe('300')
  }))

  it.each([['standard', 'default'], ['priority', 'priority']])('records the actual Gemini response header %s', (tier, expected) => withRelay(async request => {
    mocks.key.allowedProviders = ['sub2api']
    mocks.accounts[0]!.proxyUrl = 'https://gateway.example'
    mocks.fetch.mockResolvedValueOnce(Response.json({ candidates: [{ content: { parts: [{ text: 'ok' }] } }],
      usageMetadata: { promptTokenCount: 20, trafficType: 'ON_DEMAND_PRIORITY' } }, { headers: { 'x-gemini-service-tier': tier } }))
    const res = await request({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }, '/api/sub2api/v1beta/models/gemini-4-carbon:generateContent')
    expect(res.status).toBe(200)
    expect(mocks.logs[0]?.[32]).toBe(expected)
  }))

  it.each([
    ['/api/openai/v1/responses', true],
    ['/api/openai/v1/chat/completions', false],
    ['/api/openai/v1/chat/completions', true],
  ] as const)('relays and bills a complete JSON response labeled SSE at %s (stream=%s)', (url, stream) => withRelay(async request => {
    const output = [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'JSON upstream answer' }] }]
    const usage = { input_tokens: 17, output_tokens: 4 }
    mocks.fetch.mockResolvedValueOnce(Response.json({ id: 'resp_json', object: 'response', model: 'gpt-5.4',
      status: 'completed', output, usage }, { headers: { 'content-type': 'text/event-stream' } }))

    const response = await request({ ...prompt, stream, messages: [{ role: 'user', content: 'hello' }] }, url)
    expect(response.status).toBe(200)
    if (url.endsWith('/responses')) {
      expect(events(response.body)).toContainEqual(expect.objectContaining({ type: 'response.completed', response: expect.objectContaining({ output, usage }) }))
    } else if (stream) {
      expect(events(response.body).map(event => event.choices?.[0]?.delta?.content)).toContain('JSON upstream answer')
      expect(response.body).toContain('[DONE]')
    } else {
      expect(response.contentType).toContain('application/json')
      expect(JSON.parse(response.body)).toMatchObject({ choices: [{ message: { content: 'JSON upstream answer' } }],
        usage: { prompt_tokens: 17, completion_tokens: 4 } })
    }
    expect(mocks.fetch).toHaveBeenCalledTimes(1)
    expect(mocks.logs).toHaveLength(1)
    expect(mocks.logs[0]?.slice(9, 11)).toEqual([17, 4])
    expect(mocks.logs[0]?.[22]).toBe('success')
  }))

  it.each(['json', 'reasoning'] as const)('handles late %s after the OpenAI pre-read times out', kind => withRelay(async request => {
    const responseUsage = { input_tokens: 17, output_tokens: 4 }
    const payload = { id: 'resp_late', object: 'response', status: 'completed', usage: responseUsage,
      output: kind === 'json' ? [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Late answer' }] }]
        : [{ type: 'reasoning', summary: [] }] }
    const start = kind === 'json' ? ' ' : 'data: {"type":"response.reasoning_summary_text.delta","delta":"Thinking"}\n\n'
    const end = kind === 'json' ? JSON.stringify(payload)
      : `event: response.completed\ndata: ${JSON.stringify({ response: payload })}\n\n`
    const encoder = new TextEncoder()
    const schedule = globalThis.setTimeout
    const shortenPeek = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((...args: Parameters<typeof setTimeout>) => {
      const [callback, delay, ...callbackArgs] = args
      const isPeek = delay != null && ((delay >= 19_500 && delay <= 20_000) || (delay >= 450 && delay <= 500))
      return schedule(callback, isPeek ? 5 : delay, ...callbackArgs)
    }) as typeof setTimeout)
    try {
      mocks.fetch.mockImplementationOnce(async () => new Response(new ReadableStream({ start(controller) {
        controller.enqueue(encoder.encode(start))
        schedule(() => { controller.enqueue(encoder.encode(end)); controller.close() }, 40)
      } }), { headers: { 'content-type': 'text/event-stream' } }))

      const response = await request(prompt, '/api/openai/v1/responses')
      expect(mocks.fetch).toHaveBeenCalledTimes(1)
      expect(mocks.penalizeAccount).not.toHaveBeenCalled()
      expect(mocks.logs[0]?.slice(9, 11)).toEqual([17, 4])
      if (kind === 'json') {
        expect(events(response.body)).toContainEqual(expect.objectContaining({ type: 'response.completed' }))
        expect(response.body).toContain('Late answer')
      } else {
        expect(response.body).toContain('Thinking')
        expect(response.body).toContain('event: response.failed')
        expect(response.body).not.toContain('response.completed')
        expect(mocks.logs[0]?.slice(22, 24)).toEqual(['error', 'empty_upstream_response'])
      }
    } finally { shortenPeek.mockRestore() }
  }))
})

describe('automatic image routing', () => {
  it('uses OpenAI for the default model when both providers are allowed', () => withRelay(async request => {
    mocks.key.allowedProviders = ['openai', 'grsai']
    mocks.key.accountGroupId = 'image-group'
    mocks.fetch.mockResolvedValueOnce(sse([{ type: 'response.completed', response: {
      output: [{ id: 'image-1', type: 'image_generation_call', result: 'aGVsbG8=', output_format: 'png' }],
    } }]))

    const response = await request({ prompt: 'Draw a cat' }, '/v1/images/generations')

    expect(response.status).toBe(200)
    expect(JSON.parse(response.body).data).toEqual([{ b64_json: 'aGVsbG8=' }])
    expect(mocks.pickAccount).toHaveBeenCalledExactlyOnceWith('openai', [], null, 'image-group', 'gpt-image-2', 'auto')
    expect(mocks.logs.map(row => row[4])).toEqual(['openai'])
  }))

  it('uses GrsAI within the same group when the OpenAI pool is unavailable', () => withRelay(async request => {
    mocks.key.allowedProviders = ['openai', 'grsai']
    mocks.key.accountGroupId = 'image-group'
    mocks.pickAccount.mockResolvedValueOnce(null)
    mocks.fetch.mockResolvedValueOnce(Response.json({ id: 'fallback', status: 'succeeded', results: [{ url: 'https://files.example.com/fallback.png' }] }))

    const response = await request({ prompt: 'Draw a cat', response_format: 'url' }, '/v1/images/generations')

    expect(response.status).toBe(200)
    expect(JSON.parse(response.body).data).toEqual([{ url: 'https://files.example.com/fallback.png' }])
    expect(mocks.pickAccount.mock.calls.map(([provider, , , group]) => [provider, group])).toEqual([
      ['openai', 'image-group'], ['grsai', 'image-group'],
    ])
    expect(mocks.fetch).toHaveBeenCalledOnce()
    expect(mocks.logs.map(row => row[4])).toEqual(['grsai'])
  }))

  it.each([
    ['/api/openai/v1/images/generations', ['openai', 'grsai']],
    ['/v1/images/generations', ['openai']],
  ] as const)('keeps OpenAI routing when the path or key pins it (%s)', (path, providers) => withRelay(async request => {
    mocks.key.allowedProviders = providers
    mocks.pickAccount.mockResolvedValueOnce(null)

    expect((await request({ prompt: 'Draw a cat' }, path)).status).toBe(503)
    expect(mocks.pickAccount.mock.calls.map(([provider]) => provider)).toEqual(['openai'])
    expect(mocks.fetch).not.toHaveBeenCalled()
  }))

  it('returns an OpenAI generation rejection without submitting to GrsAI', () => withRelay(async request => {
    mocks.key.allowedProviders = ['openai', 'grsai']
    mocks.fetch.mockResolvedValueOnce(Response.json({ error: { code: 'content_policy_violation' } }, { status: 400 }))

    expect((await request({ prompt: 'Draw a cat' }, '/v1/images/generations')).status).toBe(400)
    expect(mocks.fetch).toHaveBeenCalledOnce()
    expect(mocks.pickAccount.mock.calls.map(([provider]) => provider)).toEqual(['openai'])
  }))
})

describe('GrsAI image relay', () => {
  it.each([
    ['/v1/images/generations', null, false, false],
    ['/v1/images/generations', ['openai', 'grsai'], true, true],
    ['/api/media/v1/images/generations', ['grsai'], false, false],
    ['/api/grsai/v1/images/generations', ['grsai'], false, true],
    ['/v1/images/edits', ['openai', 'grsai'], true, false],
    ['/api/media/v1/images/edits', ['grsai'], false, true],
  ] as const)('routes Image 2.6 basic on %s (providers=%j, alias=%s, stream=%s)', async (url, providers, alias, stream) => {
    mocks.key.allowedProviders = providers
    mocks.key.accountGroupId = 'image-group'
    if (alias) mocks.key.modelMappings = { picture: 'gpt-image-2.6' }
    mocks.fetch.mockResolvedValueOnce(Response.json({ id: 'supplier-26', status: 'succeeded', results: [{ url: 'https://files.example.com/cat.gif' }] }))
    await withRelay(async request => {
      const edits = url.endsWith('/edits')
      const images = ['https://example.com/input.png']
      const studio = url === '/api/media/v1/images/generations' && !stream
      const response = await request({ model: alias ? 'picture' : 'gpt-image-2.6', prompt: 'cat', size: '1024x1024', quality: 'auto',
        response_format: 'url', stream, ...(edits ? { images } : {}) }, url, studio ? { 'x-model-bridge-studio': '1' } : {})
      expect(response.status).toBe(200)
      expect(mocks.pickAccount.mock.calls[0]![0]).toBe('grsai')
      expect(mocks.pickAccount.mock.calls[0]![3]).toBe('image-group')
      expect(mocks.fetch).toHaveBeenCalledOnce()
      expect(mocks.fetch.mock.calls[0]![0]).toBe('https://grsai.dakka.com.cn/v1/api/generate')
      expect(JSON.parse(mocks.fetch.mock.calls[0]![1].body)).toMatchObject({ model: 'gpt-image-2.6', quality: 'auto', aspectRatio: '1024x1024', images: edits ? images : [] })
      expect(mocks.logs[0]![4]).toBe('grsai')
      expect(mocks.logs[0]![16]).toBe(1)
      expect(response.body).toContain('https://files.example.com/cat.gif')
      if (studio) expect(JSON.parse(response.body).data[0].studio_url).toMatch(/^\/api\/media\/v1\/studio-file\?ticket=/)
      if (stream) expect(response.body).toContain(`event: ${edits ? 'image_edit' : 'image_generation'}.completed`)
    })
  })
  it.each([false, true])('routes supplier-only keys on the standard path, stream=%s', async stream => {
    mocks.key.allowedProviders = ['grsai']
    mocks.key.accountGroupId = 'image-group'
    mocks.key.modelMappings = { picture: 'gpt-image-2.5-flare' }
    mocks.fetch.mockImplementation(async () => Response.json({ id: 'supplier-1', status: 'succeeded', results: [{ url: 'https://files.example.com/cat.png' }] }))
    await withRelay(async request => {
      const response = await request({ model: 'picture', prompt: 'cat', size: '1024x1024', response_format: 'url', stream }, '/v1/images/generations')
      expect(response.status).toBe(200)
      expect(mocks.pickAccount.mock.calls[0]![0]).toBe('grsai')
      expect(mocks.pickAccount.mock.calls[0]![3]).toBe('image-group')
      expect(JSON.parse(mocks.fetch.mock.calls[0]![1].body)).toMatchObject({ model: 'gpt-image-2.5-flare', aspectRatio: '1024x1024' })
      expect(mocks.logs[0]![4]).toBe('grsai')
      expect(mocks.logs[0]![16]).toBe(1)
      expect(response.body).toContain('https://files.example.com/cat.png')
      if (stream) expect(response.body).toContain('event: image_generation.completed')
    })
  })
  it('rejects supplier access and invalid parameters before any upstream call', async () => {
    mocks.key.allowedProviders = ['openai']
    await withRelay(async request => {
      expect((await request({ model: 'gpt-image-2', prompt: 'cat' }, '/api/grsai/v1/images/generations')).status).toBe(403)
      mocks.key.allowedProviders = ['grsai']
      expect((await request({ model: 'gpt-image-2', prompt: 'cat', n: 2 }, '/api/grsai/v1/images/generations')).status).toBe(400)
      expect(mocks.fetch).not.toHaveBeenCalled()
    })
  })
  it('does not duplicate a paid generation after a network timeout', async () => {
    mocks.key.allowedProviders = ['grsai']
    mocks.fetch.mockRejectedValue(new Error('request timed out'))
    await withRelay(async request => {
      const response = await request({ model: 'gpt-image-2', prompt: 'cat' }, '/api/grsai/v1/images/generations')
      expect(response.status).toBe(502)
      expect(mocks.fetch).toHaveBeenCalledTimes(1)
    })
  })
})

describe('MiniMax H3-Image relay', () => {
  it('relays /api/minimax/v1/images/generations and records text + image token usage', () => withRelay(async request => {
    mocks.balance = 10_000_000
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({
      created: 1700000000,
      data: [{ url: 'https://cdn.example/minimax.png', size: '1024x1024' }],
      usage: {
        input_tokens: 45,
        input_tokens_details: { text_tokens: 45 },
        output_tokens: 2048,
        output_tokens_details: { image_tokens: 2048 },
        generated_images: 1,
      },
    }), { headers: { 'content-type': 'application/json' } }))

    const response = await request(
      { model: 'minimax-h3-image', prompt: 'a mountain lake', aspect_ratio: '1:1', area: '1K' },
      '/api/minimax/v1/images/generations',
    )
    expect(response.status).toBe(200)
    expect(mocks.pickAccount.mock.calls[0]?.[0]).toBe('minimax')
    expect(mocks.pickAccount.mock.calls[0]?.[4]).toBe('minimax-h3-image')
    const [upstreamUrl, init] = mocks.fetch.mock.calls[0]!
    expect(upstreamUrl).toBe('https://api.minimaxi.com/v1/images/generations')
    expect(JSON.parse(init.body)).toEqual({
      model: 'MiniMax-H3-Image',
      prompt: 'a mountain lake',
      n: 1,
      response_format: 'b64_json',
      aspect_ratio: '1:1',
      area: '1K',
    })
    expect(mocks.logs).toHaveLength(1)
    expect(mocks.logs[0]?.slice(4, 6)).toEqual(['minimax', 'minimax-h3-image'])
    expect(mocks.logs[0]?.[9]).toBe(45)
    expect(mocks.logs[0]?.slice(14, 19)).toEqual([0, 2048, 1, '1024x1024', 'MiniMax-H3-Image'])
  }))

  it('supports JSON and multipart requests on /api/minimax/v1/images/edits', async () => {
    mocks.balance = 10_000_000
    mocks.fetch
      .mockResolvedValueOnce(new Response(JSON.stringify({
        created: 1,
        data: [{ url: 'https://cdn.example/edit-json.png', size: '1536x1024' }],
        usage: {
          input_tokens: 1200,
          input_tokens_details: { text_tokens: 100, image_tokens: 1100 },
          output_tokens: 2048,
          output_tokens_details: { image_tokens: 2048 },
          generated_images: 1,
        },
      }), { headers: { 'content-type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        created: 2,
        data: [{ url: 'https://cdn.example/edit-multipart.png', size: '1024x1024' }],
        usage: {
          input_tokens: 900,
          input_tokens_details: { text_tokens: 50, image_tokens: 850 },
          output_tokens: 1024,
          generated_images: 1,
        },
      }), { headers: { 'content-type': 'application/json' } }))

    await withRelay(async request => {
      const jsonRes = await request({
        model: 'minimax-h3-image-highspeed',
        prompt: 'turn sky golden',
        image: ['https://example.com/base.png'],
      }, '/api/minimax/v1/images/edits')
      expect(jsonRes.status).toBe(200)
      const [url1, init1] = mocks.fetch.mock.calls[0]!
      expect(url1).toBe('https://api.minimaxi.com/v1/images/edits')
      expect(JSON.parse(init1.body)).toMatchObject({
        model: 'MiniMax-H3-Image-Highspeed',
        images: [{ image_url: 'https://example.com/base.png' }],
      })
      expect(mocks.logs[0]?.slice(14, 19)).toEqual([1100, 2048, 1, '1536x1024', 'MiniMax-H3-Image-Highspeed'])
    })

    const app = Fastify()
    registerRelayRoutes(app)
    const origin = await app.listen({ host: '127.0.0.1', port: 0 })
    try {
      const form = new FormData()
      form.append('model', 'MiniMax-H3-Image')
      form.append('prompt', 'add snow')
      form.append('image', new Blob([Buffer.from('fake-png-bytes')], { type: 'image/png' }), 'ref.png')
      const res = await fetch(`${origin}/api/minimax/v1/images/edits`, {
        method: 'POST',
        headers: { authorization: 'Bearer mb-test' },
        body: form,
        signal: AbortSignal.timeout(5_000),
      })
      await res.text()
      await waitForPendingUsage()
      expect(res.status).toBe(200)
      const [url2, init2] = mocks.fetch.mock.calls[1]!
      expect(url2).toBe('https://api.minimaxi.com/v1/images/edits')
      expect(JSON.parse(init2.body)).toMatchObject({
        model: 'MiniMax-H3-Image',
        prompt: 'add snow',
        images: [{ image_url: `data:image/png;base64,${Buffer.from('fake-png-bytes').toString('base64')}` }],
      })
    } finally {
      await app.close()
    }
  })

  it('auto-dispatches MiniMax on /v1/images/generations and enforces key provider restrictions', () => withRelay(async request => {
    mocks.balance = 10_000_000
    mocks.fetch.mockResolvedValue(new Response(JSON.stringify({
      created: 1,
      data: [{ url: 'https://cdn.example/out.png' }],
      usage: { input_tokens: 30, output_tokens: 1024, generated_images: 1 },
    }), { headers: { 'content-type': 'application/json' } }))

    const byModel = await request({ model: 'MiniMax-H3-Image', prompt: 'forest' }, '/v1/images/generations')
    expect(byModel.status).toBe(200)
    expect(mocks.pickAccount.mock.calls[0]?.[0]).toBe('minimax')
    expect(mocks.pickAccount.mock.calls[0]?.[4]).toBe('MiniMax-H3-Image')

    mocks.key.allowedProviders = ['minimax']
    const byKey = await request({ prompt: 'desert' }, '/v1/images/generations')
    expect(byKey.status).toBe(200)
    const lastBody = JSON.parse(mocks.fetch.mock.calls[1]![1].body)
    expect(lastBody.model).toBe('MiniMax-H3-Image')

    mocks.pickAccount.mockClear()
    mocks.key.allowedProviders = ['openai']
    const forbidden = await request({ model: 'MiniMax-H3-Image', prompt: 'cat' }, '/v1/images/generations')
    expect(forbidden.status).toBe(403)
    expect(mocks.pickAccount).not.toHaveBeenCalled()
  }))

  it('keeps GrsAI defaults and routes MiniMax aliases for a mixed key', () => withRelay(async request => {
    mocks.balance = 10_000_000
    mocks.key.allowedProviders = ['grsai', 'minimax']
    mocks.key.modelMappings = { 'image-alias': 'MiniMax-H3-Image' }
    mocks.fetch.mockImplementation(async (url: string) => url.includes('minimaxi.com')
      ? Response.json({ data: [{ url: 'https://files.example.com/minimax.jpg' }] })
      : Response.json({ id: 'supplier-image', status: 'succeeded', results: [{ url: 'https://files.example.com/supplier.png' }] }))

    const path = '/v1/images/generations'
    const body = { prompt: 'a cat', response_format: 'url' }
    for (const payload of [body, { ...body, model: 'gpt-image-2' }]) {
      const response = await request(payload, path)
      expect(response.status).toBe(200)
      expect(JSON.parse(response.body).data[0].url).toBe('https://files.example.com/supplier.png')
    }
    const miniMax = await request({ ...body, model: 'image-alias' }, path)
    expect(miniMax.status).toBe(200)
    expect(JSON.parse(miniMax.body).data[0].url).toBe('https://files.example.com/minimax.jpg')
    expect(mocks.pickAccount.mock.calls.map(([provider]) => provider)).toEqual(['grsai', 'grsai', 'minimax'])
  }))

  it('streams MiniMax image SSE events and records completed usage', () => withRelay(async request => {
    mocks.balance = 10_000_000
    mocks.fetch.mockResolvedValueOnce(sse([
      { type: 'image_generation.partial_succeeded', image_index: 0, url: 'https://cdn.example/p0.png', size: '2048x2048' },
      { type: 'image_generation.partial_failed', image_index: 1, code: '1027', message: 'Image did not pass review.' },
      {
        type: 'image_generation.completed',
        usage: {
          input_tokens: 60,
          input_tokens_details: { text_tokens: 60 },
          output_tokens: 4096,
          output_tokens_details: { image_tokens: 4096 },
          generated_images: 1,
        },
      },
    ]))

    const response = await request(
      { model: 'MiniMax-H3-Image', prompt: 'cyberpunk alley', n: 2, stream: true },
      '/api/minimax/v1/images/generations',
    )
    expect(response.status).toBe(200)
    expect(response.contentType).toContain('text/event-stream')
    expect(events(response.body).map(event => event.type)).toEqual([
      'image_generation.partial_succeeded', 'image_generation.partial_failed', 'image_generation.completed',
    ])
    expect(mocks.logs).toHaveLength(1)
    expect(mocks.logs[0]?.[9]).toBe(60)
    expect(mocks.logs[0]?.slice(15, 19)).toEqual([4096, 1, '2048x2048', 'MiniMax-H3-Image'])
    expect(mocks.logs[0]?.[22]).toBe('success')
  }))

  it('ends a truncated MiniMax image stream with an error and retains the delivered image count', () => withRelay(async request => {
    mocks.fetch.mockResolvedValueOnce(sse([
      { type: 'image_generation.partial_succeeded', image_index: 0, url: 'https://cdn.example/cat.jpg', size: '1024x1024' },
    ]))
    const response = await request(
      { model: 'MiniMax-H3-Image', prompt: 'a cat', n: 2, stream: true },
      '/api/minimax/v1/images/generations',
    )
    expect(response.status).toBe(200)
    expect(response.body).toContain('event: error\n')
    expect(events(response.body)).toEqual([
      expect.objectContaining({ type: 'image_generation.partial_succeeded', image_index: 0 }),
      expect.objectContaining({ type: 'error', error: expect.objectContaining({ code: 'upstream_stream_closed' }) }),
    ])
    expect(mocks.logs[0]?.slice(15, 19)).toEqual([0, 1, '1024x1024', 'MiniMax-H3-Image'])
    expect(mocks.logs[0]?.slice(22, 24)).toEqual(['error', 'upstream_stream_closed'])
    expect(mocks.logs[0]?.[36]).toBe('missing')
    expect(mocks.fetch).toHaveBeenCalledOnce()
  }))

  it('passes through the upstream MiniMax error as the only terminal event', () => withRelay(async request => {
    const failure = { type: 'error', error: { type: 'server_error', http_code: '500', message: 'Image generation failed.' },
      usage: { input_tokens: 0, output_tokens: 0, generated_images: 0 } }
    mocks.fetch.mockResolvedValueOnce(sse([failure]))
    const response = await request({ model: 'MiniMax-H3-Image', prompt: 'a cat', stream: true }, '/api/minimax/v1/images/generations')
    expect(events(response.body)).toEqual([failure])
    expect(mocks.logs[0]?.slice(22, 24)).toEqual(['error', 'server_error'])
  }))

  it('rejects invalid MiniMax image params before pickAccount and avoids retrying timeouts or billable failures', async () => {
    mocks.balance = 10_000_000
    await withRelay(async request => {
      const invalid = await request(
        { model: 'MiniMax-H3-Image', prompt: 'cat', stream: true, response_format: 'b64_json' },
        '/api/minimax/v1/images/generations',
      )
      expect(invalid.status).toBe(400)
      expect(mocks.pickAccount).not.toHaveBeenCalled()
      expect(mocks.fetch).not.toHaveBeenCalled()
    })

    mocks.fetch.mockRejectedValueOnce(new Error('ETIMEDOUT'))
    await withRelay(async request => {
      const timedOut = await request(
        { model: 'MiniMax-H3-Image', prompt: 'cat' },
        '/api/minimax/v1/images/generations',
      )
      expect(timedOut.status).toBe(502)
      expect(mocks.fetch).toHaveBeenCalledTimes(1)
    })

    mocks.fetch.mockReset()
    mocks.accounts.push({ id: 'account-2', concurrencyLimit: null, metadata: null })
    mocks.fetch.mockResolvedValueOnce(new Response(Buffer.from(JSON.stringify({
      error: { code: 'server_error', message: 'failed after partial work' },
      usage: { input_tokens: 50, output_tokens: 1024, generated_images: 1 },
    })), { status: 500 }))
    await withRelay(async request => {
      const billableFailure = await request(
        { model: 'MiniMax-H3-Image', prompt: 'cat', stream: true },
        '/api/minimax/v1/images/generations',
      )
      expect(billableFailure.status).toBe(500)
      expect(mocks.fetch).toHaveBeenCalledTimes(1)
      expect(JSON.parse(billableFailure.body).usage).toMatchObject({ input_tokens: 50, output_tokens: 1024 })
      expect(mocks.logs.at(-1)?.slice(15, 17)).toEqual([1024, 1])
    })
  })

  it('applies the response buffer limit while classifying a MiniMax HTTP error', async () => {
    const originalLimit = config.UPSTREAM_BUFFER_MAX_BYTES
    config.UPSTREAM_BUFFER_MAX_BYTES = 1_024
    try {
      mocks.fetch.mockResolvedValueOnce(Response.json({ error: { message: 'details '.repeat(160) } }, { status: 429 }))
      await withRelay(async request => {
        const response = await request({ prompt: 'a cat' }, '/api/minimax/v1/images/generations')
        expect(response.status).toBe(502)
        expect(JSON.parse(response.body).code).toBe('response_too_large')
        expect(mocks.fetch).toHaveBeenCalledOnce()
      })
    } finally {
      config.UPSTREAM_BUFFER_MAX_BYTES = originalLimit
    }
  })

  it('times out and cancels a stalled MiniMax HTTP error body', async () => {
    const originalTimeout = config.UPSTREAM_IDLE_TIMEOUT_MS
    config.UPSTREAM_IDLE_TIMEOUT_MS = 25
    try {
      const cancel = vi.fn()
      const body = new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(Buffer.from('{')) },
        cancel,
      })
      mocks.fetch.mockResolvedValueOnce(new Response(body, { status: 429, headers: { 'content-type': 'application/json' } }))
      await withRelay(async request => {
        const response = await request({ prompt: 'a cat', stream: true }, '/api/minimax/v1/images/generations')
        expect(response.status).toBe(502)
        expect(JSON.parse(response.body).code).toBe('upstream_idle_timeout')
        expect(cancel).toHaveBeenCalledOnce()
        expect(mocks.fetch).toHaveBeenCalledOnce()
      })
    } finally {
      config.UPSTREAM_IDLE_TIMEOUT_MS = originalTimeout
    }
  })
})

describe('Qwen Chat cache usage', () => {
  it.each([false, true])('records the reported 1h cache-write split (stream=%s)', stream => withRelay(async request => {
    const usage = {
      prompt_tokens: 4000, completion_tokens: 12,
      prompt_tokens_details: {
        cached_tokens: 200, cache_write_tokens: 3500, cache_creation_input_tokens: 3500,
        cache_creation: { ephemeral_5m_input_tokens: 1000, ephemeral_1h_input_tokens: 2500 },
      },
    }
    mocks.fetch.mockResolvedValueOnce(stream ? sse([{ usage }]) : Response.json({ usage }))
    const response = await request({ model: 'qwen4-max', messages: [{ role: 'user', content: 'hi' }], stream,
      prompt_cache_options: { mode: 'implicit', ttl: '1h' } }, '/api/qwen/v1/chat/completions')
    expect(response.status).toBe(200)
    expect(mocks.logs[0]?.slice(9, 14)).toEqual([300, 12, 0, 3500, 200])
    expect(JSON.parse(String(mocks.logs[0]?.[34]))).toMatchObject({ cacheCreate1hTokens: 2500 })
  }))
})

const prompt = { model: 'gpt-5.4', stream: true, input: 'Hi' }

describe('structured OpenAI error fields', () => {
  it.each([
    { url: '/v1/responses', status: 400, code: 'context_length_exceeded', param: 'input' },
    { url: '/api/sub2api/v1/responses', status: 400, code: 'invalid_encrypted_content', param: 'input[2].encrypted_content' },
    { url: '/v1/responses', status: 200, code: 'invalid_encrypted_content', param: null },
  ])('carries upstream HTTP $status diagnostics into the terminal event at $url', ({ url, status, code, param }) => withRelay(async request => {
    if (url.includes('sub2api')) mocks.accounts[0]!.proxyUrl = 'https://relay.example'
    const error = { type: 'invalid_request_error', code, param, message: 'Request could not be processed' }
    mocks.fetch.mockResolvedValueOnce(Response.json({ error: { ...error, internal: 'private detail' } }, { status }))
    const response = await request(prompt, url)
    expect(response.status, response.body).toBe(200)
    const output = events(response.body)
    expect(output.map(event => event.type)).toEqual(['response.created', 'response.in_progress', 'response.failed'])
    expect(output.at(-1)?.response.error).toEqual(error)
    expect(mocks.fetch).toHaveBeenCalledOnce()
    expect(mocks.penalizeAccount).not.toHaveBeenCalled()
    expect(mocks.penalizeAccountModel).not.toHaveBeenCalled()
    expect(mocks.logs[0]?.[23]).toBe(code)
  }))

  it('omits malformed or oversized fields and redacts diagnostic URLs on relay errors', () => withRelay(async request => {
    mocks.accounts[0]!.proxyUrl = 'https://relay.example'
    mocks.fetch.mockResolvedValueOnce(Response.json({ error: {
      code: 'invalid_encrypted_content', type: { private: 'hidden' }, param: 'x'.repeat(257),
      message: 'Invalid input at https://internal.example/request',
    } }, { status: 400 }))
    const response = await request(prompt, '/api/sub2api/v1/responses')
    expect(events(response.body).at(-1)?.response.error).toEqual({
      code: 'invalid_encrypted_content', message: 'Invalid input at [redacted-url]',
    })
  }))

  it('retains the same public fields on a compatible Chat HTTP error', () => withRelay(async request => {
    mocks.accounts[0]!.proxyUrl = 'https://relay.example'
    const error = { code: 'invalid_encrypted_content', type: 'invalid_request_error', param: null, message: 'Invalid input' }
    mocks.fetch.mockResolvedValueOnce(Response.json({ error: { ...error, internal: 'private detail' } }, { status: 400 }))
    const response = await request({ model: 'gpt-5.4', messages: [{ role: 'user', content: 'Hi' }] }, '/api/sub2api/v1/chat/completions')
    expect(response.status).toBe(400)
    expect(JSON.parse(response.body).error).toEqual(error)
  }))
})

describe('Grok context-window errors', () => {
  const oversized = 'Failed to start sampling: [input_too_large] (612345 tokens > 500000 tokens) at https://internal.example'

  it.each([
    { url: '/v1/responses', stream: true, error: { code: 'invalid-argument', error: oversized }, window: '750000', expected: '750000' },
    { url: '/api/grok/v1/responses', stream: false, error: { error: { message: oversized } }, window: 'invalid', expected: '500000' },
    { url: '/api/grok/v1/chat/completions', stream: true, error: { error: oversized }, window: undefined, expected: '500000' },
    { url: '/v1/chat/completions', stream: false, error: { error: { code: 'context_length_exceeded', message: 'Context window exceeded' } }, window: '400000', expected: '400000' },
    { url: '/api/grok/v1/responses', stream: true, error: { error: '[input_too_large]' }, window: '0', expected: null },
  ])('returns a compactable HTTP 400 at $url (stream=$stream, upstream window=$window)', ({ url, stream, error, window, expected }) => withRelay(async request => {
    mocks.fetch.mockResolvedValueOnce(Response.json(error, { status: 400, headers: window ? { 'X-Grok-Context-Window': window } : {} }))

    const input = url.endsWith('/responses') ? { input: 'Hi' } : { messages: [{ role: 'user', content: 'Hi' }] }
    const response = await request({ model: 'grok-4.7', stream, ...input }, url)
    expect(response.status).toBe(400)
    expect(response.contentType).toContain('application/json')
    expect(response.headers.get('x-grok-context-window')).toBe(expected)
    expect(JSON.parse(response.body).error).toMatchObject({ type: 'invalid_request_error', code: 'context_length_exceeded' })
    expect(response.body).not.toContain('internal.example')
    expect(mocks.fetch).toHaveBeenCalledOnce()
    expect(mocks.penalizeAccount).not.toHaveBeenCalled()
    expect(mocks.penalizeAccountModel).not.toHaveBeenCalled()
    expect(mocks.logs).toHaveLength(1)
    expect(mocks.logs[0]?.slice(22, 24)).toEqual(['error', 'context_length_exceeded'])
  }))

  it('leaves other Grok invalid-argument errors on the normal path', () => withRelay(async request => {
    const error = { code: 'invalid-argument', error: 'A tool argument is required.' }
    mocks.fetch.mockResolvedValueOnce(Response.json(error, { status: 400, headers: { 'x-grok-context-window': '500000' } }))
    const response = await request({ model: 'grok-4.7', messages: [{ role: 'user', content: 'Hi' }] }, '/api/grok/v1/chat/completions')
    expect(response.status).toBe(400)
    expect(response.headers.get('x-grok-context-window')).toBeNull()
    expect(JSON.parse(response.body)).toEqual(error)
  }))
})

describe('weighted subscription relay settlement', () => {
  it.each([
    ['/v1/responses', false], ['/v1/responses', true],
    ['/v1/chat/completions', false], ['/v1/chat/completions', true],
    ['/api/claude/v1/messages', false], ['/api/claude/v1/messages', true],
  ] as const)('keeps the subscription meter through %s stream=%s', (url, stream) => withRelay(async request => {
    mocks.key.accountGroupId = 'group-1'
    mocks.resolveActiveSubscription.mockResolvedValue({ subscriptionId: 'sub-1', quotaMode: 'usage', usageWindows: [{ remaining: 100 }] })
    const anthropic = url.includes('/messages')
    if (anthropic) mocks.fetch.mockImplementation(async () => claudeResponse())
    const result = await request({ model: anthropic ? 'claude-sonnet-5' : 'gpt-5.4', stream,
      input: 'Hi', messages: [{ role: 'user', content: 'Hi' }], max_tokens: 100 }, url)
    expect(result.status).toBe(200)
    expect(mocks.consumeWeightedSubscriptionUsage).toHaveBeenCalledWith(expect.anything(), 'sub-1', 10, expect.any(Number), expect.any(String))
    expect(mocks.consumeSubscriptionUsage).not.toHaveBeenCalled()
    expect(mocks.transactions).toHaveLength(0)
    expect(mocks.balance).toBe(1000)
    expect(mocks.logs[0]?.slice(37, 39)).toEqual(['sub-1', 10])
  }))
})

describe('Claude Code safeguard protocol passthrough', () => {
  const routes = [
    { url: '/api/claude/v1/messages?beta=true', provider: 'claude' },
    { url: '/v1/messages?beta=true', provider: 'claude' },
    { url: '/api/sub2api/v1/messages?beta=true', provider: 'sub2api' },
    { url: '/v1/messages?beta=true', provider: 'sub2api' },
  ]

  it.each(routes.flatMap(route => [false, true].map(stream => ({ ...route, stream }))))(
    'preserves requests and verdicts on $provider $url with stream=$stream',
    ({ url, provider, stream }) => withRelay(async request => {
      mocks.key.allowedProviders = [provider]
      mocks.accounts[0]!.proxyUrl = 'https://gateway.example/v1'
      const toolId = 'toolu_original_safeguard_id'
      // Opaque fixtures: the gateway must not depend on a particular version
      // of the safeguards schema or reinterpret an upstream denial.
      const results = [{ tool_use_id: toolId, decision: 'deny', future_detail: { reason: 'test denial' } }]
      const message = {
        id: 'msg_safeguards', type: 'message', role: 'assistant', model: 'claude-opus-5-5',
        content: [{ type: 'tool_use', id: toolId, name: 'Bash', input: { command: 'pwd' } }],
        stop_reason: 'tool_use', safeguard_results: results,
        usage: { input_tokens: 100, output_tokens: 7 }, future_response_field: { preserved: true },
      }
      const events = [
        { type: 'message_start', message: { ...message, content: [], usage: { input_tokens: 100 } } },
        { type: 'content_block_start', index: 0, content_block: message.content[0] },
        { type: 'content_block_stop', index: 0, safeguard_results: results },
        { type: 'message_delta', delta: { stop_reason: 'tool_use', safeguard_results: results }, usage: { output_tokens: 7 } },
        { type: 'message_stop' },
        { type: 'future_safeguard_event', safeguard_results: results },
      ]
      const responseText = stream
        ? ': upstream keepalive\n\nevent: ping\ndata: {"type":"ping"}\n\n' +
          events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')
        : JSON.stringify(message)
      const bytes = new TextEncoder().encode(responseText)
      mocks.fetch.mockResolvedValueOnce(new Response(new ReadableStream({
        start(controller) {
          // Split inside JSON and SSE separators to exercise stream framing.
          for (let offset = 0; offset < bytes.length; offset += 31) controller.enqueue(bytes.slice(offset, offset + 31))
          controller.close()
        },
      }), { headers: { 'content-type': stream ? 'text/event-stream' : 'application/json' } }))
      const payload = {
        model: 'claude-opus-5-5', stream,
        safeguards: { future_setting: { enabled: true } }, future_request_field: { preserved: true },
        system: [{ type: 'text', text: 'x-anthropic-billing-header: cc_version=2.1.281; cch=original;' }],
        tools: [{ name: 'Bash', input_schema: { type: 'object' } }],
        messages: [
          { role: 'assistant', content: [{ type: 'tool_use', id: toolId, name: 'Bash', input: { command: 'pwd' } }] },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: '/workspace' }] },
        ],
      }
      const beta = 'future-safeguards-test, future-capability-test'
      const response = await request(payload, url, {
        'anthropic-beta': beta, 'anthropic-version': '2023-06-01',
        'user-agent': 'claude-cli/2.1.281 (external, cli)', 'x-api-key': 'mb-client-secret',
      })
      expect(response.status).toBe(200)
      expect(response.body).toBe(responseText)
      expect(response.contentType).toContain(stream ? 'text/event-stream' : 'application/json')
      const [upstreamUrl, init] = mocks.fetch.mock.calls[0]!
      expect(upstreamUrl).toBe(provider === 'claude'
        ? 'https://api.anthropic.com/v1/messages' : 'https://gateway.example/v1/messages')
      expect(JSON.parse(init.body)).toEqual(payload)
      const sentHeaders = new Headers(init.headers)
      expect(sentHeaders.get('anthropic-beta')?.startsWith(beta)).toBe(true)
      expect(sentHeaders.get('anthropic-version')).toBe('2023-06-01')
      expect(sentHeaders.get('authorization')).toBe('Bearer test-upstream-token')
      expect(sentHeaders.get('x-api-key')).toBe(provider === 'sub2api' ? 'test-upstream-token' : null)
      expect(mocks.logs).toHaveLength(1)
      expect(mocks.logs[0]?.slice(9, 11)).toEqual([100, 7])
      expect(mocks.quota).toBe(mocks.cost)
    }),
  )

  it.each([false, true])('does not invent a verdict for an unsupported upstream with stream=%s', stream => withRelay(async request => {
    mocks.fetch.mockResolvedValueOnce(stream ? claudeResponse() : new Response(JSON.stringify({
      id: 'msg_without_safeguards', content: [], usage: { input_tokens: 100, output_tokens: 100 },
    }), { headers: { 'content-type': 'application/json' } }))
    const response = await request({ model: 'claude-sonnet-5', stream, messages: [], safeguards: {} }, '/v1/messages', {
      'anthropic-beta': 'future-safeguards-test',
    })
    expect(response.status).toBe(200)
    expect(response.body).not.toContain('safeguard_results')
    expect(mocks.quota).toBe(mocks.cost)
  }))
})

describe('Sub2API converted Messages usage', () => {
  it('records input and cache counts that only arrive in the final message_delta', () => withRelay(async request => {
    mocks.key.allowedProviders = ['sub2api']
    mocks.accounts[0]!.proxyUrl = 'https://gateway.example/v1'
    // Sub2API serving a GPT account over Messages: message_start reports 0.
    mocks.fetch.mockResolvedValueOnce(sse([
      { type: 'message_start', message: { id: 'msg_gpt', model: 'gpt-6-sol', usage: { input_tokens: 0, output_tokens: 0 } } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hi' } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' },
        usage: { input_tokens: 1200, output_tokens: 80, cache_read_input_tokens: 3000, cache_creation_input_tokens: 0 } },
      { type: 'message_stop' },
    ]))
    const response = await request({ model: 'gpt-6-sol', stream: true, max_tokens: 64, messages: [{ role: 'user', content: 'Hi' }] }, '/v1/messages')
    expect(response.status).toBe(200)
    expect(mocks.logs).toHaveLength(1)
    // input, output, reasoning, cache create, cache read
    expect(mocks.logs[0]?.slice(9, 14)).toEqual([1200, 80, 0, 0, 3000])
    expect(mocks.logs[0]?.[36]).toBe('upstream')
  }))
})

describe('relay settlement', () => {
  it('persists an over-balance charge and rejects the next request', () => withRelay(async (request) => {
    const first = await request(prompt)
    expect(first.status).toBe(200)
    expect(first.body).toContain('Paid answer')
    expect(mocks.balance).toBe(-9_000)
    expect(mocks.quota).toBe(0.01)
    expect(mocks.logs).toHaveLength(1)
    expect(mocks.transactions[0]?.slice(2, 5)).toEqual(['usage', -10_000, -9_000])
    expect(mocks.transactions[0]?.[5]).toBe(mocks.logs[0]?.[0])
    const second = await request(prompt)
    expect(second.status).toBe(402)
    expect(mocks.fetch).toHaveBeenCalledTimes(1)
    expect(mocks.query.mock.calls.some(call => call[0] === 'ROLLBACK')).toBe(false)
  }))

  it('persists subscription overflow and blocks repeated fallback into debt', () => withRelay(async (request) => {
    mocks.balance = 0
    mocks.key.accountGroupId = 'group-1'
    expect((await request(prompt)).status).toBe(200)
    expect(mocks.consumeSubscriptionUsage).toHaveBeenCalledWith(expect.anything(), 'sub-1', 0.01)
    expect(mocks.logs[0]?.[21]).toBe('balance')
    expect(mocks.balance).toBe(-10_000)
    expect((await request(prompt)).status).toBe(402)
    expect(mocks.fetch).toHaveBeenCalledTimes(1)
  }))

  it('settles all requests already in flight when the balance runs out', () => withRelay(async (request) => {
    let ready!: () => void
    const bothAdmitted = new Promise<void>(resolve => { ready = resolve })
    let calls = 0
    mocks.fetch.mockImplementation(async () => {
      if (++calls === 2) ready()
      await bothAdmitted
      return openaiResponse()
    })
    const responses = await Promise.all([request(prompt), request(prompt)])
    expect(responses.map(response => response.status)).toEqual([200, 200])
    expect(mocks.balance).toBe(-19_000)
    expect(mocks.quota).toBe(0.02)
    expect(mocks.logs).toHaveLength(2)
    expect(mocks.transactions).toHaveLength(2)
  }))

  it('allows calls again after a top-up covers the debt', () => withRelay(async (request) => {
    await request(prompt)
    await adjustWalletUsd({ userId: 'user-1', amount: 0.02 })
    expect(mocks.balance).toBe(11_000)
    expect((await request(prompt)).status).toBe(200)
    expect(mocks.balance).toBe(1_000)
    expect(mocks.logs).toHaveLength(2)
  }))
})

describe('legacy Chat function calling', () => {
  const legacyRequest = (model: string, stream: boolean) => ({
    model, stream, max_tokens: 100,
    functions: [{ name: 'get_weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } }],
    function_call: 'auto',
    messages: [
      { role: 'user', content: 'Weather in SF?' },
      { role: 'assistant', content: null, function_call: { name: 'get_weather', arguments: '{"city":"SF"}' } },
      { role: 'function', name: 'get_weather', content: '72F' },
      { role: 'user', content: 'And tomorrow?' },
    ],
  })

  const expectLegacyCall = (body: string, stream: boolean) => {
    expect(body).not.toContain('tool_calls')
    if (stream) {
      expect(body).toContain('"function_call":{"name":"get_weather","arguments":""}')
      expect(body).toContain('"finish_reason":"function_call"')
    } else {
      expect(JSON.parse(body)).toMatchObject({ choices: [{ finish_reason: 'function_call',
        message: { role: 'assistant', function_call: { name: 'get_weather', arguments: '{"city":"SF"}' } } }] })
    }
  }

  it.each([true, false])('pairs history and answers in the legacy shape through OpenAI (stream=%s)', stream => withRelay(async request => {
    mocks.fetch.mockResolvedValueOnce(sse([
      { type: 'response.output_item.added', output_index: 0, item: { id: 'fc_1', type: 'function_call', call_id: 'call_1', name: 'get_weather', arguments: '' } },
      { type: 'response.function_call_arguments.delta', item_id: 'fc_1', output_index: 0, delta: '{"city":"SF"}' },
      { type: 'response.completed', response: { id: 'resp_fn', model: 'gpt-5.4', status: 'completed',
        output: [{ type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'get_weather', arguments: '{"city":"SF"}' }],
        usage: { input_tokens: 10, output_tokens: 5 } } },
    ]))
    const response = await request(legacyRequest('gpt-5.4', stream), '/v1/chat/completions')
    expect(response.status).toBe(200)
    const sent = JSON.parse(mocks.fetch.mock.calls[0]![1].body)
    expect(sent.tools).toEqual([expect.objectContaining({ type: 'function', name: 'get_weather' })])
    expect(sent.tool_choice).toBe('auto')
    expect(sent.input).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'function_call', call_id: 'call_legacy_1', name: 'get_weather' }),
      expect.objectContaining({ type: 'function_call_output', call_id: 'call_legacy_1', output: '72F' }),
    ]))
    expectLegacyCall(response.body, stream)
  }))

  it.each([true, false])('pairs history and answers in the legacy shape through Claude (stream=%s)', stream => withRelay(async request => {
    mocks.fetch.mockResolvedValueOnce(sse([
      { type: 'message_start', message: { id: 'msg_fn', model: 'claude-sonnet-5', usage: { input_tokens: 10 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'get_weather', input: {} } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"city":"SF"}' } },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } },
      { type: 'message_stop' },
    ]))
    const response = await request(legacyRequest('claude-sonnet-5', stream), '/api/claude/v1/chat/completions')
    expect(response.status).toBe(200)
    const sent = JSON.parse(mocks.fetch.mock.calls[0]![1].body)
    expect(sent.tools).toEqual([expect.objectContaining({ name: 'get_weather' })])
    expect(sent.messages).toEqual(expect.arrayContaining([
      { role: 'assistant', content: [expect.objectContaining({ type: 'tool_use', id: 'call_legacy_1', name: 'get_weather', input: { city: 'SF' } })] },
      expect.objectContaining({ role: 'user', content: expect.arrayContaining([
        expect.objectContaining({ type: 'tool_result', tool_use_id: 'call_legacy_1', content: '72F' })]) }),
    ]))
    expectLegacyCall(response.body, stream)
  }))

  it('keeps tool_calls for a caller that also declares tools', () => withRelay(async request => {
    mocks.fetch.mockResolvedValueOnce(sse([
      { type: 'response.completed', response: { id: 'resp_fn', model: 'gpt-5.4', status: 'completed',
        output: [{ type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'get_weather', arguments: '{}' }],
        usage: { input_tokens: 10, output_tokens: 5 } } },
    ]))
    const response = await request({ ...legacyRequest('gpt-5.4', false),
      tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: {} } } }] }, '/v1/chat/completions')
    expect(JSON.parse(response.body)).toMatchObject({ choices: [{ finish_reason: 'tool_calls',
      message: { tool_calls: [expect.objectContaining({ function: expect.objectContaining({ name: 'get_weather' }) })] } }] })
  }))
})

describe('Claude Chat Completions response format', () => {
  it.each([false, undefined])('returns buffered JSON for stream=%s', (stream) => withRelay(async (request) => {
    mocks.balance = 20_000
    mocks.fetch.mockImplementation(async () => claudeResponse())
    const response = await request({ model: 'claude-sonnet-5', stream,
      messages: [{ role: 'user', content: 'Hi' }] }, '/api/claude/v1/chat/completions')
    expect(response.status).toBe(200)
    expect(response.contentType).toContain('application/json')
    expect(JSON.parse(response.body)).toMatchObject({ object: 'chat.completion',
      choices: [{ message: { role: 'assistant', content: 'Hello' }, finish_reason: 'stop' }] })
    expect(JSON.parse(mocks.fetch.mock.calls[0]![1].body).stream).toBe(true)
    expect(mocks.balance).toBe(10_000)
    expect(mocks.logs[0]?.slice(9, 11)).toEqual([100, 100])
  }))

  it('keeps the client alive while the upstream only sends events the transform drops', () => withRelay(async (request) => {
    const realSetInterval = globalThis.setInterval
    let heartbeat: (() => void) | undefined
    const interval = vi.spyOn(globalThis, 'setInterval').mockImplementation(((callback: () => void, ms?: number) => {
      if (ms !== 15_000) return realSetInterval(callback, ms)
      heartbeat = callback
      return realSetInterval(() => undefined, 1 << 30)
    }) as typeof setInterval)
    const realNow = Date.now.bind(Date)
    let offset = 0
    const now = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset)
    const encoder = new TextEncoder()
    let upstream!: ReadableStreamDefaultController<Uint8Array>
    const send = (event: unknown) => upstream.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`))
    mocks.fetch.mockResolvedValueOnce(new Response(new ReadableStream<Uint8Array>({ start(controller) { upstream = controller } }),
      { headers: { 'content-type': 'text/event-stream' } }))
    try {
      const pending = request({ model: 'claude-sonnet-5', stream: true,
        messages: [{ role: 'user', content: 'Hi' }] }, '/api/claude/v1/chat/completions')
      // message_start passes pre-output error peeking while producing no Chat Completions chunk yet.
      send({ type: 'message_start', message: { id: 'msg_ping', model: 'claude-sonnet-5', usage: { input_tokens: 10 } } })
      await vi.waitFor(() => expect(heartbeat).toBeDefined())
      offset += 20_000
      // Upstream traffic right before the tick used to suppress the keepalive.
      send({ type: 'ping' })
      await new Promise(resolve => setTimeout(resolve, 50))
      heartbeat!()
      send({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello' } })
      send({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } })
      send({ type: 'message_stop' })
      upstream.close()
      const response = await pending
      expect(response.status).toBe(200)
      expect(response.body).toMatch(/^: keepalive\n\n/)
      expect(response.body).toContain('Hello')
    } finally {
      interval.mockRestore()
      now.mockRestore()
    }
  }))

  it('keeps streamed Chat Completions working on the clean route', () => withRelay(async (request) => {
    mocks.fetch.mockImplementation(async () => claudeResponse())
    const response = await request({ model: 'claude-sonnet-5', stream: true,
      messages: [{ role: 'user', content: 'Hi' }] }, '/v1/chat/completions')
    expect(response.status).toBe(200)
    expect(response.contentType).toContain('text/event-stream')
    expect(response.body).toContain('chat.completion.chunk')
    expect(response.body).toContain('[DONE]')
    expect(mocks.logs).toHaveLength(1)
  }))

  it('drops settings Sonnet 5.5 rejects before calling Anthropic', () => withRelay(async (request) => {
    mocks.fetch.mockImplementation(async () => claudeResponse())
    const response = await request({
      model: 'claude-sonnet-5-5', stream: true, temperature: 0.3, top_p: 0.8, tool_choice: 'required',
      tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: {} } } }],
      messages: [{ role: 'user', content: 'Hi' }],
    }, '/api/claude/v1/chat/completions')
    expect(response.status).toBe(200)
    const sent = JSON.parse(mocks.fetch.mock.calls[0]![1].body)
    expect(sent).not.toHaveProperty('temperature')
    expect(sent).not.toHaveProperty('top_p')
    expect(sent.tool_choice).toEqual({ type: 'auto' })
    expect(sent.tools[0]).toMatchObject({ name: 'lookup', strict: true })
  }))

  it.each([
    ['claude-sonnet-5-5', false],
    ['claude-sonnet-5', true],
  ])('handles the fine-grained streaming beta with computer toolsets on %s', (model, kept) => withRelay(async (request) => {
    mocks.key.allowedProviders = ['claude']
    mocks.fetch.mockImplementation(async () => claudeResponse())
    const response = await request({
      model, stream: true, max_tokens: 64,
      tools: [{ type: 'computer_toolset_20260801', name: 'computer' }],
      messages: [{ role: 'user', content: 'Hi' }],
    }, '/v1/messages', { 'anthropic-beta': 'fine-grained-tool-streaming-2025-05-14,future-capability-test' })
    expect(response.status).toBe(200)
    const beta = new Headers(mocks.fetch.mock.calls[0]![1].headers).get('anthropic-beta')!.split(',')
    expect(beta.includes('fine-grained-tool-streaming-2025-05-14')).toBe(kept)
    expect(beta).toContain('future-capability-test')
    expect(beta).toContain('oauth-2025-04-20')
  }))
})

describe('balance in-flight reservation', () => {
  function deferredUpstream() {
    let resolve!: (response: Response) => void
    const pending = new Promise<Response>(done => { resolve = done })
    return { pending, resolve }
  }

  it('rejects a concurrent request once in-flight reservations cover the balance', () => withRelay(async (request) => {
    config.BALANCE_INFLIGHT_RESERVATION_ENABLED = true
    // $10 / $100 per 1M: a 100-output-token request reserves well over 1,000 micros.
    mocks.resolvePrice.mockReturnValue({ input: 10, output: 100, cacheWrite: 0, cacheRead: 0 })
    const first = deferredUpstream()
    let started!: () => void
    const upstreamStarted = new Promise<void>(done => { started = done })
    mocks.fetch.mockImplementationOnce(async () => { started(); return first.pending })
    const body = { ...prompt, max_output_tokens: 100 }
    const firstRequest = request(body)
    await upstreamStarted
    const second = await request(body)
    expect(second.status).toBe(402)
    expect(JSON.parse(second.body).error).toContain('in-flight')
    first.resolve(openaiResponse())
    expect((await firstRequest).status).toBe(200)
    // The reservation is released after settlement.
    mocks.balance = 1_000_000
    mocks.fetch.mockImplementation(async () => openaiResponse())
    expect((await request(body)).status).toBe(200)
  }))

  it('admits concurrent requests while disabled or when the model is unpriced', () => withRelay(async (request) => {
    for (const enabled of [false, true]) {
      config.BALANCE_INFLIGHT_RESERVATION_ENABLED = enabled
      mocks.resolvePrice.mockReturnValue(enabled ? null : { input: 10, output: 100, cacheWrite: 0, cacheRead: 0 })
      const first = deferredUpstream()
      let started!: () => void
      const upstreamStarted = new Promise<void>(done => { started = done })
      mocks.fetch.mockImplementationOnce(async () => { started(); return first.pending })
      mocks.fetch.mockImplementationOnce(async () => openaiResponse())
      const firstRequest = request({ ...prompt, max_output_tokens: 100 })
      await upstreamStarted
      expect((await request({ ...prompt, max_output_tokens: 100 })).status).toBe(200)
      first.resolve(openaiResponse())
      expect((await firstRequest).status).toBe(200)
      mocks.balance = 1_000
    }
  }))
})

describe('Codex remote model catalog', () => {
  async function get(url: string) {
    const app = Fastify()
    registerRelayRoutes(app)
    try {
      return await app.inject({ method: 'GET', url, headers: { authorization: 'Bearer mb-test' } })
    } finally {
      await app.close()
    }
  }
  const manifest = { models: [{ slug: 'gpt-6-sol', display_name: 'GPT-6 Sol', priority: 1 }, { slug: 'gpt-5.4', priority: 2 }, { name: 'no-slug' }], etag: 'v1' }

  it.each(['/api/minimax/v1/models?format=codex', '/v1/models?client_version=0.177.3'])('exposes MiniMax vision only for permitted targets at %s', async url => {
    mocks.key.allowedProviders = ['minimax']
    mocks.key.modelMappings = { coding: 'MiniMax-M4' }
    mocks.key.groupAllowedModels = ['coding', 'MiniMax-M2.5', 'MiniMax-H3-Image']
    mocks.cachedAccountCatalogs.mockResolvedValue({ providerModels: {}, catalogModels: {}, miniMaxVision: new Set(['minimax-m4']) })
    const reply = await get(url)
    expect(reply.statusCode).toBe(200)
    expect(reply.json().models).toEqual([
      expect.objectContaining({ slug: 'MiniMax-M2.5', input_modalities: ['text'] }),
      expect.objectContaining({ slug: 'coding', input_modalities: ['text', 'image'] }),
    ])
    expect(mocks.fetch).not.toHaveBeenCalled()
  })

  it('downloads a scoped Codex manifest without pinning a client version and supports fixed-effort aliases', async () => {
    mocks.key.modelMappings = { coding: 'gpt-6.3-astra-max' }
    mocks.key.allowedModels = ['coding']
    mocks.fetch.mockResolvedValueOnce(Response.json({ models: [{ slug: 'gpt-6.3-astra', input_modalities: ['text', 'image'] }] }))
    const response = await get('/v1/models?format=codex')
    expect(mocks.fetch.mock.calls[0]![0]).toContain('client_version=0.177.3')
    expect(response.json().models).toEqual([expect.objectContaining({ slug: 'coding', input_modalities: ['text', 'image'],
      default_reasoning_level: 'max', supported_reasoning_levels: [{ effort: 'max', description: 'max' }] })])
    mocks.key.allowedProviders = ['deepseek']
    expect((await get('/v1/models?format=codex')).statusCode).toBe(403)
  })

  it.each([true, false])('limits shared Codex tiers on aliases with live=%s', async live => {
    mocks.key.modelMappings = { public: 'gpt-6.2-astra' }
    mocks.key.allowedModels = ['public']
    const model = { id: 'gpt-6.2-astra', service_tiers: [{ id: 'priority' }], input_modalities: ['text', 'image'] }
    mocks.cachedAccountCatalogs.mockResolvedValue({ providerModels: { openai: [model.id] }, catalogModels: { openai: { [model.id]: model } } })
    if (live) mocks.fetch.mockResolvedValueOnce(Response.json({ models: [{ slug: model.id, input_modalities: ['text/plain', 'image/png', 'audio/wav'],
      service_tiers: [{ id: 'priority' }, { id: 'ultrafast' }] }] }))
    else mocks.pickAccount.mockResolvedValueOnce(null)
    const response = await get('/v1/models?format=codex')
    expect(response.json().models).toEqual([expect.objectContaining({ slug: 'public', service_tiers: [{ id: 'priority' }],
      input_modalities: ['text', 'image'] })])
  })

  it('keeps Astra audio and reasoning in a scoped local fallback without advertising Ultrafast', async () => {
    mocks.key.modelMappings = { coding: 'gpt-6.3-astra' }
    mocks.key.groupAllowedModels = ['coding']
    mocks.pickAccount.mockResolvedValueOnce(null)
    const { models } = (await get('/v1/models?format=codex')).json()
    expect(models).toHaveLength(1)
    expect(models[0]).toMatchObject({ slug: 'coding', input_modalities: ['text', 'image', 'audio'],
      default_reasoning_level: 'low', context_window: 272000, max_context_window: 872000,
      service_tiers: [{ id: 'priority' }] })
    expect(models[0].supported_reasoning_levels).toContainEqual(expect.objectContaining({ effort: 'max' }))
  })

  it('serves a permitted public alias with the capabilities of its target and isolates policies on cached manifests', async () => {
    mocks.key.modelMappings = { 'my-codex': 'gpt-6-sol' }
    mocks.key.allowedModels = ['my-codex']
    mocks.key.groupAllowedModels = ['my-codex']
    mocks.fetch.mockImplementation(async () => Response.json(manifest))
    const first = (await get('/v1/models?client_version=0.158.0')).json()
    expect(first.models).toEqual([{ ...manifest.models[0], slug: 'my-codex', display_name: 'my-codex' }])
    mocks.key.groupAllowedModels = ['gpt-6-sol']
    const second = (await get('/v1/models?client_version=0.158.0')).json()
    expect(second.models).toEqual([])
    expect(second.etag).not.toBe(first.etag)
    expect(mocks.fetch).toHaveBeenCalledTimes(1)
  })

  it('filters stale GPT-5.5 entries after mapping without modifying the shared upstream manifest', async () => {
    const upstream = { models: [{ slug: 'gpt-5.5', priority: 1 }, { slug: 'public', priority: 2 },
      { slug: 'gpt-6.1-sol', priority: 3 }], etag: 'stale' }
    mocks.fetch.mockImplementation(async () => Response.json(upstream))
    const getCatalog = async () => (await get('/api/openai/v1/models?client_version=0.158.0')).json()
    expect((await getCatalog()).models).toEqual(upstream.models.slice(1))
    mocks.key.modelMappings = { 'gpt-5.5': 'gpt-6.1-sol', public: 'gpt-5.5' }
    expect((await getCatalog()).models).toEqual([{ ...upstream.models[2], slug: 'gpt-5.5', display_name: 'gpt-5.5' }, upstream.models[2]])
    mocks.key.modelMappings = null
    expect((await getCatalog()).models).toEqual(upstream.models.slice(1))
    expect(mocks.fetch).toHaveBeenCalledTimes(1)
  })

  it('serves the upstream manifest filtered to the key and caches it briefly', async () => {
    mocks.key.allowedModels = ['gpt-6*']
    mocks.accounts[0]!.metadata = { openai: { chatgptAccountId: 'acct-123' } }
    mocks.fetch.mockImplementation(async () => new Response(JSON.stringify(manifest), { headers: { 'content-type': 'application/json' } }))
    const response = await get('/v1/models?client_version=0.158.0')
    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({ models: [manifest.models[0]], etag: expect.stringMatching(/^[a-f0-9]{64}$/) })
    const [url, init] = mocks.fetch.mock.calls[0]!
    expect(url).toBe('https://chatgpt.com/backend-api/codex/models?client_version=0.158.0')
    expect(init.headers).toMatchObject({ authorization: 'Bearer test-upstream-token', 'ChatGPT-Account-ID': 'acct-123' })
    expect((await get('/api/openai/v1/models?client_version=0.158.0')).statusCode).toBe(200)
    expect(mocks.fetch).toHaveBeenCalledTimes(1)
  })

  it('keeps the OpenAI-style list without a client version and rejects keys without OpenAI', async () => {
    const list = await get('/v1/models')
    expect(list.json()).toMatchObject({ object: 'list' })
    expect(mocks.fetch).not.toHaveBeenCalled()
    mocks.key.allowedProviders = ['deepseek']
    expect((await get('/v1/models?client_version=0.158.0')).statusCode).toBe(403)
  })

  it.each([500, 200])('falls back to the permitted local catalog on upstream status %i', async status => {
    mocks.key.modelMappings = { 'my-codex': 'gpt-6.2-sol' }
    mocks.key.allowedModels = ['my-codex', 'gpt-5.5', 'gpt-image-2']
    mocks.key.groupAllowedModels = ['my-codex', 'gpt-5.5', 'gpt-image-2', 'gpt-6.2-astra']
    mocks.cachedAccountCatalogs.mockResolvedValue({ providerModels: { openai: [] }, catalogModels: {} })
    mocks.fetch.mockResolvedValueOnce(Response.json({ models: [] }, { status }))
    const response = await get('/v1/models?client_version=0.158.0')
    expect(response.statusCode).toBe(200)
    expect(response.headers['cache-control']).toBe('no-store')
    expect(response.json()).toEqual({ models: [expect.objectContaining({ slug: 'my-codex',
      display_name: 'my-codex', supported_in_api: true, supported_reasoning_levels: expect.any(Array) })], etag: expect.any(String) })

    mocks.key.modelMappings = null
    mocks.key.allowedModels = ['gpt-6-sol']
    mocks.key.groupAllowedModels = null
    mocks.fetch.mockResolvedValueOnce(Response.json(manifest))
    expect((await get('/v1/models?client_version=0.158.0')).json().models).toEqual([manifest.models[0]])
    expect(mocks.fetch).toHaveBeenCalledTimes(2)
  })

  it('serves a local catalog during cooldown when no OpenAI account can be picked', async () => {
    mocks.pickAccount.mockResolvedValueOnce(null)
    mocks.key.allowedModels = ['gpt-6.2-sol']
    const response = await get('/v1/models?client_version=0.158.0')
    expect(response.statusCode).toBe(200)
    expect(response.json().models.map((model: { slug: string }) => model.slug)).toEqual(['gpt-6.2-sol'])
    expect(mocks.fetch).not.toHaveBeenCalled()
  })

  it('reuses the last good upstream catalog for the account and reapplies the current policy', async () => {
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    try {
      mocks.fetch.mockResolvedValueOnce(Response.json(manifest))
      expect((await get('/v1/models?client_version=0.158.0')).json().models).toHaveLength(2)
      clock.mockReturnValue(now + 61_000)
      mocks.key.allowedModels = ['gpt-6-sol']
      mocks.fetch.mockResolvedValueOnce(Response.json({ models: [] }))
      expect((await get('/v1/models?client_version=0.158.0')).json().models).toEqual([manifest.models[0]])
      expect(mocks.fetch).toHaveBeenCalledTimes(2)
    } finally {
      clock.mockRestore()
    }
  })
})

describe('GPT-6.3 Astra relay', () => {
  it.each(['openai', 'sub2api'])('uses the pinned snapshot for scheduling, forwarding and logging on %s', provider => withRelay(async request => {
    const snapshot = 'gpt-6.3-astra-2026-12-11'
    mocks.key.allowedProviders = [provider]
    mocks.accounts[0]!.proxyUrl = 'https://gateway.example.com'
    mocks.key.modelMappings = { work: 'openai/' + snapshot + '-max' }
    mocks.key.allowedModels = ['work']
    const audio = { type: 'input_audio', audio_url: 'data:audio/mpeg;base64,QUJD' }
    const input = [{ role: 'user', content: [audio] }]
    const response = await request({ model: 'work', input, stream: true, temperature: 1, top_p: 0.1, logprobs: true,
      top_logprobs: 2, include: ['message.output_text.logprobs', 'reasoning.encrypted_content'], service_tier: 'priority' })
    expect(response.status).toBe(200)
    expect(mocks.pickAccount.mock.calls[0]![4]).toBe(snapshot)
    const sent = JSON.parse(mocks.fetch.mock.calls[0]![1].body)
    const expectedInput = provider === 'openai'
      ? [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'You are Codex, a helpful AI coding assistant.' }] }, ...input]
      : input
    expect(sent).toMatchObject({ model: snapshot, input: expectedInput, reasoning: { effort: 'max' }, service_tier: 'priority',
      include: ['reasoning.encrypted_content'], ...(provider === 'openai' ? { instructions: '' } : {}) })
    for (const field of ['temperature', 'top_p', 'logprobs', 'top_logprobs']) expect(sent).not.toHaveProperty(field)
    expect(mocks.logs[0]![5]).toBe(snapshot)
    expect(mocks.logs[0]![6]).not.toContain('QUJD')
    expect(mocks.logs[0]![33]).toBe('max')
  }))

  it.each([['mp3', 'audio/mpeg'], ['wav', 'audio/wav']])('converts Chat %s input in order and omits audio from logs', (format, mime) => withRelay(async request => {
    const response = await request({ model: 'gpt-6-3-astra-high', messages: [{ role: 'user', content: [
      { type: 'text', text: 'Transcribe' }, { type: 'input_audio', input_audio: { data: 'YWJj', format } },
    ] }] }, '/v1/chat/completions')
    expect(response.status).toBe(200)
    expect(JSON.parse(mocks.fetch.mock.calls[0]![1].body)).toMatchObject({ model: 'gpt-6.3-astra', reasoning: { effort: 'high' }, instructions: '',
      input: [
        { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'You are Codex, a helpful AI coding assistant.' }] },
        { role: 'user', content: [{ type: 'input_text', text: 'Transcribe' }, { type: 'input_audio', audio_url: `data:${mime};base64,YWJj` }] },
      ] })
    expect(mocks.logs[0]![6]).not.toContain('YWJj')
  }))

  it('preserves persistent reasoning without injecting an effort', () => withRelay(async request => {
    const reasoning = { summary: 'auto', experimental: { persistent: { deadline: '24h' } } }
    const response = await request({ model: 'gpt-6.3-astra', reasoning, input: 'continue' })
    expect(response.status).toBe(200)
    expect(JSON.parse(mocks.fetch.mock.calls[0]![1].body).reasoning).toEqual(reasoning)
  }))

  it('rejects a fixed-effort alias with persistent reasoning', () => withRelay(async request => {
    const reasoning = { experimental: { persistent: { deadline: '24h' } } }
    const conflict = await request({ model: 'gpt-6.3-astra-high', reasoning, input: 'continue' })
    expect(conflict.status).toBe(400)
    expect(JSON.parse(conflict.body).error.code).toBe('conflicting_reasoning_effort')
    expect(mocks.fetch).not.toHaveBeenCalled()
  }))

  it.each(['/v1/responses', '/v1/chat/completions', '/api/sub2api/v1/responses', '/api/sub2api/v1/chat/completions'])
  ('rejects invalid options after mapping before using an account at %s', url => withRelay(async request => {
    mocks.key.modelMappings = { work: 'gpt-6.3-astra' }
    for (const option of [{ reasoning: { effort: 'none' } }, { reasoning_effort: 'minimal' },
      { model: 'gpt-6.3-astra-none' }, { model: 'gpt-6.3-astra-high', reasoning_effort: 'low' },
      { service_tier: 'ultrafast' }, { service_tier: 'flex' }]) {
      const response = await request({ model: 'work', input: 'hi', messages: [{ role: 'user', content: 'hi' }], ...option }, url)
      expect(response.status).toBe(400)
      expect(JSON.parse(response.body).error.type).toBe('invalid_request_error')
    }
    expect(mocks.pickAccount).not.toHaveBeenCalled()
    expect(mocks.fetch).not.toHaveBeenCalled()
  }))
})

describe('GPT-5.5 subscription retirement', () => {
  it.each(['/v1/responses', '/responses', '/api/openai/v1/responses',
    '/v1/chat/completions', '/chat/completions', '/api/openai/v1/chat/completions', '/v1/responses/input_tokens'])
  ('rejects a mapped retired target before scheduling or reserving balance at %s', url => withRelay(async request => {
    mocks.key.allowedProviders = ['openai']
    mocks.key.modelMappings = { alias: ' GPT-5-5-high ' }
    const result = await request({ model: 'alias', input: 'Hi', messages: [{ role: 'user', content: 'Hi' }], stream: true }, url)
    expect(result.status).toBe(404)
    expect(JSON.parse(result.body)).toMatchObject({ error: { type: 'invalid_request_error', code: 'model_not_found' } })
    expect(mocks.pickAccount).not.toHaveBeenCalled()
    expect(mocks.ensureFreshToken).not.toHaveBeenCalled()
    expect(mocks.fetch).not.toHaveBeenCalled()
    expect(mocks.penalizeAccount).not.toHaveBeenCalled()
    expect(mocks.penalizeAccountModel).not.toHaveBeenCalled()
    expect(mocks.query.mock.calls.some(([sql]) => sql.startsWith('INSERT INTO relay_reservations'))).toBe(false)
    expect(mocks.logs).toHaveLength(0)
  }))

  it('rejects unmapped GPT-5.5 even for a sticky client', () => withRelay(async request => {
    const result = await request({ model: 'gpt-5.5', stream: true, input: 'Hi' }, '/v1/responses', { session_id: 'existing-session' })
    expect(result.status).toBe(404)
    expect(mocks.pickAccount).not.toHaveBeenCalled()
    expect(mocks.fetch).not.toHaveBeenCalled()
  }))

  it.each(['/v1/responses', '/v1/chat/completions'])('allows a GPT-5.5 alias explicitly mapped to a current model at %s', url => withRelay(async request => {
    mocks.key.modelMappings = { 'gpt-5.5': 'gpt-6.1-sol' }
    const result = await request({ model: 'gpt-5.5', input: 'Hi', messages: [{ role: 'user', content: 'Hi' }], stream: true }, url)
    expect(result.status).toBe(200)
    expect(JSON.parse(mocks.fetch.mock.calls[0]![1].body).model).toBe('gpt-6.1-sol')
  }))

  it.each(['/v1/responses', '/api/sub2api/v1/responses', '/v1/chat/completions', '/api/sub2api/v1/chat/completions', '/v1/responses/input_tokens'])
  ('keeps GPT-5.5 available for an aggregator key at %s', url => withRelay(async request => {
    mocks.key.allowedProviders = ['sub2api']
    mocks.accounts[0]!.proxyUrl = 'https://gateway.example.com'
    const result = await request({ model: 'gpt-5.5', input: 'Hi', messages: [{ role: 'user', content: 'Hi' }], stream: true }, url)
    expect(result.status).toBe(200)
    if (!url.endsWith('input_tokens')) {
      expect(mocks.pickAccount.mock.calls[0]![0]).toBe('sub2api')
      expect(JSON.parse(mocks.fetch.mock.calls[0]![1].body).model).toBe('gpt-5.5')
    }
  }))

  it('filters native model lookup and stale catalogs while retaining aggregator discovery', async () => {
    const app = Fastify()
    registerRelayRoutes(app)
    try {
      const get = (url: string) => app.inject({ method: 'GET', url, headers: { authorization: 'Bearer mb-test' } })
      mocks.key.allowedProviders = ['openai', 'sub2api']
      mocks.cachedAccountCatalogs.mockResolvedValue({ providerModels: { openai: ['gpt-5.5'] }, catalogModels: {} })
      expect((await get('/api/openai/v1/models/gpt-5.5')).statusCode).toBe(404)
      expect((await get('/api/sub2api/v1/models/gpt-5.5')).statusCode).toBe(200)
      expect((await get('/v1/models')).json().data.some((model: { id: string }) => model.id === 'gpt-5.5')).toBe(false)
      mocks.key.modelMappings = { 'gpt-5.5': 'gpt-6.1-sol' }
      expect((await get('/api/openai/v1/models/gpt-5.5')).statusCode).toBe(200)
    } finally { await app.close() }
  })
})

describe('Responses output field compatibility', () => {
  const routes = [
    ['/v1/responses', 'gpt-6.1-sol'], ['/api/grok/v1/responses', 'grok-4.7'],
    ['/api/sub2api/v1/responses', 'gpt-5.5'], ['/api/minimax/v1/responses', 'MiniMax-M3'],
    ['/api/kimi/v1/responses', 'kimi-k3'],
  ] as const

  it.each(routes)('repairs streamed Responses fields at %s', (url, model) => withRelay(async request => {
    mocks.accounts[0]!.proxyUrl = url.includes('sub2api') ? 'https://gateway.example.com' : null
    mocks.fetch.mockImplementation(async () => sse([
      { type: 'response.created', sequence_number: 10, response: { id: 'resp', model, created_at: 123 } },
      { type: 'response.output_text.delta', delta: 'Hello' },
      { type: 'response.completed', response: { id: 'resp', model, created_at: null, status: 'completed',
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'Hello' }] }], usage: { input_tokens: 50, output_tokens: 12 } } },
    ]))
    const result = await request({ model, stream: true, input: 'Hi' }, url)
    expect(result.status).toBe(200)
    const output = events(result.body)
    expect(output.map(event => event.sequence_number)).toEqual([10, 11, 12])
    expect(output.filter(event => event.response).map(event => event.response.created_at)).toEqual([123, 123])
    expect(mocks.fetch).toHaveBeenCalledTimes(1)
    expect(mocks.logs[0]?.slice(9, 11)).toEqual([50, 12])
    expect(mocks.logs[0]?.[22]).toBe('success')
  }))

  it('keeps complete upstream SSE byte-for-byte', () => withRelay(async request => {
    const block = ': ping\nevent: response.completed\nid: e1\ndata: { "type": "response.completed", "sequence_number": 17, "response": { "created_at": 123, "status": "completed", "output": [{"type":"message","content":[{"type":"output_text","text":"ok"}]}] } }\n\n'
    mocks.fetch.mockImplementation(async () => new Response(block, { headers: { 'content-type': 'text/event-stream' } }))
    expect((await request({ model: 'gpt-6.1-sol', input: 'Hi', stream: true })).body).toBe(block)
  }))

  it('repairs fragmented SSE and the final event without a blank separator', () => withRelay(async request => {
    const text = 'event: response.created\ndata: {"type":"response.created","response":{}}\n\n'
      + 'event: response.completed\ndata: {"type":"response.completed","response":{"created_at":null,"output":[{"type":"message","content":[{"type":"output_text","text":"ok"}]}]}}'
    mocks.fetch.mockImplementation(async () => new Response(new ReadableStream({ start(controller) {
      const bytes = new TextEncoder().encode(text)
      for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7))
      controller.close()
    } }), { headers: { 'content-type': 'text/event-stream' } }))
    const result = await request({ model: 'gpt-6.1-sol', input: 'Hi', stream: true })
    const output = events(result.body)
    expect(output).toHaveLength(2)
    expect(output.map(event => event.sequence_number)).toEqual([0, 1])
    expect(output[0]!.response.created_at).toEqual(expect.any(Number))
    expect(output[1]!.response.created_at).toBe(output[0]!.response.created_at)
    expect(result.body).not.toContain('upstream_stream_closed')
  }))

  it.each([false, true])('repairs native JSON and JSON-to-SSE output, stream=%s', stream => withRelay(async request => {
    mocks.fetch.mockImplementation(async () => Response.json({ object: 'response', id: 'resp', model: 'MiniMax-M3', status: 'completed',
      created_at: null, output: [], usage: { input_tokens: 50, output_tokens: 12 } }))
    const result = await request({ model: 'MiniMax-M3', input: 'Hi', stream })
    expect(result.status).toBe(200)
    const payload = stream ? events(result.body)[0]!.response : JSON.parse(result.body)
    expect(payload.created_at).toEqual(expect.any(Number))
    if (stream) expect(events(result.body)[0]!.sequence_number).toBe(0)
    expect(mocks.logs[0]?.slice(9, 11)).toEqual([50, 12])
  }))

  it('keeps a complete native JSON body byte-for-byte', () => withRelay(async request => {
    const text = '{ "object": "response", "created_at": 0, "output": [], "status": "completed" }'
    mocks.fetch.mockImplementation(async () => new Response(text, { headers: { 'content-type': 'application/json' } }))
    expect((await request({ model: 'MiniMax-M3', input: 'Hi', stream: false })).body).toBe(text)
  }))

  it('aligns synthesized failure timestamps and sequence numbers with an interrupted stream', () => withRelay(async request => {
    mocks.fetch.mockImplementation(async () => sse([
      { type: 'response.created', sequence_number: 10, response: { id: 'resp', created_at: 123 } },
      { type: 'response.output_text.delta', sequence_number: 11, delta: 'Partial' },
    ]))
    const output = events((await request({ model: 'gpt-6.1-sol', input: 'Hi', stream: true })).body)
    expect(output.map(event => event.sequence_number)).toEqual([10, 11, 12])
    expect(output.filter(event => event.response).every(event => event.response.created_at === 123)).toBe(true)
    expect(output.at(-1)!.type).toBe('response.failed')
    expect(output.at(-1)!.response).toMatchObject({ id: 'resp', model: 'gpt-6.1-sol' })
    expect(output.filter(event => event.type === 'response.created')).toHaveLength(1)
    expect(mocks.logs[0]?.[22]).toBe('error')
  }))
})

describe('Codex request headers', () => {
  it('forwards the caller multi-agent beta to the Codex backend', () => withRelay(async (request) => {
    const response = await request(prompt, '/v1/responses', { 'openai-beta': 'responses_multi_agent=v1' })
    expect(response.status).toBe(200)
    expect(new Headers(mocks.fetch.mock.calls[0]![1].headers).get('openai-beta')).toBe('responses_multi_agent=v1')
  }))

  it('keeps the default beta for callers that send none', () => withRelay(async (request) => {
    expect((await request(prompt)).status).toBe(200)
    expect(new Headers(mocks.fetch.mock.calls[0]![1].headers).get('openai-beta')).toBe('responses=experimental')
  }))

  it('rejects an unsupported GPT-6.1 Sol effort without penalizing the account', () => withRelay(async (request) => {
    const response = await request({ model: 'gpt-6.1-sol', stream: true, input: 'Hi', reasoning: { effort: 'none' } })
    expect(response.status).toBe(400)
    expect(JSON.parse(response.body).error.code).toBe('unsupported_reasoning_effort')
    expect(mocks.fetch).not.toHaveBeenCalled()
    expect(mocks.penalizeAccount).not.toHaveBeenCalled()
  }))
})

describe('upstream request compatibility', () => {
  it.each([
    ['gpt-image-2.6-flare', false], ['gpt-image-2.6-flare', true],
    ['gpt-image-2.6-sunburst', false], ['gpt-image-2.6-sunburst', true],
  ] as const)('routes %s through native images for stream=%s', (model, stream) => withRelay(async request => {
    mocks.fetch.mockResolvedValueOnce(stream
      ? sse([{ type: 'image_generation.completed', b64_json: 'AAAA', usage: { output_tokens: 20 } }])
      : new Response(JSON.stringify({ data: [{ b64_json: 'AAAA' }], usage: { output_tokens: 20 } }), { headers: { 'content-type': 'application/json' } }))
    const response = await request({ model, prompt: 'Draw', complexity: 'low', stream }, '/api/openai/v1/images/generations')
    expect(response.status).toBe(200)
    expect(mocks.fetch.mock.calls[0]?.[0]).toBe('https://chatgpt.com/backend-api/codex/images/generations')
    expect(JSON.parse(mocks.fetch.mock.calls[0]?.[1].body)).toMatchObject({ model, complexity: 'low' })
    expect(mocks.logs).toHaveLength(1)
    expect(mocks.logs[0]?.[15]).toBe(20)
  }))

  it.each([
    ['gpt-image-2.6-flare', false], ['gpt-image-2.6-sunburst', true],
  ] as const)('forwards references and a mask to %s on generations (stream=%s)', (model, stream) => withRelay(async request => {
    mocks.key.modelMappings = { drawing: model }
    mocks.key.allowedModels = ['drawing']
    const usage = { input_tokens: 10, input_tokens_details: { image_tokens: 8 }, output_tokens: 20 }
    mocks.fetch.mockResolvedValueOnce(stream ? sse([{ type: 'image_generation.completed', b64_json: 'AAAA', usage }])
      : Response.json({ data: [{ b64_json: 'AAAA' }], usage }))
    const images = [{ image_url: 'https://example.test/reference.png' }, { image_url: 'data:image/png;base64,AAAA' }]
    const mask = { image_url: 'data:image/png;base64,BBBB' }

    const response = await request({ model: 'drawing', prompt: 'Draw', stream,
      images: [{ url: images[0]!.image_url }, images[1]], mask: { url: mask.image_url } }, '/v1/images/generations')
    expect(response.status, response.body).toBe(200)
    expect(mocks.fetch.mock.calls[0]?.[0]).toBe('https://chatgpt.com/backend-api/codex/images/generations')
    expect(JSON.parse(mocks.fetch.mock.calls[0]![1].body)).toMatchObject({ model, images, mask })
    expect(mocks.logs).toHaveLength(1)
    expect(mocks.logs[0]?.slice(14, 17)).toEqual([8, 20, 1])
  }))

  it('preserves SVG MIME and author billing metadata after a public model mapping', () => withRelay(async request => {
    mocks.key.modelMappings = { drawing: 'gpt-image-2.6-sunburst' }
    mocks.key.allowedModels = ['drawing']
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ data: [{ b64_json: 'PHN2Zy8+' }], usage: { output_tokens: 100 },
      svg_usage: { model: 'gpt-6-luna', input_tokens: 100, output_tokens: 50, reasoning_tokens: 20 } }), { headers: { 'content-type': 'application/json' } }))
    const response = await request({ model: 'drawing', prompt: 'Draw', output_format: 'svg', response_format: 'url' }, '/v1/images/generations')
    expect(response.status).toBe(200)
    expect(JSON.parse(response.body)).toMatchObject({ output_format: 'svg', data: [{ url: 'data:image/svg+xml;base64,PHN2Zy8+' }] })
    expect(JSON.parse(String(mocks.logs[0]?.[34]))).toMatchObject({ svg: { model: 'gpt-6-luna', inputTokens: 100, outputTokens: 50, reasoningTokens: 20 } })
    expect(mocks.logs[0]?.[36]).toBe('upstream')
  }))

  it('does not retry an SVG failure that has already consumed author tokens', () => withRelay(async request => {
    mocks.accounts.push({ id: 'account-2', concurrencyLimit: null, metadata: null })
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 'rate_limit_exceeded', message: 'Stopped' },
      svg_usage: { model: 'gpt-6-luna', input_tokens: 100, output_tokens: 50 } }), { status: 429, headers: { 'content-type': 'application/json' } }))
    const response = await request({ model: 'gpt-image-2.6-flare', prompt: 'Draw', output_format: 'svg' }, '/v1/images/generations')
    expect(response.status).toBe(429)
    expect(mocks.fetch).toHaveBeenCalledTimes(1)
    expect(JSON.parse(String(mocks.logs[0]?.[34]))).toMatchObject({ svg: { inputTokens: 100, outputTokens: 50 } })
  }))

  it('rejects incompatible Image 2.6 parameters after mapping before selecting an account', () => withRelay(async request => {
    mocks.key.modelMappings = { drawing: 'gpt-image-2.6-flare' }
    const response = await request({ model: 'drawing', prompt: 'Draw', output_format: 'gif', stream: true }, '/v1/images/generations')
    expect(response.status).toBe(400)
    expect(mocks.fetch).not.toHaveBeenCalled()
    expect(mocks.pickAccount).not.toHaveBeenCalled()
    expect(mocks.logs).toHaveLength(0)
  }))

  it.each([false, true])('routes Image 2.5 directly and records cache/image buckets for stream=%s', stream => withRelay(async request => {
    const model = 'gpt-image-2.5-sunburst'
    const usage = { input_tokens: 1000, output_tokens: 500, input_tokens_details: { image_tokens: 600, cached_tokens: 300, cached_tokens_details: { image_tokens: 200, text_tokens: 100 } } }
    mocks.accounts[0]!.metadata = { openai: { chatgptAccountId: 'account-image' } }
    mocks.fetch.mockResolvedValueOnce(stream ? sse([{ type: 'image_generation.partial_image', b64_json: 'AAAA', partial_image_index: 0 },
      { type: 'image_generation.completed', b64_json: 'BBBB', usage }]) : new Response(JSON.stringify({ created: 1, data: [{ b64_json: 'BBBB' }], usage }), { headers: { 'content-type': 'application/json' } }))
    const response = await request({ model, prompt: 'Draw a tree', stream, quality: 'max', background: 'transparent', output_format: 'png' }, '/v1/images/generations')
    expect(response.status).toBe(200)
    expect(mocks.fetch.mock.calls[0]?.[0]).toBe('https://chatgpt.com/backend-api/codex/images/generations')
    const sent = JSON.parse(mocks.fetch.mock.calls[0]?.[1].body)
    expect(sent).toMatchObject({ model, prompt: 'Draw a tree', quality: 'max', background: 'transparent' })
    expect(sent).not.toHaveProperty('tools')
    expect(response.body).toContain('BBBB')
    if (stream) expect(response.body).toContain('image_generation.completed')
    const log = mocks.logs[0]!
    expect(log.slice(9, 17)).toEqual([300, 0, 0, 0, 100, 400, 500, 1])
    expect(log[35]).toBe(200)
    expect(log[22]).toBe('success')
    expect(mocks.logs).toHaveLength(1)
  }))

  it('keeps native editing, alias mapping, and group admission consistent', () => withRelay(async request => {
    mocks.balance = 100_000
    mocks.key.modelMappings = { 'image-public': 'gpt-image-2.5-flare' }
    mocks.key.groupAllowedModels = ['image-public']
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ data: [{ b64_json: 'AAAA' }] }), { headers: { 'content-type': 'application/json' } }))
    const response = await request({ model: 'image-public', prompt: 'Edit', images: [{ image_url: 'data:image/png;base64,AAAA' }], quality: 'xhigh' }, '/v1/images/edits')
    expect(response.status).toBe(200)
    expect(mocks.fetch.mock.calls[0]?.[0]).toBe('https://chatgpt.com/backend-api/codex/images/edits')
    expect(JSON.parse(mocks.fetch.mock.calls[0]?.[1].body)).toMatchObject({ model: 'gpt-image-2.5-flare', images: [{ image_url: 'data:image/png;base64,AAAA' }] })
    expect((await request({ model: 'gpt-image-2.5-flare', prompt: 'Blocked' }, '/v1/images/generations')).status).toBe(404)
    expect(mocks.fetch).toHaveBeenCalledTimes(1)
  }))

  it('retries an empty native result but does not replay billed failures', () => withRelay(async request => {
    mocks.balance = 100_000
    mocks.accounts.push({ id: 'account-2', concurrencyLimit: null, metadata: null })
    mocks.fetch.mockResolvedValueOnce(new Response('{"data":[]}', { headers: { 'content-type': 'application/json' } }))
      .mockResolvedValueOnce(new Response('{"data":[{"b64_json":"AAAA"}]}', { headers: { 'content-type': 'application/json' } }))
    expect((await request({ model: 'gpt-image-2.5-flare', prompt: 'Draw' }, '/v1/images/generations')).status).toBe(200)
    expect(mocks.fetch).toHaveBeenCalledTimes(2)
    mocks.fetch.mockClear()
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 'rate_limit_exceeded', message: 'Stopped' }, usage: { input_tokens: 10, output_tokens: 20 } }), { status: 429, headers: { 'content-type': 'application/json' } }))
    expect((await request({ model: 'gpt-image-2.5-flare', prompt: 'Draw' }, '/v1/images/generations')).status).toBe(429)
    expect(mocks.fetch).toHaveBeenCalledTimes(1)
    expect(mocks.logs.at(-1)?.[15]).toBe(20)
  }))

  it('reports a native stream without a final image as failure and retains usage', () => withRelay(async request => {
    mocks.fetch.mockResolvedValueOnce(sse([{ type: 'image_generation.partial_image', b64_json: 'AAAA', usage: { input_tokens: 10, output_tokens: 20 } }]))
    const response = await request({ model: 'gpt-image-2.5-flare', prompt: 'Draw', stream: true }, '/v1/images/generations')
    expect(response.body).toContain('image_generation_no_output')
    expect(mocks.logs[0]?.[22]).toBe('error')
    expect(mocks.logs[0]?.[15]).toBe(20)
    expect(mocks.fetch).toHaveBeenCalledTimes(1)
  }))

  it('serves dynamic model details using the same key/group filters as the model list', async () => {
    mocks.key.allowedProviders = ['openai']
    mocks.key.accountGroupId = 'group-a'
    mocks.key.groupAllowedModels = ['gpt-visible']
    mocks.cachedAccountCatalogs.mockResolvedValue({ providerModels: { openai: ['gpt-visible', 'gpt-hidden'] },
      catalogModels: { openai: { 'gpt-visible': { id: 'gpt-visible', context_window: 123456, input_modalities: ['text', 'image'] } } } })
    const app = Fastify()
    registerRelayRoutes(app)
    try {
      const headers = { authorization: 'Bearer mb-test' }
      const listing = await app.inject({ url: '/v1/models', headers })
      expect(listing.json().data).toEqual([expect.objectContaining({ id: 'gpt-visible', context_window: 123456 })])
      const detail = await app.inject({ url: '/v1/models/gpt-visible', headers })
      expect(detail.json()).toMatchObject({ id: 'gpt-visible', input_modalities: ['text', 'image'] })
      expect((await app.inject({ url: '/api/openai/v1/models/gpt-hidden', headers })).statusCode).toBe(404)
      expect(mocks.cachedAccountCatalogs).toHaveBeenCalledWith('group-a', ['openai'])
      expect(mocks.fetch).not.toHaveBeenCalled()
    } finally { await app.close() }
  })

  it.each([
    { stream: false, payload: { error: { code: 503, status: 'UNAVAILABLE', message: 'Unavailable at https://private.example' } }, code: 'gemini_upstream_UNAVAILABLE' },
    { stream: true, payload: { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Limit reached' } }, code: 'gemini_upstream_RESOURCE_EXHAUSTED' },
    { stream: false, payload: { promptFeedback: { blockReason: 'SAFETY' } }, code: 'gemini_policy_SAFETY' },
    { stream: true, payload: { candidates: [{ finishReason: 'SAFETY' }] }, code: 'gemini_policy_SAFETY' },
    { stream: false, payload: {}, code: 'gemini_empty_response' },
    { stream: true, payload: { candidates: [{ finishReason: 'MALFORMED_FUNCTION_CALL' }] }, code: null },
  ])('records native Gemini $code with stream=$stream while preserving its response', ({ stream, payload, code }) => withRelay(async request => {
    mocks.accounts[0]!.metadata = { project: 'test-project' }
    const body = { ...payload, usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 } }
    mocks.fetch.mockResolvedValueOnce(stream ? sse([{ response: body }])
      : new Response(JSON.stringify({ response: body }), { headers: { 'content-type': 'application/json' } }))
    const response = await request({ contents: [] }, `/api/gemini/v1beta/models/gemini-3.8-flash:${stream ? 'streamGenerateContent' : 'generateContent'}`)
    expect(response.status).toBe(200)
    expect(response.body).toContain(JSON.stringify(body))
    expect(mocks.logs[0]?.[22]).toBe(code ? 'error' : 'success')
    expect(mocks.logs[0]?.[23]).toBe(code)
    expect(mocks.logs[0]?.slice(9, 11)).toEqual([10, 5])
    expect(mocks.logs[0]?.[24] ?? '').not.toContain('private.example')
    expect(mocks.penalizeAccount).not.toHaveBeenCalled()
    expect(mocks.fetch).toHaveBeenCalledTimes(1)
  }))

  it.each([false, true])('forwards Claude message output_config with its required beta for stream=%s', stream => withRelay(async request => {
    mocks.fetch.mockImplementation(async () => stream ? claudeResponse() : new Response(JSON.stringify({
      id: 'msg_test', type: 'message', role: 'assistant', model: 'claude-sonnet-5',
      content: [{ type: 'text', text: 'Hello' }], stop_reason: 'end_turn',
      usage: { input_tokens: 100, output_tokens: 100 },
    }), { headers: { 'content-type': 'application/json' } }))
    const messages = [
      { role: 'user', content: 'Hello' },
      { role: 'assistant', content: 'Hi', output_config: { effort: 'low' } },
      { role: 'system', content: [], output_config: { effort: 'high' } },
      { role: 'user', content: 'Continue', output_config: { effort: 'high' } },
    ]
    const response = await request({ model: 'claude-sonnet-5', stream, messages,
      output_config: { effort: 'medium' } }, '/api/claude/v1/messages')
    expect(response.status).toBe(200)
    const [url, init] = mocks.fetch.mock.calls[0]!
    expect(url).toBe('https://api.anthropic.com/v1/messages')
    expect(new Headers(init.headers).get('anthropic-beta')?.split(','))
      .toContain('mid-conversation-output-config-2026-07-01')
    expect(JSON.parse(init.body)).toMatchObject({ messages, output_config: { effort: 'medium' }, stream })
  }))

  it.each([
    { provider: 'qwen', model: 'qwen3.8-max', upstream: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions' },
    { provider: 'zhipu', model: 'glm-5.3', upstream: 'https://open.bigmodel.cn/api/paas/v4/chat/completions' },
    { provider: 'xiaomi', model: 'mimo-v2.6-pro', upstream: 'https://api.xiaomimimo.com/v1/chat/completions' },
    { provider: 'kimi', model: 'kimi-k2.7-code', upstream: 'https://api.moonshot.cn/v1/chat/completions' },
  ])('delivers agent task bodies through the $provider Responses route', ({ provider, model, upstream }) => withRelay(async request => {
    mocks.fetch.mockImplementation(async () => sse([
      { id: 'chat-task', model, choices: [{ index: 0, delta: { role: 'assistant', content: 'Task received' }, finish_reason: null }] },
      { id: 'chat-task', model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5 } },
    ]))
    const response = await request({ model, stream: true, input: [
      { type: 'agent_message', author: '/root', recipient: '/root/check', content: [
        { type: 'input_text', text: 'Message Type: NEW_TASK\nPayload:\n' },
        { type: 'encrypted_content', encrypted_content: 'Check the relay compatibility.' },
      ] },
    ] }, `/api/${provider}/v1/responses`)
    expect(response.status).toBe(200)
    expect(mocks.fetch.mock.calls[0]?.[0]).toBe(upstream)
    expect(JSON.parse(mocks.fetch.mock.calls[0]?.[1].body)).toMatchObject({ model, stream: true,
      messages: [{ role: 'user', content: 'Message Type: NEW_TASK\nPayload:\nCheck the relay compatibility.' }] })
    expect(response.body).toContain('Task received')
    expect(response.body).toContain('response.completed')
    expect(mocks.logs).toHaveLength(1)
    expect(mocks.logs[0]?.slice(9, 11)).toEqual([10, 5])
  }))
})

describe('mapped provider dispatch', () => {
  it.each([
    '/v1/responses', '/api/deepseek/v1/responses',
    '/v1/chat/completions', '/api/deepseek/v1/chat/completions',
    '/v1/messages', '/api/deepseek/v1/messages',
  ])('normalizes DeepSeek long-context selectors before forwarding and billing at %s', (url) => withRelay(async request => {
    mocks.key.allowedProviders = ['deepseek']
    if (url.endsWith('/messages')) {
      mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({
        id: 'msg_deepseek', type: 'message', role: 'assistant', model: 'deepseek-flash',
        content: [{ type: 'text', text: 'Hello' }], stop_reason: 'end_turn',
        usage: { input_tokens: 100, output_tokens: 20 },
      }), { headers: { 'content-type': 'application/json' } }))
    }
    const response = await request({
      model: 'DeepSeek-FLASH[1M][1m]', stream: false, max_tokens: 100,
      ...(url.endsWith('/responses') ? { input: 'Hello' } : { messages: [{ role: 'user', content: 'Hello' }] }),
    }, url)
    expect(response.status).toBe(200)
    expect(JSON.parse(mocks.fetch.mock.calls[0]?.[1].body).model).toBe('deepseek-flash')
    expect(mocks.logs[0]?.slice(4, 6)).toEqual(['deepseek', 'deepseek-flash'])
  }))

  it.each([
    '/v1/messages', '/api/xiaomi/v1/messages',
    '/v1/chat/completions', '/api/xiaomi/v1/chat/completions', '/chat/completions',
    '/v1/responses', '/api/xiaomi/v1/responses', '/responses',
  ])('rejects removed MiMo V2.5 models before scheduling or billing at %s', url => withRelay(async request => {
    mocks.key.allowedProviders = ['xiaomi']
    mocks.key.modelMappings = { 'mimo-old': ' MiMo-V2.5-Pro ' }
    config.BALANCE_INFLIGHT_RESERVATION_ENABLED = true
    for (const model of ['mimo-v2.5', 'mimo-v2.5-pro', 'mimo-old']) {
      const response = await request({
        model, stream: false, max_tokens: 100,
        ...(url.endsWith('/responses') ? { input: 'Hello' } : { messages: [{ role: 'user', content: 'Hello' }] }),
      }, url)
      expect(response.status).toBe(400)
      expect(JSON.parse(response.body)).toMatchObject({ error: { type: 'invalid_request_error', code: 'invalid_xiaomi_model' } })
    }
    expect(mocks.pickAccount).not.toHaveBeenCalled()
    expect(mocks.ensureFreshToken).not.toHaveBeenCalled()
    expect(mocks.fetch).not.toHaveBeenCalled()
    expect(mocks.query.mock.calls.some(([sql]) => sql.startsWith('INSERT INTO relay_reservations'))).toBe(false)
    expect(mocks.logs).toHaveLength(0)
    expect(mocks.transactions).toHaveLength(0)
  }))

  it.each(['/v1/messages', '/v1/chat/completions', '/v1/responses'])(
    'rejects normalized unknown DeepSeek models without forwarding at %s', url => withRelay(async request => {
      mocks.key.allowedProviders = ['deepseek']
      const response = await request({ model: 'DEEPSEEK-TYPO[1m]', input: 'Hello', messages: [], max_tokens: 100 }, url)
      expect(response.status).toBe(400)
      expect(JSON.parse(response.body)).toMatchObject({ error: { type: 'invalid_request_error', code: 'invalid_deepseek_model' } })
      expect(mocks.fetch).not.toHaveBeenCalled()
      expect(mocks.pickAccount).not.toHaveBeenCalled()
    })
  )

  it.each(['/v1/responses', '/api/deepseek/v1/responses', '/v1/chat/completions', '/api/deepseek/v1/chat/completions'])(
    'routes V4.1 Flash images and tools through %s', (url) => withRelay(async (request) => {
      const chat = url.endsWith('/chat/completions')
      const imageUrl = 'https://example.com/chart.png'
      const payload = chat ? {
        messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: imageUrl } }] }],
        tools: [{ type: 'function', function: { name: 'inspect_chart', parameters: { type: 'object' } } }],
      } : {
        input: [{ role: 'user', content: [{ type: 'input_image', image_url: imageUrl }] }],
        tools: [{ type: 'function', name: 'inspect_chart', parameters: { type: 'object' } }],
      }
      mocks.key.allowedProviders = ['deepseek']
      const response = await request({ ...payload, model: 'deepseek-flash', stream: false }, url)
      expect(response.status).toBe(200)
      const [upstreamUrl, init] = mocks.fetch.mock.calls[0]!
      expect(upstreamUrl).toBe('https://api.deepseek.com/v1/responses')
      const upstreamBody = JSON.parse(init.body)
      expect(upstreamBody.model).toBe('deepseek-flash')
      expect(JSON.stringify(upstreamBody.input)).toContain(imageUrl)
      expect(upstreamBody.tools[0].name).toBe('inspect_chart')
      expect(mocks.logs[0]?.slice(4, 6)).toEqual(['deepseek', 'deepseek-flash'])
    }),
  )

  it.each(['/v1/messages', '/api/deepseek/v1/messages'])(
    'routes V4.1 Flash images through the Anthropic endpoint at %s', (url) => withRelay(async (request) => {
      mocks.key.allowedProviders = ['deepseek']
      mocks.fetch.mockImplementation(async () => new Response(JSON.stringify({
        id: 'msg_deepseek', type: 'message', role: 'assistant', model: 'deepseek-flash',
        content: [{ type: 'text', text: 'A chart' }], stop_reason: 'end_turn',
        usage: { input_tokens: 100, output_tokens: 20 },
      }), { headers: { 'content-type': 'application/json' } }))
      const messages = [{ role: 'user', content: [{ type: 'image', source: { type: 'url', url: 'https://example.com/chart.png' } }] }]
      const response = await request({ model: 'deepseek-flash', messages, max_tokens: 100, stream: false }, url)
      expect(response.status).toBe(200)
      const [upstreamUrl, init] = mocks.fetch.mock.calls[0]!
      expect(upstreamUrl).toBe('https://api.deepseek.com/anthropic/v1/messages')
      expect(JSON.parse(init.body)).toMatchObject({ model: 'deepseek-flash', messages })
      expect(mocks.logs[0]?.slice(4, 6)).toEqual(['deepseek', 'deepseek-flash'])
    }),
  )

  it.each(['/v1/responses', '/responses'])('routes a cross-provider alias to OpenAI at %s', (url) => withRelay(async (request) => {
    mocks.key.modelMappings = { 'deepseek-v4-pro': 'gpt-5.4' }
    mocks.key.allowedProviders = ['openai']
    const response = await request({ ...prompt, model: 'deepseek-v4-pro' }, url)
    expect(response.status).toBe(200)
    expect(JSON.parse(mocks.fetch.mock.calls[0]![1].body).model).toBe('gpt-5.4')
    expect(mocks.logs[0]?.slice(4, 6)).toEqual(['openai', 'gpt-5.4'])
  }))

  it('does not allow the alias source provider to bypass the target provider restriction', () => withRelay(async (request) => {
    mocks.key.modelMappings = { 'deepseek-v4-pro': 'gpt-5.4' }
    mocks.key.allowedProviders = ['deepseek']
    expect((await request({ ...prompt, model: 'deepseek-v4-pro' })).status).toBe(403)
    expect(mocks.fetch).not.toHaveBeenCalled()
  }))

  it('preserves Sub2API-only routing even when a mapping targets a native model', () => withRelay(async (request) => {
    mocks.key.modelMappings = { 'deepseek-v4-pro': 'gpt-5.4' }
    mocks.key.allowedProviders = ['sub2api']
    // No gateway URL is configured in the fixture; choosing the native OpenAI
    // provider would incorrectly succeed instead of reporting this failure.
    const response = await request({ ...prompt, model: 'deepseek-v4-pro' })
    expect(response.status).toBe(503)
    expect(mocks.logs[0]?.[4]).toBe('sub2api')
    expect(mocks.fetch).not.toHaveBeenCalled()
  }))
})

describe('upstream compatibility regressions', () => {
  it.each([
    ['/v1/responses', true], ['/v1/chat/completions', true], ['/v1/chat/completions', false],
  ] as const)('settles a terminal without waiting for upstream EOF at %s (stream=%s)', (url, stream) => withRelay(async request => {
    const cancel = vi.fn()
    const terminal = { type: 'response.completed', response: { id: 'resp_done', model: 'gpt-5.4',
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'Done' }] }],
      usage: { input_tokens: 100, output_tokens: 20 } } }
    const bytes = new TextEncoder().encode(`data: ${JSON.stringify(terminal)}\r\n\r\ndata: {"type":"error","error":{"message":"late"}}\r\n\r\n`)
    mocks.fetch.mockResolvedValueOnce(new Response(new ReadableStream({
      start(controller) {
        for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7))
        // Intentionally never close: EOF used to keep the request and billing open.
      }, cancel,
    }), { headers: { 'content-type': 'text/event-stream' } }))
    const response = await request({ model: 'gpt-5.4', stream, messages: [{ role: 'user', content: 'Hi' }], input: 'Hi' }, url)
    expect(response.status).toBe(200)
    expect(response.body).not.toContain('late')
    expect(cancel).toHaveBeenCalledOnce()
    expect(mocks.logs).toHaveLength(1)
    expect(mocks.logs[0]?.slice(9, 11)).toEqual([100, 20])
    expect(mocks.logs[0]?.[22]).toBe('success')
    expect(mocks.quota).toBe(mocks.cost)
  }))

  it.each(['/v1/responses', '/v1/chat/completions'])('sends a protocol error once after output at %s', url => withRelay(async request => {
    const error = { type: 'error', error: { code: 'server_error', message: 'failed once', status: 503 } }
    mocks.fetch.mockResolvedValueOnce(sse([{ type: 'response.output_text.delta', delta: 'partial' }, error, error,
      { type: 'response.completed', response: { usage: { output_tokens: 999 } } }]))
    const response = await request({ ...prompt, stream: true }, url)
    expect(response.body.match(/failed once/g)).toHaveLength(1)
    const outputTokens = events(response.body).map(event => event.response?.usage?.output_tokens ?? event.usage?.completion_tokens)
    expect(outputTokens).not.toContain(999)
    expect(mocks.logs).toHaveLength(1)
    expect(mocks.logs[0]?.[22]).toBe('error')
  }))

  const emptyCompleted = () => sse([
    { type: 'response.created', response: { id: 'resp_empty', status: 'in_progress', output: [] } },
    { type: 'response.in_progress', response: { id: 'resp_empty', status: 'in_progress', output: [] } },
    { type: 'response.completed', response: { id: 'resp_empty', status: 'completed', output: [] } },
  ])

  it.each([
    ['/v1/responses', true], ['/v1/responses', false],
    ['/v1/chat/completions', true], ['/v1/chat/completions', false],
    ['/api/grok/v1/responses', true],
  ] as const)('retries a silent empty response.completed at %s (stream=%s)', (url, stream) => withRelay(async request => {
    const answered = sse([
      { type: 'response.output_text.delta', delta: 'Paid answer' },
      { type: 'response.completed', response: { id: 'resp_test', model: 'gpt-5.4', status: 'completed',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Paid answer' }] }],
        usage: { input_tokens: 100, output_tokens: 100 } } },
    ])
    mocks.fetch.mockResolvedValueOnce(emptyCompleted()).mockResolvedValueOnce(answered)
    const model = url.includes('grok') ? 'grok-4.5' : 'gpt-5.4'
    const response = await request({ model, stream, input: 'Hi', messages: [{ role: 'user', content: 'Hi' }] }, url)
    expect(response.status).toBe(200)
    expect(response.body).toContain('Paid answer')
    expect(response.body).not.toContain('resp_empty')
    expect(mocks.fetch).toHaveBeenCalledTimes(2)
    expect(mocks.penalizeAccount).not.toHaveBeenCalled()
    expect(mocks.penalizeAccountModel).not.toHaveBeenCalled()
    expect(mocks.logs).toHaveLength(1)
    expect(mocks.logs[0]?.[26]).toBe(2) // attempt_count
  }))

  it('passes an empty response.completed through on the last attempt', () => withRelay(async request => {
    mocks.fetch.mockImplementation(async () => emptyCompleted())
    const response = await request(prompt)
    expect(response.status).toBe(200)
    expect(response.body).toContain('resp_empty')
    expect(mocks.fetch).toHaveBeenCalledTimes(3)
  }))

  const reasoning = { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Thinking only' }] }
  const reasoningOnly = () => sse([
    { type: 'response.output_item.added', item: reasoning },
    { type: 'response.reasoning_summary_text.delta', delta: 'Thinking only' },
    { type: 'response.output_item.done', item: reasoning },
    { type: 'response.completed', response: { id: 'resp_reasoning_only', output: [reasoning],
      usage: { input_tokens: 20, output_tokens: 4, output_tokens_details: { reasoning_tokens: 4 } } } },
  ])

  it.each([['/v1/responses', true], ['/v1/chat/completions', false]] as const)(
    'retries an OpenAI reasoning-only completion before emitting content at %s', (url, stream) => withRelay(async request => {
      mocks.fetch.mockResolvedValueOnce(reasoningOnly())

      const response = await request({ ...prompt, stream, messages: [{ role: 'user', content: 'hi' }] }, url)
      expect(response.body).toContain('Paid answer')
      expect(response.body).not.toContain('Thinking only')
      expect(mocks.fetch).toHaveBeenCalledTimes(2)
      expect(mocks.logs).toHaveLength(1)
      expect(mocks.logs[0]?.slice(9, 11)).toEqual([100, 100])
      expect(mocks.penalizeAccount).not.toHaveBeenCalled()
    }),
  )

  it('reports a failed turn when every OpenAI attempt returns only reasoning', () => withRelay(async request => {
    mocks.fetch.mockImplementation(async () => reasoningOnly())
    const response = await request(prompt)
    expect(events(response.body).map(event => event.type)).toContain('response.failed')
    expect(response.body).not.toContain('resp_reasoning_only')
    expect(mocks.fetch).toHaveBeenCalledTimes(3)
    expect(mocks.logs).toHaveLength(1)
    expect(mocks.logs[0]?.slice(22, 24)).toEqual(['error', 'empty_upstream_response'])
  }))

  it('does not retry a completion that carries usage but no output', () => withRelay(async request => {
    mocks.fetch.mockResolvedValueOnce(sse([{ type: 'response.completed',
      response: { id: 'resp_billed', output: [], usage: { input_tokens: 100, output_tokens: 0 } } }]))
    const response = await request(prompt)
    expect(response.body).toContain('resp_billed')
    expect(mocks.fetch).toHaveBeenCalledTimes(1)
  }))

  it('sanitizes native Messages schemas without touching tool input data', () => withRelay(async request => {
    mocks.fetch.mockResolvedValueOnce(claudeResponse())
    const messages = [{ role: 'assistant', content: [{ type: 'tool_use', id: 'call_1', name: 'tool', input: { required: null } }] }]
    const response = await request({ model: 'kimi-k2.5', stream: true, messages,
      tools: [{ name: 'tool', input_schema: { type: 'object', required: null, properties: { value: { type: 'object', required: null } } } }],
    }, '/api/kimi/v1/messages')
    expect(response.status).toBe(200)
    const body = JSON.parse(mocks.fetch.mock.calls[0]![1].body)
    expect(body.tools[0].input_schema).toEqual({ type: 'object', properties: { value: { type: 'object' } } })
    expect(body.messages).toEqual(messages)
  }))

  it.each(['low', 'medium', 'high'])('keeps Gemini %s effort consistent in the request, selected model and usage record', level => withRelay(async request => {
    mocks.accounts[0]!.metadata = { project: 'project-1', antigravityModels: ['low', 'medium', 'high'].map(tier => ({ id: `gemini-4-argon-${tier}` })) }
    mocks.fetch.mockResolvedValueOnce(Response.json({ response: { candidates: [{ content: { parts: [{ text: 'Hello' }] }, finishReason: 'STOP' }] } }))
    const response = await request({ model: 'gemini-4-argon', stream: false, messages: [], thinking: { type: 'adaptive' }, output_config: { effort: level } }, '/api/antigravity/v1/messages')
    expect(response.status).toBe(200)
    const body = antigravityBody(mocks.fetch.mock.calls[0]![1])
    expect(body.model).toBe(`gemini-4-argon-${level}`)
    expect(body.request.generationConfig.thinkingConfig).toMatchObject({ thinkingLevel: level, includeThoughts: true })
    expect(mocks.logs[0]?.[33]).toBe(level)
  }))

  it('rejects invalid Gemini effort before account selection', () => withRelay(async request => {
    const response = await request({ model: 'gemini-4-argon', messages: [], output_config: { effort: 'typo' } }, '/api/antigravity/v1/messages')
    expect(response.status).toBe(400)
    expect(JSON.parse(response.body)).toMatchObject({ error: { code: 'unsupported_reasoning_effort' } })
    expect(mocks.pickAccount).not.toHaveBeenCalled()
    expect(mocks.fetch).not.toHaveBeenCalled()
  }))

  it('does not raise a requested Gemini effort when the account only offers a higher tier', () => withRelay(async request => {
    mocks.accounts[0]!.metadata = { project: 'project-1', antigravityModels: [{ id: 'gemini-4-argon-high' }] }
    const response = await request({ model: 'gemini-4-argon', messages: [], thinking: { type: 'adaptive' }, output_config: { effort: 'low' } }, '/api/antigravity/v1/messages')
    expect(response.status).toBe(400)
    expect(JSON.parse(response.body)).toMatchObject({ error: { code: 'unsupported_reasoning_effort' } })
    expect(mocks.fetch).not.toHaveBeenCalled()
    expect(mocks.penalizeAccount).not.toHaveBeenCalled()
  }))

  it.each([false, true])('resolves native Antigravity models before stripped thinking budgets (Messages=%s)', messages => withRelay(async request => {
    mocks.accounts[0]!.metadata = { project: 'project-1', antigravityModels: [
      { id: 'gemini-3.8-flash-low' }, { id: 'gemini-3.8-flash-high' },
    ] }
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ response: { candidates: [{ content: { parts: [{ text: 'Hello' }] }, finishReason: 'STOP' }] } }),
      { headers: { 'content-type': 'application/json' } }))
    const response = await request(messages
      ? { model: 'gemini-3.8-flash', stream: false, messages: [], thinking: { type: 'enabled', budget_tokens: 512 } }
      : { contents: [], generationConfig: { thinkingConfig: { thinkingBudget: 512 } } },
    messages ? '/api/antigravity/v1/messages' : '/api/antigravity/v1beta/models/gemini-3.8-flash:generateContent')
    expect(response.status).toBe(200)
    const init = mocks.fetch.mock.calls[0]![1]
    expect((messages ? antigravityBody(init) : JSON.parse(init.body)).model).toBe('gemini-3.8-flash-low')
  }))

  it.each([
    ['google-genai-sdk/1.71.0 gl-python/3.12', false],
    ['google-genai-sdk/1.71.0 gl-go/1.25', false],
    ['google-genai-sdk/1.30.0 gl-node/v24.22.3', false],
    ['google-genai-sdk/1.31.9 gl-node/v22.0.0', false],
    ['google-genai-sdk/1.32.0 gl-node/v24.22.3', true],
    ['google-genai-sdk/1.71.0 gl-node/22', true],
  ])('keeps Gemini SSE compatible with %s', (clientHeader, supportsComments) => withRelay(async request => {
    mocks.accounts[0]!.metadata = { project: 'project-1' }
    const payload = { response: { candidates: [{ content: { parts: [{ text: 'Done' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 10 } } }
    mocks.fetch.mockResolvedValueOnce(new Response(`: upstream heartbeat\n\ndata: ${JSON.stringify(payload)}\n\n`,
      { headers: { 'content-type': 'text/event-stream' } }))
    const interval = vi.spyOn(globalThis, 'setInterval')
    try {
      const response = await request({ contents: [] }, '/api/antigravity/v1beta/models/gemini-3.8-flash:streamGenerateContent',
        { 'user-agent': 'GeminiCLI/0.70.0', 'x-goog-api-client': clientHeader })
      expect(response.status).toBe(200)
      expect(response.body).toContain('Done')
      expect(response.body.includes(': upstream heartbeat')).toBe(supportsComments)
      expect(interval.mock.calls.some(([, ms]) => ms === 15_000)).toBe(supportsComments)
    } finally {
      interval.mockRestore()
    }
  }))

  it.each(['/v1/responses', '/v1/chat/completions'])('records partial usage and diagnostics on stream failure at %s', (url) => withRelay(async (request) => {
    mocks.fetch.mockImplementation(async () => {
      const response = sse([
        { type: 'response.output_text.delta', delta: 'Partial answer' },
        { type: 'response.failed', response: { model: 'gpt-5.4',
          error: { code: 'server_error', message: 'Capacity failed at https://backend.example/retry Bearer secret' },
          usage: { input_tokens: 100, output_tokens: 20 } } },
      ])
      response.headers.set('x-request-id', 'req-upstream-1')
      return response
    })
    const response = await request(prompt, url)
    expect(response.body).toContain('Partial answer')
    expect(mocks.fetch).toHaveBeenCalledTimes(1)
    expect(mocks.logs[0]?.slice(9, 11)).toEqual([100, 20])
    expect(mocks.logs[0]?.slice(22, 25)).toEqual(['error', 'server_error',
      'Capacity failed at [redacted-url] Bearer [redacted]'])
    expect(mocks.logs[0]?.[31]).toBe('req-upstream-1')
  }))

  it('retains the last converted event when SSE closes without a blank separator', () => withRelay(async (request) => {
    mocks.fetch.mockImplementation(async () => new Response((await openaiResponse().text()).trimEnd(),
      { headers: { 'content-type': 'text/event-stream' } }))
    const response = await request(prompt, '/v1/chat/completions')
    expect(response.body).not.toContain('upstream_stream_closed')
    expect(mocks.logs[0]?.[22]).toBe('success')
    expect(mocks.logs[0]?.slice(9, 11)).toEqual([100, 100])
  }))

  it.each([
    ['gpt-5.4', 'gpt-5.4', 'gpt-5.4'],
    ['public', 'gpt-6-1-terra-high', 'gpt-6.1-terra'],
    ['public', 'gpt-6.3-astra-max', 'gpt-6.3-astra'],
  ])('retries and cools only the actual upstream model for %s mapped to %s', (model, target, forwarded) => withRelay(async (request) => {
    mocks.key.modelMappings = { [model]: target }
    mocks.accounts.push({ ...mocks.accounts[0]!, id: 'account-2' })
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 'model_not_found', message: 'Model unavailable' } }),
      { status: 400, headers: { 'content-type': 'application/json' } }))
    const response = await request({ model, messages: [{ role: 'user', content: 'Hi' }], stream: false }, '/v1/chat/completions')
    expect(response.status).toBe(200)
    expect(mocks.fetch).toHaveBeenCalledTimes(2)
    expect(mocks.pickAccount.mock.calls.map(call => call[4])).toEqual([forwarded, forwarded])
    expect(mocks.penalizeAccountModel).toHaveBeenCalledWith('account-1', forwarded, 'error', undefined)
    expect(mocks.penalizeAccount).not.toHaveBeenCalled()
    expect(mocks.logs[0]?.[26]).toBe(2)
  }))

  it.each([400, 404])('preserves the original HTTP %s when no candidate supports the model', (status) => withRelay(async (request) => {
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 'model_not_found', message: 'Model unavailable' } }),
      { status, headers: { 'content-type': 'application/json' } }))
    const response = await request({ model: 'gpt-5.4', stream: false }, '/v1/chat/completions')
    expect(response.status).toBe(status)
    expect(JSON.parse(response.body)).toMatchObject({ error: { code: 'model_not_found' } })
    expect(mocks.logs).toHaveLength(1)
  }))

  it('does not switch accounts for ordinary invalid parameters', () => withRelay(async (request) => {
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 'invalid_request_error', message: 'Invalid tools parameter' } }), { status: 400 }))
    expect((await request({ model: 'gpt-5.4', stream: false }, '/v1/chat/completions')).status).toBe(400)
    expect(mocks.fetch).toHaveBeenCalledTimes(1)
    expect(mocks.penalizeAccountModel).not.toHaveBeenCalled()
  }))

  it('releases the acquired account slot even when refresh error handling itself fails', () => withRelay(async (request) => {
    mocks.accounts[0]!.concurrencyLimit = 1
    mocks.ensureFreshToken.mockRejectedValue(new Error('temporary refresh failure'))
    mocks.penalizeAccount.mockRejectedValue(new Error('database unavailable'))
    expect((await request(prompt)).status).toBe(500)
    expect(await currentConcurrency('account:account-1')).toBe(0)
  }))

  it('reaches a fourth idle account when the first three are occupied without counting capacity checks as attempts', () => withRelay(async request => {
    mocks.accounts = [1, 2, 3, 4].map(n => ({ id: `account-${n}`, concurrencyLimit: 1, metadata: null }))
    const releaseResponses: Array<() => void> = []
    mocks.fetch.mockImplementation(() => {
      if (releaseResponses.length === 3) return Promise.resolve(openaiResponse())
      return new Promise<Response>(resolve => releaseResponses.push(() => resolve(openaiResponse())))
    })
    const pending: Array<ReturnType<typeof request>> = []
    try {
      for (let i = 0; i < 3; i++) {
        pending.push(request(prompt, '/v1/responses', { 'session-id': `capacity-${i}` }))
        await vi.waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(i + 1))
      }
      const response = await request(prompt, '/v1/responses', { 'session-id': 'capacity-idle' })
      expect(response.status).toBe(200)
      expect(mocks.fetch).toHaveBeenCalledTimes(4)
      expect(mocks.logs).toHaveLength(1)
      expect(mocks.logs[0]?.[3]).toBe('account-4')
      expect(mocks.logs[0]?.[26]).toBe(1)
    } finally {
      releaseResponses.forEach(release => release())
      await Promise.all(pending)
    }
  }))

  it('still stops after three failed upstream attempts when more accounts are available', () => withRelay(async request => {
    mocks.accounts = [1, 2, 3, 4].map(n => ({ id: `account-${n}`, concurrencyLimit: 1, metadata: null }))
    mocks.fetch.mockRejectedValue(new Error('upstream unavailable'))
    const response = await request(prompt)
    expect(response.status).toBe(503)
    expect(mocks.fetch).toHaveBeenCalledTimes(3)
    expect(mocks.pickAccount).toHaveBeenCalledTimes(3)
    expect(mocks.logs[0]?.[26]).toBe(3)
  }))

  it.each([
    ['k3', 'kimi-k3', '/api/kimi/v1/responses'],
    ['kimi-k3.1-pro', 'kimi-k3.1-pro', '/api/kimi/v1/responses'],
    ['k3.1-pro', 'kimi-k3.1-pro', '/v1/responses'],
    ['k3.1-pro-highspeed', 'kimi-k3.1-pro-highspeed', '/v1/responses'],
  ])('routes %s to native Responses (%s via %s) and records usage', (model, upstreamModel, path) => withRelay(async (request) => {
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ object: 'response', model: upstreamModel, status: 'completed',
      output: [], usage: { input_tokens: 10, output_tokens: 5, input_tokens_details: { cache_write_tokens: 3 } } }),
    { headers: { 'content-type': 'application/json' } }))
    const response = await request({ model, stream: false, input: 'Hi', tools: [{ type: 'web_search' }] }, path)
    expect(response.contentType).toContain('application/json')
    expect(mocks.fetch.mock.calls[0]?.[0]).toBe('https://api.moonshot.cn/v1/responses')
    expect(JSON.parse(mocks.fetch.mock.calls[0]?.[1].body)).toMatchObject({ model: upstreamModel, tools: [{ type: 'web_search' }] })
    expect(mocks.logs[0]?.slice(9, 14)).toEqual([7, 5, 0, 3, 0])
  }))
})


describe('MiniMax and group admission', () => {
  it.each(['/v1/responses', '/api/minimax/v1/responses'])('routes MiniMax natively at %s and records JSON usage', url => withRelay(async request => {
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ object: 'response', model: 'MiniMax-M3', status: 'completed', output: [],
      usage: { input_tokens: 50, output_tokens: 12, input_tokens_details: { cached_tokens: 10, image_tokens: 20 } } }),
      { headers: { 'content-type': 'application/json' } }))
    const result = await request({ model: 'MiniMax-M3', input: 'Hello', stream: false }, url)
    expect(result.status).toBe(200)
    expect(mocks.fetch.mock.calls[0]?.[0]).toBe('https://api.minimaxi.com/v1/responses')
    expect(mocks.logs[0]?.[4]).toBe('minimax')
    expect(mocks.logs[0]?.slice(9, 11)).toEqual([40, 12])
  }))

  it('records unsuccessful native JSON as an error while retaining its usage', () => withRelay(async request => {
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ object: 'response', model: 'MiniMax-M3', status: 'incomplete', output: [],
      usage: { input_tokens: 50, output_tokens: 12 } }), { headers: { 'content-type': 'application/json' } }))
    await request({ model: 'MiniMax-M3', input: 'Hello', stream: false })
    expect(mocks.logs[0]?.[22]).toBe('error')
    expect(mocks.logs[0]?.slice(9, 11)).toEqual([50, 12])
  }))

  it.each(['/v1/responses', '/api/minimax/v1/responses', '/v1/chat/completions', '/v1/messages', '/v1/responses/input_tokens'])('blocks an alias outside the group before any upstream call at %s', url => withRelay(async request => {
    mocks.key.groupAllowedModels = ['MiniMax-*']
    mocks.key.modelMappings = { alias: 'MiniMax-M3' }
    const result = await request({ model: 'alias', stream: false, input: 'Hi' }, url)
    expect(result.status).toBe(404)
    expect(result.body).toContain('model_not_allowed')
    expect(mocks.pickAccount).not.toHaveBeenCalled()
    expect(mocks.fetch).not.toHaveBeenCalled()
    expect(mocks.logs).toHaveLength(0)
  }))

  it('keeps key restrictions when the group allows a model', () => withRelay(async request => {
    mocks.key.groupAllowedModels = ['MiniMax-*']
    mocks.key.allowedModels = ['gpt-*']
    expect((await request({ model: 'MiniMax-M3', input: 'Hi' })).status).toBe(403)
    expect(mocks.fetch).not.toHaveBeenCalled()
  }))

  it('uses the Gemini path model for group policy', () => withRelay(async request => {
    mocks.key.groupAllowedModels = ['MiniMax-*']
    expect((await request({ contents: [] }, '/v1beta/models/gemini-3.8-flash:generateContent')).status).toBe(404)
    expect(mocks.fetch).not.toHaveBeenCalled()
  }))
})

describe('bounded completion and cancellation follow-ups', () => {
  it('converts SSE without the content-type and cancels a connection kept open after completion', () => withRelay(async request => {
    mocks.key.allowedProviders = ['openai']
    let cancelled = false
    mocks.fetch.mockResolvedValueOnce(new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_fixture', object: 'response', model: 'gpt-6.1-sol', status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'completed without header' }] }], usage: { input_tokens: 20, output_tokens: 4 } } })}\n\n`)) },
      cancel() { cancelled = true },
    }), { headers: { 'content-type': 'text/plain' } }))
    const result = await request({ model: 'gpt-6.1-sol', messages: [{ role: 'user', content: 'Hi' }], stream: false }, '/api/openai/v1/chat/completions')
    expect(result.status).toBe(200)
    expect(JSON.parse(result.body).choices[0].message.content).toBe('completed without header')
    expect(cancelled).toBe(true)
    expect(mocks.logs[0]?.slice(9, 11)).toEqual([20, 4])
  }))

  it('settles usage arriving shortly after the downstream has disconnected', async () => {
    mocks.key.allowedProviders = ['claude']
    mocks.key.concurrencyLimit = 1
    let abortedBeforeTail = false
    mocks.fetch.mockImplementation(async () => {
      const signal = upstreamSignal()!
      return new Response(new ReadableStream({ start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"type":"message_start","message":{"usage":{"input_tokens":42}}}\n\n'))
        setTimeout(() => {
          abortedBeforeTail = signal.aborted
          if (signal.aborted) { controller.error(signal.reason); return }
          controller.enqueue(new TextEncoder().encode('data: {"type":"message_delta","usage":{"output_tokens":17}}\n\ndata: {"type":"message_stop"}\n\n'))
          controller.close()
        }, 100)
      } }), { headers: { 'content-type': 'text/event-stream' } })
    })
    const app = Fastify(); registerRelayRoutes(app)
    const origin = await app.listen({ host: '127.0.0.1', port: 0 })
    const client = new AbortController()
    try {
      const result = await fetch(`${origin}/v1/messages`, { method: 'POST', headers: { authorization: 'Bearer mb-test', 'content-type': 'application/json' }, body: JSON.stringify({ model: 'claude-sonnet-5', stream: true, messages: [{ role: 'user', content: 'Hi' }] }), signal: client.signal })
      const reader = result.body!.getReader(); await reader.read(); client.abort(); await reader.cancel().catch(() => {})
      await vi.waitFor(() => expect(mocks.logs).toHaveLength(1), { timeout: 3000 })
      expect(abortedBeforeTail).toBe(false)
      expect(mocks.logs[0]?.slice(9, 11)).toEqual([42, 17])
      expect(mocks.penalizeAccount).not.toHaveBeenCalled()
    } finally { client.abort(); await app.close(); await waitForPendingUsage() }
  })
})

describe('client cancellation', () => {
  it.each([{ headersSent: false, provider: 'claude' }, { headersSent: true, provider: 'claude' },
    { headersSent: false, provider: 'qwen' }, { headersSent: true, provider: 'qwen' },
    { headersSent: true, provider: 'gemini' }, { headersSent: true, provider: 'antigravity' }])('aborts upstream and releases all slots after disconnect (headers: $headersSent, provider: $provider)', async ({ headersSent, provider }) => {
    const adapter = provider === 'qwen'
    const nativeGemini = provider === 'gemini' || provider === 'antigravity'
    mocks.key.allowedProviders = [provider]
    mocks.accounts[0]!.metadata = { project: 'project' }
    mocks.accounts[0]!.concurrencyLimit = 1
    mocks.key.concurrencyLimit = 1
    mocks.key.userConcurrencyLimit = 1
    let started!: () => void
    const upstreamStarted = new Promise<void>(resolve => { started = resolve })
    let canceled = false
    mocks.fetch.mockImplementation(async () => {
      const signal = upstreamSignal()!
      started()
      if (!headersSent) return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener('abort', () => { canceled = true; reject(signal.reason) }, { once: true })
      })
      return new Response(new ReadableStream({ start(controller) {
        const firstEvent = nativeGemini ? { response: { candidates: [{ content: { parts: [{ text: 'partial' }] } }],
          usageMetadata: { promptTokenCount: 50, cachedContentTokenCount: 8, candidatesTokenCount: 4, thoughtsTokenCount: 2 } } }
          : adapter ? { choices: [{ delta: { content: 'partial' } }], usage: { prompt_tokens: 42 } }
          : { type: 'message_start', message: { usage: { input_tokens: 42 } } }
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(firstEvent)}\n\n`
          + (nativeGemini ? 'data: {"response":{"usageMetadata":{}}}\n\n' : '')))
        signal.addEventListener('abort', () => { canceled = true; controller.error(signal.reason) }, { once: true })
      } }), { headers: { 'content-type': 'text/event-stream' } })
    })
    const app = Fastify()
    registerRelayRoutes(app)
    const origin = await app.listen({ host: '127.0.0.1', port: 0 })
    const client = new AbortController()
    try {
      const url = nativeGemini ? `/api/${provider}/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse`
        : adapter ? '/api/qwen/v1/responses' : '/v1/messages'
      const pending = fetch(`${origin}${url}`, {
        method: 'POST', headers: { authorization: 'Bearer mb-test', 'content-type': 'application/json' },
        body: JSON.stringify(nativeGemini ? { contents: [{ role: 'user', parts: [{ text: 'Hello' }] }] }
          : adapter ? { model: 'qwen3.8-max', stream: true, input: 'Hello' }
          : { model: 'claude-sonnet-5', stream: true, messages: [{ role: 'user', content: 'Hello' }] }),
        signal: client.signal,
      })
      const result = pending.catch(() => null)
      await upstreamStarted
      if (headersSent) {
        const response = await result
        const reader = response!.body!.getReader()
        await reader.read()
        client.abort()
        await reader.cancel().catch(() => {})
      } else client.abort()
      await result
      // Cancellation after headers has a finite usage-drain window.
      await vi.waitFor(async () => {
        expect(canceled).toBe(true)
        expect(await currentConcurrency('account:account-1')).toBe(0)
        expect(await currentConcurrency('key-1')).toBe(0)
        expect(await currentConcurrency('user:user-1')).toBe(0)
      }, { timeout: config.STREAM_DRAIN_TIMEOUT_MS + 2000 })
      expect(mocks.fetch).toHaveBeenCalledOnce()
      expect(mocks.penalizeAccount).not.toHaveBeenCalled()
      expect(mocks.penalizeAccountModel).not.toHaveBeenCalled()
      expect(mocks.logs[0]?.[23]).toBe('client_disconnected')
      expect(mocks.logs).toHaveLength(1)
      expect(mocks.logs[0]?.[36]).toBe(headersSent ? 'partial' : 'missing')
      if (headersSent) expect(mocks.logs[0]?.[9]).toBe(42)
      if (nativeGemini) expect(mocks.logs[0]?.slice(9, 14)).toEqual([42, 6, 2, 0, 8])
    } finally {
      client.abort()
      await app.close()
      await waitForPendingUsage()
    }
  })
})


describe('Gemini model pagination', () => {
  it.each(['/v1beta/models', '/api/gemini/v1beta/models', '/api/sub2api/v1beta/models', '/api/antigravity/v1beta/models'])
  ('paginates after filtering and rejects stale or invalid cursors at %s', async url => {
    const ids = ['gemini-a', 'gemini-private', 'gemini-b', 'gemini-c']
    mocks.cachedAccountCatalogs.mockResolvedValue({ providerModels: { gemini: ids, sub2api: ids }, catalogModels: {} })
    mocks.cachedAntigravityModels.mockResolvedValue(ids)
    mocks.key.groupAllowedModels = ['gemini-a', 'gemini-b', 'gemini-c']
    const app = Fastify()
    registerRelayRoutes(app)
    const get = (query: string) => app.inject({ method: 'GET', url: url + '?' + query, headers: { authorization: 'Bearer mb-test' } })
    try {
      const first = (await get('pageSize=2')).json()
      expect(first.models.map((item: { name: string }) => item.name)).toEqual(['models/gemini-a', 'models/gemini-b'])
      const cursor = 'pageSize=2&pageToken=' + first.nextPageToken
      const last = (await get(cursor)).json()
      expect(last.models).toEqual([expect.objectContaining({ name: 'models/gemini-c' })])
      expect(last).not.toHaveProperty('nextPageToken')
      for (const invalid of ['pageSize=-1', 'pageSize=2.2', 'pageToken=bad', 'pageSize=1&pageToken=' + first.nextPageToken]) {
        expect((await get(invalid)).statusCode).toBe(400)
      }
      mocks.key.groupAllowedModels = ['gemini-a']
      const stale = await get(cursor)
      expect(stale.statusCode).toBe(400)
      expect(stale.json().error.status).toBe('INVALID_ARGUMENT')
      expect(mocks.fetch).not.toHaveBeenCalled()
    } finally { await app.close() }
  })
})

describe('Antigravity through Sub2API', () => {
  it('serves group-filtered Gemini discovery through the same gateway scope', async () => {
    mocks.key.allowedProviders = ['sub2api']
    mocks.key.groupAllowedModels = ['gemini-3.8-*']
    const app = Fastify()
    registerRelayRoutes(app)
    try {
      for (const url of ['/v1beta/models', '/api/sub2api/v1beta/models']) {
        const response = await app.inject({ method: 'GET', url, headers: { authorization: 'Bearer mb-test' } })
        expect(response.statusCode).toBe(200)
        expect(response.json().models.map((m: { name: string }) => m.name)).toEqual(['models/gemini-3.8-flash'])
      }
      const rejected = await app.inject({ method: 'GET', url: '/api/gemini/v1beta/models', headers: { authorization: 'Bearer mb-test' } })
      expect(rejected.statusCode).toBe(403)
      expect(mocks.fetch).not.toHaveBeenCalled()
    } finally { await app.close() }
  })
  it.each(['/api/sub2api/v1beta/models/gemini-3.8-flash:generateContent', '/v1beta/models/gemini-3.8-flash:generateContent'])('routes native Gemini via the gateway at %s', url => withRelay(async request => {
    mocks.key.allowedProviders = ['sub2api']
    mocks.accounts[0]!.proxyUrl = 'https://gateway.example/antigravity'
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Hi' }] } }],
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, thoughtsTokenCount: 15, cachedContentTokenCount: 40 } }),
      { headers: { 'content-type': 'application/json' } }))
    const response = await request({ contents: [{ role: 'user', parts: [{ text: 'Hi' }] }] }, url)
    expect(response.status).toBe(200)
    expect(mocks.fetch.mock.calls[0]?.[0]).toBe('https://gateway.example/antigravity/v1beta/models/gemini-3.8-flash:generateContent')
    expect(mocks.pickAccount.mock.calls[0]?.[0]).toBe('sub2api')
    expect(mocks.logs[0]?.[4]).toBe('sub2api')
    expect(mocks.logs[0]?.slice(9, 12)).toEqual([60, 35, 15])
  }))

  it('streams native Gemini without wrapping or removing signed parts', () => withRelay(async request => {
    mocks.key.allowedProviders = ['sub2api']
    mocks.accounts[0]!.proxyUrl = 'https://gateway.example/antigravity/v1beta'
    mocks.fetch.mockResolvedValueOnce(sse([{ candidates: [{ content: { parts: [{ text: 'ok', thoughtSignature: 'signed' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, thoughtsTokenCount: 3 } }]))
    const response = await request({ contents: [] }, '/v1beta/models/gemini-3.8-flash:streamGenerateContent')
    expect(response.body).toContain('thoughtSignature')
    expect(response.body).not.toContain('response.completed')
    expect(mocks.fetch.mock.calls[0]?.[0]).toContain(':streamGenerateContent?alt=sse')
    expect(mocks.logs[0]?.slice(9, 12)).toEqual([10, 5, 3])
  }))

  it('keeps region failures local to one gateway account and preserves the final diagnosis', () => withRelay(async request => {
    mocks.key.allowedProviders = ['sub2api']
    mocks.accounts[0]!.proxyUrl = 'https://gateway.example/antigravity'
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 400, status: 'FAILED_PRECONDITION', message: 'User location is not supported for the API use.' } }), { status: 400 }))
    const response = await request({ contents: [] }, '/v1beta/models/gemini-3.8-flash:generateContent')
    expect(response.status).toBe(400)
    expect(response.body).toContain('google_location_unsupported')
    expect(mocks.fetch).toHaveBeenCalledOnce()
    expect(mocks.penalizeAccount).toHaveBeenCalledWith('account-1', 'error', undefined)
    expect(mocks.penalizeAccountModel).not.toHaveBeenCalled()
    expect(mocks.logs[0]?.[23]).toBe('google_location_unsupported')
  }))

  it('rotates to another gateway account after a region rejection', () => withRelay(async request => {
    mocks.key.allowedProviders = ['sub2api']
    mocks.accounts[0]!.proxyUrl = 'https://gateway.example/antigravity'
    mocks.accounts.push({ id: 'account-2', concurrencyLimit: null, metadata: null, proxyUrl: 'https://other-gateway.example/antigravity' })
    mocks.fetch.mockResolvedValueOnce(new Response('User location is not supported for the API use.', { status: 403 }))
    mocks.fetch.mockResolvedValueOnce(new Response('{"candidates":[]}', { headers: { 'content-type': 'application/json' } }))
    expect((await request({ contents: [] }, '/v1beta/models/gemini-3.8-flash:generateContent')).status).toBe(200)
    expect(mocks.fetch).toHaveBeenCalledTimes(2)
    expect(mocks.fetch.mock.calls[1]?.[0]).toContain('other-gateway.example/antigravity')
    expect(mocks.penalizeAccount).toHaveBeenCalledTimes(1)
  }))

  it('rejects invalid tool references and non-inference actions before account selection', () => withRelay(async request => {
    mocks.key.allowedProviders = ['sub2api']
    const response = await request({ tools: [{ functionDeclarations: [{ name: 'bad', parameters: { $ref: '#/missing' } }] }] },
      '/v1beta/models/gemini-3.8-flash:generateContent')
    expect(response.status).toBe(400)
    expect(response.body).toContain('invalid_tool_schema')
    expect((await request({}, '/v1beta/models/gemini-3.8-flash:loadCodeAssist')).status).toBe(400)
    expect(mocks.pickAccount).not.toHaveBeenCalled()
    expect(mocks.penalizeAccount).not.toHaveBeenCalled()
  }))
})


describe('native Antigravity relay', () => {
  it.each([
    { provider: 'gemini', messages: false, stream: true },
    { provider: 'antigravity', messages: false, stream: true },
    { provider: 'antigravity', messages: true, stream: true },
    { provider: 'antigravity', messages: true, stream: false },
  ])('records merged Gemini snapshots for $provider, messages=$messages, stream=$stream', ({ provider, messages, stream }) => withRelay(async request => {
    mocks.key.allowedProviders = [provider]
    mocks.accounts[0]!.metadata = { project: 'project' }
    mocks.fetch.mockResolvedValueOnce(sse([
      { response: { candidates: [{ content: { parts: [{ text: 'Answer' }] } }],
        usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: 40, candidatesTokenCount: 20, thoughtsTokenCount: 5 } } },
      { response: { usageMetadata: {} } },
      { response: { candidates: [{ finishReason: 'STOP' }], usageMetadata: { candidatesTokenCount: 25 } } },
    ]))
    const url = messages ? '/api/antigravity/v1/messages'
      : `/api/${provider}/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse`
    const response = await request(messages ? { model: 'claude-sonnet-5', messages: [], stream } : { contents: [] }, url)
    expect(response.status).toBe(200)
    expect(response.body).toContain('Answer')
    expect(mocks.logs).toHaveLength(1)
    expect(mocks.logs[0]?.slice(9, 14)).toEqual([60, 30, 5, 0, 40])
    expect(mocks.logs[0]?.[22]).toBe('success')
    expect(mocks.logs[0]?.[36]).toBe('upstream')
    if (messages) expect(response.body).toContain('"input_tokens":60')
  }))

  it.each([false, true])('records cache-only blocked Gemini usage with its upstream source, stream=%s', stream => withRelay(async request => {
    mocks.key.allowedProviders = ['antigravity']
    mocks.accounts[0]!.metadata = { project: 'project' }
    const response = { promptFeedback: { blockReason: 'PROHIBITED_CONTENT' }, usageMetadata: { cachedContentTokenCount: 200 } }
    mocks.fetch.mockResolvedValueOnce(stream ? sse([{ response }]) : Response.json({ response }))
    const url = `/api/antigravity/v1beta/models/gemini-3.8-flash:${stream ? 'streamGenerateContent?alt=sse' : 'generateContent'}`
    expect((await request({ contents: [] }, url)).status).toBe(200)
    expect(mocks.logs).toHaveLength(1)
    expect(mocks.logs[0]?.slice(9, 14)).toEqual([0, 0, 0, 0, 200])
    expect(mocks.logs[0]?.[22]).toBe('error')
    expect(mocks.logs[0]?.[36]).toBe('upstream')
    expect(mocks.fetch).toHaveBeenCalledOnce()
  }))

  const privateErrorMessage = 'Permission denied for projects/private-project-42; '
    + 'pool-bot@private-project-42.iam.gserviceaccount.com; consumer: 123456789012; '
    + 'project number 987654321012; https://internal.example/error?key=private-key'
  const privateError = (code: number) => ({ error: { code, message: privateErrorMessage,
    status: code === 429 ? 'RESOURCE_EXHAUSTED' : code === 400 ? 'INVALID_ARGUMENT' : 'PERMISSION_DENIED',
    details: [{ metadata: { consumer: 'projects/private-project-42', serviceAccount: 'pool-bot@private-project-42.iam.gserviceaccount.com',
      internalOnly: 'private-details-value' } }] } })
  function expectNoAccountIdentity(text: string) {
    for (const privateValue of ['private-project-42', 'gserviceaccount.com', '123456789012', '987654321012',
      'internal.example', 'private-key', 'private-details-value']) expect(text).not.toContain(privateValue)
  }
  const errorEndpoints = [
    { protocol: 'Messages', stream: false, url: '/api/antigravity/v1/messages' },
    { protocol: 'Messages', stream: true, url: '/v1/messages' },
    { protocol: 'Gemini', stream: false, url: '/api/antigravity/v1beta/models/gemini-3.8-flash:generateContent' },
    { protocol: 'Gemini', stream: true, url: '/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse' },
  ]

  it.each(errorEndpoints.flatMap(endpoint => [400, 403, 429].map(status => ({ ...endpoint, status }))))(
    'sanitizes HTTP $status errors for $protocol, stream=$stream', ({ protocol, stream, url, status }) => withRelay(async request => {
      mocks.key.allowedProviders = ['antigravity']
      mocks.accounts = [1, 2, 3].map(n => ({ id: `account-${n}`, concurrencyLimit: null, metadata: { project: 'private-project-42' } }))
      mocks.fetch.mockImplementation(async () => Response.json(privateError(status), { status }))
      const response = await request(protocol === 'Messages'
        ? { model: 'claude-sonnet-5', messages: [], stream } : { contents: [], stream }, url)
      expect(response.status).toBe(status)
      expect(response.contentType).toContain('application/json')
      const body = JSON.parse(response.body)
      expect(body.error.message).toContain('Permission denied')
      expect(body.error.details).toBeUndefined()
      if (protocol === 'Gemini') expect(body.error).toMatchObject({ code: status, status: privateError(status).error.status })
      else expect(body).toMatchObject({ type: 'error', error: { type: 'upstream_error', code: privateError(status).error.status } })
      expectNoAccountIdentity(response.body)
      expect(mocks.logs).toHaveLength(1)
      expect(mocks.logs[0]?.[22]).toBe('error')
      expect(mocks.logs[0]?.[25]).toBe(status)
      expectNoAccountIdentity(String(mocks.logs[0]?.[24]))
    }),
  )

  it('returns valid sanitized JSON for a non-JSON HTTP error on a streaming request', () => withRelay(async request => {
    mocks.key.allowedProviders = ['antigravity']
    mocks.accounts[0]!.metadata = { project: 'private-project-42' }
    mocks.fetch.mockImplementation(async () => new Response(privateErrorMessage, { status: 403, headers: { 'content-type': 'text/plain' } }))
    const response = await request({ model: 'claude-sonnet-5', messages: [], stream: true }, '/v1/messages')
    expect(response.status).toBe(403)
    expect(JSON.parse(response.body)).toMatchObject({ type: 'error', error: { code: 'upstream_403' } })
    expectNoAccountIdentity(response.body)
  }))

  it.each([false, true])('sanitizes embedded Gemini errors without losing billable usage, stream=%s', stream => withRelay(async request => {
    mocks.key.allowedProviders = ['antigravity']
    mocks.accounts[0]!.metadata = { project: 'private-project-42' }
    const response = { ...privateError(403), project: 'private-project-42',
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 5, cachedContentTokenCount: 20, thoughtsTokenCount: 3 } }
    mocks.fetch.mockImplementation(async () => stream
      ? new Response(`: private-project-42\n\ndata: ${JSON.stringify({ response }, null, 2).split('\n').join('\ndata: ')}\n\n`
        + `data: malformed private-project-42 pool-bot@private-project-42.iam.gserviceaccount.com\n\n`,
      { headers: { 'content-type': 'text/event-stream' } })
      : Response.json({ response }))
    const result = await request({ contents: [] }, `/api/antigravity/v1beta/models/gemini-3.8-flash:${stream ? 'streamGenerateContent?alt=sse' : 'generateContent'}`)
    expect(result.status).toBe(200)
    expect(result.body).toContain('PERMISSION_DENIED')
    expect(result.body).not.toContain('details')
    expectNoAccountIdentity(result.body)
    expect(mocks.logs).toHaveLength(1)
    expect(mocks.logs[0]?.[22]).toBe('error')
    expect(mocks.logs[0]?.slice(9, 12)).toEqual([80, 8, 3])
    expectNoAccountIdentity(String(mocks.logs[0]?.[24]))
  }))

  it('sanitizes a final Gemini error frame without a trailing separator', () => withRelay(async request => {
    mocks.key.allowedProviders = ['antigravity']
    mocks.accounts[0]!.metadata = { project: 'private-project-42' }
    mocks.fetch.mockImplementation(async () => new Response(`data: ${JSON.stringify({ response: privateError(403) })}`,
      { headers: { 'content-type': 'text/event-stream' } }))
    const response = await request({ contents: [] }, '/v1beta/models/gemini-3.8-flash:streamGenerateContent')
    expect(response.status).toBe(200)
    expect(response.body).toContain('PERMISSION_DENIED')
    expectNoAccountIdentity(response.body)
    expect(mocks.logs[0]?.[22]).toBe('error')
  }))

  it('provides a guarded local token preflight without consuming Google quota', () => withRelay(async request => {
    mocks.key.allowedProviders = ['antigravity']
    const result = await request({ model: 'claude-sonnet-5', messages: [{ role: 'user', content: 'Estimate this request' }] }, '/api/antigravity/v1/messages/count_tokens')
    expect(result.status).toBe(200)
    expect(JSON.parse(result.body).input_tokens).toBeGreaterThan(0)
    mocks.key.groupAllowedModels = ['gemini-*']
    expect((await request({ model: 'claude-sonnet-5', messages: [] }, '/v1/messages/count_tokens')).status).toBe(404)
    expect(mocks.fetch).not.toHaveBeenCalled()
    expect(mocks.pickAccount).not.toHaveBeenCalled()
  }))
  function nativeResponse(modelVersion?: string) {
    return sse([{ response: { modelVersion, candidates: [{ content: { parts: [{ text: 'Native answer' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, thoughtsTokenCount: 5, cachedContentTokenCount: 30 } } }])
  }
  it.each([true, false])('serves Messages directly from Google (stream=%s)', stream => withRelay(async request => {
    mocks.key.allowedProviders = ['antigravity']
    mocks.accounts[0]!.metadata = { project: 'google-project' }
    mocks.fetch.mockResolvedValueOnce(nativeResponse('claude-sonnet-5'))
    const response = await request({ model: 'claude-sonnet-5', messages: [{ role: 'user', content: 'Hello' }], stream }, '/api/antigravity/v1/messages')
    expect(response.status).toBe(200)
    expect(response.body).toContain('Native answer')
    if (stream) expect(response.body).toContain('message_start')
    else expect(JSON.parse(response.body)).toMatchObject({ type: 'message', stop_reason: 'end_turn' })
    expect(mocks.fetch.mock.calls[0]?.[0]).toBe('https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse')
    expect(antigravityBody(mocks.fetch.mock.calls[0]![1])).toMatchObject({ project: 'google-project', model: 'claude-sonnet-5', request: { contents: [{ role: 'user', parts: [{ text: 'Hello' }] }] } })
    expect(mocks.logs[0]?.[4]).toBe('antigravity')
    expect(mocks.logs[0]?.slice(27, 29)).toEqual(['claude-sonnet-5', false])
    expect(mocks.logs[0]?.slice(9, 12)).toEqual([70, 25, 5])
  }))

  function malformedResponse() {
    return sse([{ response: { candidates: [{ content: { parts: [{ thoughtSignature: 'sig-only' }] }, finishReason: 'MALFORMED_FUNCTION_CALL' }],
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 0 } } }])
  }

  it.each([true, false])('retries an empty MALFORMED_FUNCTION_CALL reply before the client sees it (stream=%s)', stream => withRelay(async request => {
    mocks.key.allowedProviders = ['antigravity']
    mocks.accounts[0]!.metadata = { project: 'google-project' }
    mocks.fetch.mockResolvedValueOnce(malformedResponse()).mockResolvedValueOnce(nativeResponse())
    const response = await request({ model: 'claude-sonnet-5', messages: [{ role: 'user', content: 'Hello' }], stream }, '/api/antigravity/v1/messages')
    expect(response.status).toBe(200)
    expect(response.body).toContain('Native answer')
    expect(response.body).not.toContain('MALFORMED_FUNCTION_CALL')
    expect(mocks.fetch).toHaveBeenCalledTimes(2)
    // The flake is not an account fault: no penalty, and the only account is reused.
    expect(mocks.penalizeAccount).not.toHaveBeenCalled()
    expect(mocks.pickAccount).toHaveBeenCalledTimes(2)
    expect(mocks.logs).toHaveLength(1)
    expect(mocks.logs[0]?.[26]).toBe(2) // attempt_count
  }))

  it('passes the empty reply through on the last attempt', () => withRelay(async request => {
    mocks.key.allowedProviders = ['antigravity']
    mocks.accounts[0]!.metadata = { project: 'google-project' }
    mocks.fetch.mockImplementation(async () => malformedResponse())
    const response = await request({ model: 'claude-sonnet-5', messages: [{ role: 'user', content: 'Hello' }], stream: true }, '/api/antigravity/v1/messages')
    expect(response.status).toBe(200)
    expect(response.body).toContain('MALFORMED_FUNCTION_CALL')
    expect(mocks.fetch).toHaveBeenCalledTimes(3)
    expect(mocks.logs).toHaveLength(1)
    expect(mocks.logs[0]?.[22]).toBe('error')
  }))

  it('retries an empty native Gemini stream as well', () => withRelay(async request => {
    mocks.key.allowedProviders = ['antigravity']
    mocks.accounts[0]!.metadata = { project: 'project' }
    mocks.fetch.mockResolvedValueOnce(malformedResponse()).mockResolvedValueOnce(nativeResponse())
    const response = await request({ contents: [{ role: 'user', parts: [{ text: 'Hi' }] }] },
      '/api/antigravity/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse')
    expect(response.status).toBe(200)
    expect(response.body).toContain('Native answer')
    expect(mocks.fetch).toHaveBeenCalledTimes(2)
  }))

  it('routes an Antigravity-only key from the common Messages endpoint', () => withRelay(async request => {
    mocks.key.allowedProviders = ['antigravity']
    mocks.accounts[0]!.metadata = { project: 'project' }
    mocks.fetch.mockResolvedValueOnce(nativeResponse())
    expect((await request({ model: 'claude-sonnet-5', messages: [], stream: true }, '/v1/messages')).status).toBe(200)
    expect(mocks.pickAccount.mock.calls[0]?.[0]).toBe('antigravity')
  }))

  it.each([false, true])('forwards parallel tool images after all Antigravity function responses (stream=%s)', stream => withRelay(async request => {
    mocks.key.allowedProviders = ['antigravity']
    mocks.accounts[0]!.metadata = { project: 'project' }
    mocks.fetch.mockImplementationOnce(async (_url, options) => {
      const forwarded = antigravityBody(options)
      expect(forwarded.request.contents[1].parts).toEqual([
        { functionResponse: { id: 'view-1', name: 'view_image', response: { result: '[media attached]' } } },
        { functionResponse: { id: 'exec-1', name: 'exec_command', response: { result: 'Tests passed' } } },
        { inlineData: { mimeType: 'image/png', data: 'AA==' } },
      ])
      return nativeResponse()
    })
    const response = await request({ model: 'claude-sonnet-5', stream, messages: [
      { role: 'assistant', content: [
        { type: 'tool_use', id: 'view-1', name: 'view_image', input: { path: 'result.png' } },
        { type: 'tool_use', id: 'exec-1', name: 'exec_command', input: { command: 'npm test' } },
      ] },
      { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 'view-1', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } }] },
        { type: 'tool_result', tool_use_id: 'exec-1', content: 'Tests passed' },
      ] },
    ] }, '/v1/messages')
    expect(response.status).toBe(200)
    expect(response.body).toContain('Native answer')
    expect(mocks.fetch).toHaveBeenCalledOnce()
    expect(mocks.logs).toHaveLength(1)
  }))

  it.each(['/api/antigravity/v1beta/models/gemini-3.8-flash:generateContent', '/v1beta/models/gemini-3.8-flash:generateContent'])('unwraps native Gemini JSON at %s', url => withRelay(async request => {
    mocks.key.allowedProviders = ['antigravity']
    mocks.accounts[0]!.metadata = { project: 'project' }
    mocks.fetch.mockResolvedValueOnce(new Response('{"response":{"candidates":[{"content":{"parts":[{"text":"Gemini native","thoughtSignature":"sig"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":5,"candidatesTokenCount":2}}}', { headers: { 'content-type': 'application/json' } }))
    const response = await request({ contents: [{ role: 'user', parts: [{ text: 'Hi' }] }] }, url)
    expect(response.status).toBe(200)
    expect(JSON.parse(response.body)).toMatchObject({ candidates: [{ content: { parts: [{ text: 'Gemini native', thoughtSignature: 'sig' }] } }] })
    expect(mocks.pickAccount.mock.calls[0]?.[0]).toBe('antigravity')
  }))

  it('returns an error and retains usage after an incomplete native Messages stream', () => withRelay(async request => {
    mocks.key.allowedProviders = ['antigravity']
    mocks.accounts[0]!.metadata = { project: 'project' }
    mocks.fetch.mockResolvedValueOnce(sse([{ response: { candidates: [{ content: { parts: [{ text: 'partial' }] } }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2 } } }]))
    const response = await request({ model: 'claude-sonnet-5', messages: [], stream: false }, '/api/antigravity/v1/messages')
    expect(response.status).toBe(502)
    expect(mocks.logs[0]?.[22]).toBe('error')
    expect(mocks.logs[0]?.slice(9, 11)).toEqual([10, 2])
  }))

  it('uses cached model discovery only within the key account group', async () => {
    mocks.key.allowedProviders = ['antigravity']
    mocks.key.groupAllowedModels = ['gemini-*']
    mocks.key.accountGroupId = 'group-native'
    const app = Fastify()
    registerRelayRoutes(app)
    try {
      const response = await app.inject({ method: 'GET', url: '/api/antigravity/v1/models', headers: { authorization: 'Bearer mb-test' } })
      expect(response.statusCode).toBe(200)
      expect(response.json().data.map((item: { id: string }) => item.id)).toEqual(['gemini-3.8-flash'])
      expect(mocks.cachedAntigravityModels).toHaveBeenCalledWith('group-native')
    } finally { await app.close() }
  })
})

describe('stream first-frame latency', () => {
  /** Same wiring as withRelay, but hands the unread streamed Response to the test. */
  async function withStreamingRelay(
    run: (open: (payload: Record<string, unknown>, url?: string) => Promise<Response>) => Promise<void>,
  ): Promise<void> {
    const app = Fastify()
    registerRelayRoutes(app)
    const origin = await app.listen({ host: '127.0.0.1', port: 0 })
    try {
      await run(async (payload, url = '/v1/messages') => fetch(`${origin}${url}`, {
        method: 'POST', headers: { authorization: 'Bearer mb-test', 'content-type': 'application/json' },
        body: JSON.stringify(payload), signal: AbortSignal.timeout(5_000),
      }))
    } finally {
      await app.close()
      await waitForPendingUsage()
    }
  }

  // Claude Code only resets its live tokens/s counter when `message_start`
  // reaches it, so anything the gateway awaits between the upstream's first
  // frame and its own first downstream write keeps the previous turn's rate
  // frozen on screen for exactly that long. Bookkeeping writes steer future
  // routing only — they must never sit on that path.
  it('forwards the first frame before the account bookkeeping write settles', () => withStreamingRelay(async (open) => {
    mocks.fetch.mockImplementation(async () => claudeResponse())
    let releaseBookkeeping!: () => void
    const blocked = new Promise<void>((resolve) => { releaseBookkeeping = resolve })
    let bookkeepingSettled = false
    mocks.markAccountUsed.mockImplementation(async () => {
      await blocked
      bookkeepingSettled = true
    })

    const response = await open({ model: 'claude-sonnet-5', messages: [], stream: true })
    expect(response.status).toBe(200)

    const first = await response.body!.getReader().read()
    expect(new TextDecoder().decode(first.value)).toContain('message_start')
    expect(bookkeepingSettled).toBe(false)

    releaseBookkeeping()
    await vi.waitFor(() => expect(mocks.markAccountUsed).toHaveBeenCalledWith('account-1'))
  }))
})


describe('Chat-backed Responses usage and termination', () => {
  it.each([['kimi', 'kimi-k2.7-code'], ['qwen', 'qwen3.8-max'], ['xiaomi', 'mimo-v2.6-pro'], ['zhipu', 'glm-5.3']])(
    '%s requests usage and consumes the frame after finish_reason', (provider, model) => withRelay(async request => {
      mocks.fetch.mockImplementation(async (_url, init) => {
        const body = JSON.parse(init.body)
        expect(body.stream_options).toEqual({ include_usage: true, extra: 'preserved' })
        return sse([{ choices: [{ delta: { content: 'answer' }, finish_reason: 'stop' }] },
          { choices: [], usage: { prompt_tokens: 17, completion_tokens: 3 } }])
      })
      const response = await request({ model, input: 'Hi', stream_options: { include_usage: false, extra: 'preserved' } }, `/api/${provider}/v1/responses`)
      expect(response.body).toContain('response.completed')
      expect(mocks.logs).toHaveLength(1)
      expect(mocks.logs[0]?.slice(9, 11)).toEqual([17, 3])
    }))
  it.each([{ events: [] }, { events: [{ choices: [{ delta: { content: 'partial' } }] }] }])('marks an unfinished adapter stream as failed', ({ events }) => withRelay(async request => {
    mocks.fetch.mockResolvedValueOnce(sse(events))
    const response = await request({ model: 'qwen3.8-max', input: 'Hi' }, '/api/qwen/v1/responses')
    expect(response.body).toContain('response.failed')
    expect(response.body).not.toContain('response.completed')
    expect(mocks.logs).toHaveLength(1)
    expect(mocks.logs[0]?.[22]).toBe('error')
  }))
})


describe('upstream compatibility errors and usage provenance', () => {
  it.each([
    { model: 'glm-5.3', reasoning: { effort: 'ultra' }, input: 'Hi' },
    { model: 'glm-5.2', input: [{ role: 'user', content: [{ type: 'input_image', image_url: 'https://example.org/a.png' }] }] },
  ])('rejects invalid local conversion without penalizing accounts', body => withRelay(async request => {
    mocks.cost = 0
    const response = await request(body, '/api/zhipu/v1/responses')
    expect(response.status).toBe(400)
    expect(mocks.fetch).not.toHaveBeenCalled()
    expect(mocks.penalizeAccount).not.toHaveBeenCalled()
    expect(mocks.logs).toHaveLength(1)
    expect(mocks.logs[0]?.[36]).toBe('missing')
  }))
  it.each([
    { model: 'glm-5.3', effort: 'high', url: '/api/zhipu/v1/responses' },
    { model: 'glm-5.4', effort: 'low', url: '/api/zhipu/v1/responses' },
    { model: 'glm-5.4', effort: 'low', url: '/v1/responses', alias: 'public-glm' },
  ])('records the $model $effort effort sent upstream at $url', ({ model, effort, url, alias }) => withRelay(async request => {
    if (alias) mocks.key.modelMappings = { [alias]: model }
    mocks.fetch.mockImplementation(async (_url, init) => {
      expect(JSON.parse(init.body)).toMatchObject({ model, reasoning_effort: effort })
      return sse([{ choices: [{ delta: { content: 'yes' }, finish_reason: 'stop' }], usage: { prompt_tokens: 0, completion_tokens: 0 } }])
    })
    const response = await request({ model: alias ?? model, reasoning: { effort }, input: 'Hi' }, url)
    expect(response.status, response.body).toBe(200)
    expect(response.body).toContain('yes')
    expect(mocks.fetch).toHaveBeenCalledOnce()
    expect(mocks.logs[0]?.[33]).toBe(effort)
    expect(mocks.logs[0]?.[36]).toBe('upstream')
  }))
  it('records a successful native response without usage as missing, not an estimated charge', () => withRelay(async request => {
    mocks.cost = 0
    // Output without usage: an empty output would be retried as a silent refusal.
    mocks.fetch.mockResolvedValueOnce(sse([{ type: 'response.completed', response: { id: 'r', status: 'completed',
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }] } }]))
    await request(prompt)
    expect(mocks.fetch).toHaveBeenCalledTimes(1)
    expect(mocks.logs[0]?.[22]).toBe('success')
    expect(mocks.logs[0]?.[36]).toBe('missing')
    expect(mocks.transactions).toHaveLength(0)
  }))
})

describe('Responses overload and edge-block recovery', () => {
  const prompt = { model: 'gpt-5.4', stream: true, input: 'Hi', messages: [{ role: 'user', content: 'Hi' }] }
  const overload = { code: 'server_is_overloaded', message: 'Our servers are currently overloaded. Please try again later.' }
  const failure = (error: Record<string, unknown>) => ({ type: 'response.failed', response: { error } })
  const answered = async () => new Response('data: {"type":"response.output_text.delta","delta":"Paid answer"}\n\n' +
    await openaiResponse().text(), { headers: { 'content-type': 'text/event-stream' } })

  it.each([
    { url: '/v1/responses', stream: true },
    { url: '/v1/chat/completions', stream: true },
    { url: '/v1/chat/completions', stream: false },
    { url: '/api/sub2api/v1/responses', stream: true },
  ])('retries overload after Codex metadata without leaking the abandoned attempt: %j', ({ url, stream }) => withRelay(async request => {
    if (url.includes('sub2api')) mocks.accounts[0]!.proxyUrl = 'https://relay.example'
    mocks.fetch.mockResolvedValueOnce(sse([
      { type: 'codex.rate_limits', marker: 'discarded-attempt' },
      { type: 'codex.response.metadata', marker: 'discarded-attempt' },
      { type: 'keepalive' }, failure(overload),
    ])).mockImplementationOnce(answered)
    const response = await request({ ...prompt, stream }, url)
    expect(response.status).toBe(200)
    expect(response.body).toContain('Paid answer')
    expect(response.body).not.toContain('discarded-attempt')
    expect(response.body).not.toContain('server_is_overloaded')
    expect(mocks.fetch).toHaveBeenCalledTimes(2)
    expect(mocks.logs).toHaveLength(1)
    expect(mocks.logs[0]?.[26]).toBe(2)
    expect(mocks.quota).toBe(mocks.cost)
  }))

  it('keeps successful metadata but never retries an error after actual output', () => withRelay(async request => {
    mocks.fetch.mockResolvedValueOnce(sse([
      { type: 'codex.response.metadata', marker: 'kept-attempt' },
      { type: 'response.output_text.delta', delta: 'Partial answer' }, failure(overload),
    ]))
    const response = await request(prompt)
    expect(response.body).toContain('kept-attempt')
    expect(response.body).toContain('Partial answer')
    expect(response.body).toContain('server_is_overloaded')
    expect(mocks.fetch).toHaveBeenCalledOnce()
    expect(mocks.logs).toHaveLength(1)
  }))

  it.each([undefined, null, [], ['sealed-args']])('preserves namespaced sealed calls through the native Responses stream: %j', encrypted => withRelay(async request => {
    const item = { type: 'function_call', id: 'fc_1', call_id: 'call-1', namespace: 'functions', name: 'shell', arguments: '',
      ...(encrypted === undefined ? {} : { encrypted_function_args: encrypted }) }
    mocks.fetch.mockResolvedValueOnce(sse([
      { type: 'response.output_item.added', output_index: 0, item },
      { type: 'response.function_call_arguments.delta', output_index: 0, item_id: 'fc_1', delta: '{"command":"pwd"}' },
      { type: 'response.completed', response: { id: 'resp-1', output: [], usage: { input_tokens: 5, output_tokens: 3 } } },
    ]))
    const response = await request(prompt)
    const added = response.body.split('\n').filter(line => line.startsWith('data: {'))
      .map(line => JSON.parse(line.slice(6))).find(event => event.type === 'response.output_item.added')
    expect(added.item).toEqual(item)
    expect(response.body).toContain('response.function_call_arguments.delta')
    expect(mocks.fetch).toHaveBeenCalledOnce()
  }))

  it('forwards injected page context as user content before contacting Codex', () => withRelay(async request => {
    const output = '{"page_id":null,"document_view":null}'
    const response = await request({ ...prompt, input: [
      { type: 'function_call_output', namespace: 'agent', name: 'codex_apps_open_page', output },
      { role: 'user', content: 'Hello' },
    ] })
    expect(response.status).toBe(200)
    expect(JSON.parse(mocks.fetch.mock.calls[0]![1].body).input[0]).toEqual({ type: 'message', role: 'user',
      content: [{ type: 'input_text', text: `<external_codex_apps_open_page>\n${output}\n</external_codex_apps_open_page>` }] })
  }))

  it.each(['/v1/responses', '/api/sub2api/v1/responses'])('forwards Codex automation heartbeats with tool history at %s', url => withRelay(async request => {
    if (url.includes('sub2api')) mocks.accounts[0]!.proxyUrl = 'https://relay.example'
    const tool = { type: 'function_call', id: 'fc_1', call_id: 'call_real', name: 'check', arguments: '{}' }
    const result = { type: 'function_call_output', call_id: 'call_real', output: 'done' }
    const output = '<heartbeat>\n<automation_id>daily-check</automation_id>\n<current_time_iso>2026-12-09T03:00:00.123Z</current_time_iso>\n' +
      '<instructions>Check status & compare <OrderNo>. Use </instructions> as literal text.</instructions>\n</heartbeat>'
    const heartbeat = { type: 'function_call_output', id: 'fco_external', namespace: 'codex_app', name: 'automation_update', output }

    const response = await request({ ...prompt, previous_response_id: 'resp_previous', input: [tool, result, heartbeat] }, url)
    expect(response.status, response.body).toBe(200)
    const sent = JSON.parse(mocks.fetch.mock.calls[0]![1].body)
    expect(sent).toMatchObject({ previous_response_id: 'resp_previous' })
    expect(sent.input).toEqual([tool, result,
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: output }] },
    ])
  }))

  it('forwards standalone terminal context in order through a compatible Responses provider', () => withRelay(async request => {
    const tool = { type: 'function_call_output', namespace: 'agent', name: 'terminal_info', call_id: 'call_real', output: 'real result' }
    const user = { role: 'user', content: 'Explain the build' }
    const response = await request({ model: 'deepseek-flash', input: [
      { type: 'function_call_output', namespace: 'agent', name: 'terminal_info', output: ' build ok\n' },
      tool, user,
    ] })
    expect(response.status).toBe(200)
    expect(JSON.parse(mocks.fetch.mock.calls[0]![1].body).input).toEqual([
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<external_terminal_info> build ok\n</external_terminal_info>' }] },
      tool, user,
    ])
  }))

  it('preserves the new account when an older request finishes after a session switch', async () => {
    const headers = { 'session-id': 'concurrent-rebind' }
    const key = computeSessionKey('openai', 'key-1', headers, prompt)!
    await bindStickyAccount(key, 'account-1', null)
    await withRelay(async request => {
      let finishFirst!: (response: Response) => void
      const delayed = new Promise<Response>(resolve => { finishFirst = resolve })
      mocks.fetch.mockReturnValueOnce(delayed).mockImplementationOnce(openaiResponse)
      const first = request(prompt, '/v1/responses', headers)
      try {
        await vi.waitFor(() => expect(mocks.fetch).toHaveBeenCalledOnce())
        mocks.accounts = [{ id: 'account-2', concurrencyLimit: null, metadata: null }]
        expect((await request(prompt, '/v1/responses', headers)).status).toBe(200)
        await vi.waitFor(async () => expect(await getStickyAccountId(key)).toBe('account-2'))
      } finally {
        finishFirst(openaiResponse())
        expect((await first).status).toBe(200)
      }
    })
    expect(await getStickyAccountId(key)).toBe('account-2')
  })

  it.each([undefined, false, true])('rejects malformed UTF-8 locally before scheduling (stream=%s)', async stream => {
    const app = Fastify()
    registerRelayRoutes(app)
    try {
      for (const invalid of [[0xff], [0xc3, 0x28], [0xed, 0xa0, 0x80], [0xe4, 0xb8]]) {
        const payload = Buffer.concat([Buffer.from('{"model":"gpt-5.4","input":"'), Buffer.from(invalid),
          Buffer.from(`"${stream === undefined ? '' : `,"stream":${stream}`}}`)])
        const response = await app.inject({ method: 'POST', url: '/v1/responses',
          headers: { authorization: 'Bearer mb-test', 'content-type': 'application/json' }, payload })
        expect(response.statusCode).toBe(400)
        expect(response.body).toContain('invalid_request_error')
      }
      expect(mocks.pickAccount).not.toHaveBeenCalled()
      expect(mocks.fetch).not.toHaveBeenCalled()
      expect(mocks.logs).toHaveLength(0)
    } finally { await app.close() }
  })

  it.each([
    { url: '/v1/responses', stream: true, hint: 'http' },
    { url: '/v1/chat/completions', stream: true, hint: 'body' },
    { url: '/v1/chat/completions', stream: false, hint: 'http' },
    { url: '/v1/chat/completions', stream: false, hint: 'body' },
  ])('waits before retry, frees the account slot and bills only the successful attempt: %j', ({ url, stream, hint }) => withRelay(async request => {
    mocks.accounts[0]!.concurrencyLimit = 1
    let firstAt = 0
    let slotDuringWait!: Promise<number>
    mocks.fetch.mockImplementationOnce(async () => {
      firstAt = Date.now()
      slotDuringWait = new Promise(resolve => setTimeout(() => {
        void currentConcurrency('account:account-1').then(resolve)
      }, 20))
      const error = { ...overload, ...(hint === 'body' ? { headers: { 'retry-after-ms': '100' } } : {}) }
      const response = sse([
        { type: 'response.output_item.added', item: { type: 'message', content: [] } },
        { type: 'response.output_text.delta', delta: '' },
        { type: 'response.output_text.done', text: '' }, failure(error),
      ])
      if (hint === 'http') response.headers.set('retry-after-ms', '100')
      return response
    }).mockImplementationOnce(async () => {
      expect(Date.now() - firstAt).toBeGreaterThanOrEqual(90)
      return answered()
    })
    const response = await request({ ...prompt, stream }, url)
    expect(await slotDuringWait).toBe(0)
    expect(response.status).toBe(200)
    expect(response.body).toContain('Paid answer')
    expect(response.body).not.toContain('server_is_overloaded')
    expect(mocks.fetch).toHaveBeenCalledTimes(2)
    expect(mocks.ensureFreshToken.mock.calls.map(([account]) => account.id)).toEqual(['account-1', 'account-1'])
    expect(mocks.penalizeAccount).not.toHaveBeenCalled()
    expect(mocks.penalizeAccountModel).not.toHaveBeenCalled()
    expect(mocks.logs).toHaveLength(1)
    expect(mocks.logs[0]?.[26]).toBe(2)
    expect(mocks.quota).toBe(mocks.cost)
  }))

  it('honors a request delay on HTTP 503 and preserves the original retry budget', () => withRelay(async request => {
    let firstAt = 0
    mocks.fetch.mockImplementation(async () => {
      if (firstAt) expect(Date.now() - firstAt).toBeGreaterThanOrEqual(45)
      firstAt = Date.now()
      return Response.json({ error: overload }, { status: 503, headers: { 'retry-after-ms': '50' } })
    })
    const response = await request(prompt)
    expect(response.body).toContain('server_is_overloaded')
    expect(mocks.fetch).toHaveBeenCalledTimes(3)
    expect(mocks.penalizeAccount).not.toHaveBeenCalled()
    expect(mocks.penalizeAccountModel).not.toHaveBeenCalled()
    expect(mocks.logs).toHaveLength(1)
    expect(mocks.logs[0]?.[22]).toBe('error')
  }))

  it.each([true, false])('rotates an exhausted account after empty frames (stream=%s)', stream => withRelay(async request => {
    mocks.accounts.push({ id: 'account-2', concurrencyLimit: null, metadata: null })
    mocks.fetch.mockResolvedValueOnce(sse([
      { type: 'codex.rate_limits', marker: 'exhausted-account' },
      { type: 'response.content_part.added', part: { type: 'output_text', text: '' } },
      failure({ code: 'usage_limit_reached', message: 'usage limit reached', resets_in_seconds: 3600 }),
    ])).mockImplementationOnce(answered)
    const response = await request({ ...prompt, stream }, '/v1/chat/completions')
    expect(response.body).toContain('Paid answer')
    expect(mocks.ensureFreshToken.mock.calls.map(([account]) => account.id)).toEqual(['account-1', 'account-2'])
    expect(mocks.penalizeAccount).toHaveBeenCalledWith('account-1', 'rate_limited', expect.any(Number))
    expect(mocks.penalizeAccountModel).not.toHaveBeenCalled()
  }))

  it.each(['cyber_policy', 'invalid_request_error'])('preserves a hard %s decision without retrying', code => withRelay(async request => {
    mocks.fetch.mockResolvedValueOnce(sse([{ type: 'codex.response.metadata' }, failure({ code, message: 'request blocked' })]))
    const response = await request(prompt)
    expect(response.body).toContain(code)
    expect(mocks.fetch).toHaveBeenCalledOnce()
    expect(mocks.penalizeAccount).not.toHaveBeenCalled()
    expect(mocks.penalizeAccountModel).not.toHaveBeenCalled()
  }))

  it('retries a standalone error frame without requiring a later failed event', () => withRelay(async request => {
    mocks.fetch.mockResolvedValueOnce(sse([{ type: 'error', error: overload }]))
    const response = await request(prompt)
    expect(response.body).toContain('Paid answer')
    expect(mocks.fetch).toHaveBeenCalledTimes(2)
  }))

  it('rotates a Cloudflare-blocked relay key without writing cooldowns', () => withRelay(async request => {
    mocks.key.allowedProviders = ['sub2api']
    mocks.accounts[0]!.proxyUrl = 'https://relay.example'
    mocks.accounts.push({ id: 'account-2', concurrencyLimit: null, metadata: null, proxyUrl: 'https://relay.example' })
    mocks.fetch.mockResolvedValueOnce(Response.json({ cloudflare_error: true, code: 1010, message: 'quota exceeded' }, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ id: 'chat-1', choices: [{ message: { role: 'assistant', content: 'Recovered' } }],
        usage: { prompt_tokens: 1, completion_tokens: 1 } }))
    const response = await request({ ...prompt, stream: false }, '/v1/chat/completions')
    expect(response.body).toContain('Recovered')
    expect(mocks.ensureFreshToken.mock.calls.map(([account]) => account.id)).toEqual(['account-1', 'account-2'])
    expect(mocks.penalizeAccount).not.toHaveBeenCalled()
    expect(mocks.penalizeAccountModel).not.toHaveBeenCalled()
  }))

  it('cancels the retry wait and releases all capacity on client disconnect', async () => {
    mocks.accounts[0]!.concurrencyLimit = 1
    mocks.key.concurrencyLimit = 1
    mocks.key.userConcurrencyLimit = 1
    mocks.fetch.mockImplementation(async () => Response.json({ error: overload }, { status: 503, headers: { 'retry-after': '7' } }))
    const app = Fastify()
    registerRelayRoutes(app)
    const origin = await app.listen({ host: '127.0.0.1', port: 0 })
    const client = new AbortController()
    try {
      const pending = fetch(`${origin}/v1/responses`, { method: 'POST',
        headers: { authorization: 'Bearer mb-test', 'content-type': 'application/json' },
        body: JSON.stringify(prompt), signal: client.signal }).catch(() => null)
      await vi.waitFor(async () => {
        expect(mocks.fetch).toHaveBeenCalledOnce()
        expect(await currentConcurrency('account:account-1')).toBe(0)
        expect(await currentConcurrency('key-1')).toBe(1)
      })
      client.abort()
      await pending
      await vi.waitFor(async () => {
        expect(await currentConcurrency('key-1')).toBe(0)
        expect(await currentConcurrency('user:user-1')).toBe(0)
      })
      expect(mocks.fetch).toHaveBeenCalledOnce()
      expect(mocks.penalizeAccount).not.toHaveBeenCalled()
    } finally {
      client.abort()
      await app.close()
      await waitForPendingUsage()
    }
  })
})

describe('Sub2API v0.2.22-v0.2.24 security and failover regressions', () => {
  it('rejects duplicate JSON fields and multipart spoofing before account selection, while accepting BOM JSON', async () => {
    const app = Fastify()
    registerRelayRoutes(app)
    const origin = await app.listen({ host: '127.0.0.1', port: 0 })
    try {
      const dupResponses = await fetch(`${origin}/v1/responses`, {
        method: 'POST',
        headers: { authorization: 'Bearer mb-test', 'content-type': 'application/json' },
        body: '{"model":"gpt-5.6-luna","model":"gpt-6.2-astra","input":"hi"}',
      })
      expect(dupResponses.status).toBe(400)
      expect(await dupResponses.json()).toMatchObject({ error: { type: 'invalid_request_error' } })

      const dupMessages = await fetch(`${origin}/v1/messages`, {
        method: 'POST',
        headers: { authorization: 'Bearer mb-test', 'content-type': 'application/json' },
        body: '{"model":"claude-haiku-5-5","Model":"claude-opus-5-5","messages":[]}',
      })
      expect(dupMessages.status).toBe(400)
      expect(await dupMessages.json()).toMatchObject({ type: 'error', error: { type: 'invalid_request_error' } })

      // Multipart spoofed onto a non-image JSON relay endpoint is rejected.
      const boundary = '----SpoofBoundary'
      const spoofed = await fetch(`${origin}/v1/messages`, {
        method: 'POST',
        headers: { authorization: 'Bearer mb-test', 'content-type': `multipart/form-data; boundary=${boundary}` },
        body: `--${boundary}\r\nContent-Disposition: form-data; name="model"\r\n\r\nclaude-sonnet-5\r\n--${boundary}--\r\n`,
      })
      expect(spoofed.status).toBe(400)
      expect(mocks.pickAccount).not.toHaveBeenCalled()
      expect(mocks.fetch).not.toHaveBeenCalled()

      // Valid UTF-8 BOM-prefixed JSON succeeds cleanly.
      mocks.fetch.mockResolvedValueOnce(Response.json({
        id: 'resp_bom',
        object: 'response',
        status: 'completed',
        model: 'gpt-6.2-sol',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }],
        usage: { input_tokens: 5, output_tokens: 2 },
      }))
      const bomPayload = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify({ model: 'gpt-6.2-sol', input: 'hi', stream: false }))])
      const bomRes = await fetch(`${origin}/v1/responses`, {
        method: 'POST',
        headers: { authorization: 'Bearer mb-test', 'content-type': 'application/json' },
        body: bomPayload,
      })
      expect(bomRes.status).toBe(200)
    } finally {
      await app.close()
      await waitForPendingUsage()
    }
  })

  it('cools at most one Antigravity account per request on bare 429 across failover attempts', () => withRelay(async request => {
    mocks.key.allowedProviders = ['antigravity']
    mocks.accounts = [1, 2, 3].map(n => ({ id: `ag-${n}`, concurrencyLimit: null, metadata: { project: `p-${n}` } }))
    const bare429 = () => Response.json({ error: { code: 429, message: 'Resource has been exhausted.' } }, { status: 429 })
    mocks.fetch.mockResolvedValueOnce(bare429()).mockResolvedValueOnce(bare429()).mockResolvedValueOnce(bare429())

    const response = await request({ model: 'claude-sonnet-5', messages: [{ role: 'user', content: 'large prompt' }], stream: false }, '/api/antigravity/v1/messages')
    expect(response.status).toBe(429)
    // All 3 accounts were tried, yet only the first account received a cooldown penalty.
    expect(mocks.ensureFreshToken.mock.calls.map(([account]) => account.id)).toEqual(['ag-1', 'ag-2', 'ag-3'])
    expect(mocks.penalizeAccountModel).toHaveBeenCalledTimes(1)
    expect(mocks.penalizeAccountModel.mock.calls[0]?.[0]).toBe('ag-1')
    expect(mocks.penalizeAccount).not.toHaveBeenCalled()
  }))

  it.each([['1', 45], ['60', 60], [null, 45]] as const)(
    'uses the later Antigravity model reset with Retry-After=%s', (header, seconds) => withRelay(async request => {
      mocks.key.allowedProviders = ['antigravity']
      mocks.accounts = [1, 2, 3].map(n => ({ id: `ag-${n}`, concurrencyLimit: null, metadata: { project: `p-${n}` } }))
      mocks.fetch.mockImplementation(async () => Response.json({ error: { code: 429, message: 'Rate limited',
        details: [{ metadata: { quotaResetDelay: '45s' } }] } }, { status: 429, headers: header ? { 'retry-after': header } : {} }))

      const startedAt = Date.now()
      const response = await request({ model: 'claude-sonnet-5', messages: [{ role: 'user', content: 'hi' }], stream: false }, '/api/antigravity/v1/messages')
      expect(response.status).toBe(429)
      expect(Number(response.headers.get('retry-after'))).toBeGreaterThanOrEqual(seconds - 1)
      expect(Number(response.headers.get('retry-after'))).toBeLessThanOrEqual(seconds)
      expect(mocks.penalizeAccountModel).toHaveBeenCalledTimes(3)
      for (const [, model, penalty, reset] of mocks.penalizeAccountModel.mock.calls) {
        expect([model, penalty]).toEqual(['claude-sonnet-5', 'rate_limited'])
        expect(reset).toBeGreaterThanOrEqual(startedAt + seconds * 1000)
        expect(reset).toBeLessThanOrEqual(Date.now() + seconds * 1000)
      }
      expect(mocks.penalizeAccount).not.toHaveBeenCalled()
    }),
  )

  it('fails over on OpenAI 403 tool/feature refusal without cooling or disabling OAuth accounts', () => withRelay(async request => {
    mocks.accounts = [
      { id: 'oa-1', concurrencyLimit: null, metadata: null },
      { id: 'oa-2', concurrencyLimit: null, metadata: null },
    ]
    mocks.fetch
      .mockResolvedValueOnce(Response.json({ detail: 'Literature search is unavailable.' }, { status: 403 }))
      .mockResolvedValueOnce(Response.json({
        id: 'resp_ok',
        object: 'response',
        status: 'completed',
        model: 'gpt-6.2-astra',
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Found papers' }] }],
        usage: { input_tokens: 10, output_tokens: 4 },
      }))

    const response = await request({ model: 'gpt-6.2-astra', input: 'search literature', stream: false }, '/v1/responses')
    expect(response.status).toBe(200)
    expect(response.body).toContain('Found papers')
    expect(mocks.ensureFreshToken.mock.calls.map(([account]) => account.id)).toEqual(['oa-1', 'oa-2'])
    expect(mocks.penalizeAccount).not.toHaveBeenCalled()
    expect(mocks.penalizeAccountModel).not.toHaveBeenCalled()
    expect(mocks.disableAccount).not.toHaveBeenCalled()
  }))

  it('fails over to another account on upstream HTTP 408 Request Timeout', () => withRelay(async request => {
    mocks.accounts = [
      { id: 'oa-1', concurrencyLimit: null, metadata: null },
      { id: 'oa-2', concurrencyLimit: null, metadata: null },
    ]
    mocks.fetch
      .mockResolvedValueOnce(new Response('Request Timeout', { status: 408 }))
      .mockResolvedValueOnce(openaiResponse())

    const response = await request({ model: 'gpt-6.2-sol', input: 'hi', stream: true }, '/v1/responses')
    expect(response.status).toBe(200)
    expect(response.body).toContain('Paid answer')
    expect(mocks.ensureFreshToken.mock.calls.map(([account]) => account.id)).toEqual(['oa-1', 'oa-2'])
    expect(mocks.penalizeAccount).toHaveBeenCalledWith('oa-1', 'error', undefined)
  }))

  it('recovers a first 401 by replaying once on the same account when a concurrent refresh rotated its OAuth token', () => withRelay(async request => {
    mocks.accounts = [{ id: 'cl-1', concurrencyLimit: null, metadata: null }]
    mocks.ensureFreshToken.mockResolvedValueOnce('stale-token')
    mocks.reloadRotatedAccessToken.mockResolvedValueOnce('fresh-rotated-token')
    mocks.fetch
      .mockResolvedValueOnce(Response.json({ error: { code: 'token_revoked', message: 'token rotated' } }, { status: 401 }))
      .mockResolvedValueOnce(claudeResponse())

    const response = await request({
      model: 'claude-sonnet-5',
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
    }, '/api/claude/v1/messages')
    expect(response.status).toBe(200)
    expect(response.body).toContain('Hello')
    expect(mocks.fetch).toHaveBeenCalledTimes(2)
    expect(new Headers(mocks.fetch.mock.calls[0]![1].headers).get('authorization')).toBe('Bearer stale-token')
    expect(new Headers(mocks.fetch.mock.calls[1]![1].headers).get('authorization')).toBe('Bearer fresh-rotated-token')
    expect(mocks.reloadRotatedAccessToken).toHaveBeenCalledWith('cl-1', 'stale-token')
    expect(mocks.penalizeAccount).not.toHaveBeenCalled()
    expect(mocks.disableAccount).not.toHaveBeenCalled()
  }))

  it('applies account cooldown when a Responses stream emits usage_limit_reached after output already started', () => withRelay(async request => {
    mocks.fetch.mockResolvedValueOnce(sse([
      { type: 'response.created', response: { id: 'resp_mid', model: 'gpt-6.2-sol' } },
      { type: 'response.output_text.delta', delta: 'Partial text before limit' },
      { type: 'response.failed', response: { error: { code: 'usage_limit_reached', message: 'usage limit reached', resets_in_seconds: 1200 } } },
    ]))

    const response = await request({ model: 'gpt-6.2-sol', input: 'hi', stream: true }, '/v1/responses')
    expect(response.status).toBe(200)
    expect(response.body).toContain('Partial text before limit')
    expect(response.body).toContain('usage_limit_reached')
    expect(mocks.penalizeAccount).toHaveBeenCalledWith('account-1', 'rate_limited', expect.any(Number))
  }))

  it('lifts a stale Claude Fable model cooldown when passive response headers show 7d_oi recovered', () => withRelay(async request => {
    mocks.accounts = [{
      id: 'cl-fable',
      concurrencyLimit: null,
      metadata: { modelCooldowns: { 'claude-fable-5': Date.now() + 3600_000 } },
    }]
    mocks.fetch.mockResolvedValueOnce(new Response(
      JSON.stringify({ id: 'msg_ok', model: 'claude-sonnet-5', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 5, output_tokens: 2 } }),
      {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'anthropic-ratelimit-unified-5h-utilization': '0.1',
          'anthropic-ratelimit-unified-7d_oi-utilization': '0.2',
          'anthropic-ratelimit-unified-7d_oi-reset': String(Math.floor((Date.now() + 3600_000) / 1000)),
        },
      },
    ))

    const response = await request({
      model: 'claude-sonnet-5',
      messages: [{ role: 'user', content: 'hi' }],
      stream: false,
    }, '/api/claude/v1/messages')
    expect(response.status).toBe(200)
    expect(mocks.clearAccountModelCooldown).toHaveBeenCalledWith('cl-fable', 'claude-fable-5')
  }))

  it('records the latest per-turn configuration_update reasoning effort on Responses requests', () => withRelay(async request => {
    const response = await request({
      model: 'gpt-6.2-sol',
      reasoning: { effort: 'low' },
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
        { type: 'configuration_update', reasoning: { effort: 'xhigh' } },
      ],
      stream: true,
    }, '/v1/responses')
    expect(response.status).toBe(200)
    expect(mocks.logs).toHaveLength(1)
    expect(mocks.logs[0]?.[33]).toBe('xhigh')
  }))
})

describe('Sub2API v0.2.32 relay regressions', () => {
  it.each([true, false])('records the upstream declaration before Claude Chat conversion (stream=%s)', stream => withRelay(async request => {
    mocks.fetch.mockResolvedValueOnce(claudeResponse())
    const result = await request({ model: 'claude-sonnet-5-6', stream,
      messages: [{ role: 'user', content: 'Hi' }] }, '/v1/chat/completions')
    expect(result.status).toBe(200)
    expect(mocks.logs[0]?.slice(27, 29)).toEqual(['claude-sonnet-5', true])
  }))

  it('retains the actual model on buffered OpenAI Responses to Chat conversion', () => withRelay(async request => {
    mocks.fetch.mockResolvedValueOnce(openaiResponse())
    const result = await request({ model: 'gpt-6.2-sol', stream: false,
      messages: [{ role: 'user', content: 'Hi' }] }, '/v1/chat/completions')
    expect(result.status).toBe(200)
    expect(mocks.logs[0]?.slice(27, 29)).toEqual(['gpt-5.4', true])
  }))

  it('limits custom errors to grouped requests and retains the original reason for operators', () => withRelay(async request => {
    const rules = vi.spyOn(settings, 'getGroupUnavailableResponses').mockResolvedValue({
      openai: { status: 429, message: '账号池繁忙，请稍后再试' },
    })
    try {
      mocks.accounts = []
      mocks.cost = 0 // An empty pool never produced billable tokens.
      const body = { model: 'gpt-6.2-sol', input: 'hello' }
      expect((await request(body)).status).toBe(503)
      expect(rules).not.toHaveBeenCalled()
      mocks.key.accountGroupId = 'group-a'
      const response = await request(body)
      expect(response.status).toBe(429)
      expect(JSON.parse(response.body)).toEqual({ error: '账号池繁忙，请稍后再试' })
      expect(mocks.logs.at(-1)?.[23]).toBe('no_available_account')
      expect(mocks.logs.at(-1)?.[25]).toBe(503)
      expect((await request({ model: 'claude-opus-5-6', messages: [] }, '/v1/messages')).status).toBe(503)
    } finally { rules.mockRestore() }
  }))

  it.each(['/api/claude/v1/messages', '/api/sub2api/v1/messages'])('keeps Claude 5.6 signed turns, effort and billed speed on %s', url => withRelay(async request => {
    if (url.includes('sub2api')) mocks.accounts[0]!.proxyUrl = 'https://relay.example'
    const model = 'claude-opus-5-6'
    const messages = [
      { role: 'assistant', content: [{ type: 'thinking', signature: 'signed', thinking: 'prior' }] },
      { role: 'user', content: 'next' },
    ]
    mocks.fetch.mockResolvedValueOnce(Response.json({ id: 'msg', model, type: 'message', role: 'assistant',
      content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 20, output_tokens: 5, speed: 'fast' } }))
    const response = await request({ model, messages, max_tokens: 100, output_config: { effort: 'xhigh' },
      temperature: null, speed: 'fast', thinking: { type: 'disabled' }, tool_choice: { type: 'any' } }, url,
      { 'user-agent': 'claude-cli/2.1.0' })
    expect(response.status, response.body).toBe(200)
    const sent = JSON.parse(mocks.fetch.mock.calls[0]![1].body)
    expect(sent).toMatchObject({ model, messages, speed: 'fast', output_config: { effort: 'xhigh' }, tool_choice: { type: 'auto' } })
    expect(sent).not.toHaveProperty('temperature')
    expect(sent).not.toHaveProperty('thinking')
    expect(mocks.logs[0]?.[27]).toBe(model)
    expect(mocks.logs[0]?.slice(32, 34)).toEqual(['fast', 'xhigh'])
  }))

  it.each(['unknown_parameter', 'unsupported_parameter'])('retries an explicit %s on the same relay without max_tool_calls', code => withRelay(async request => {
    mocks.accounts[0]!.proxyUrl = 'https://relay.example'
    mocks.fetch.mockResolvedValueOnce(Response.json({ error: { code, param: 'max_tool_calls' } }, { status: 400 }))
      .mockResolvedValueOnce(openaiResponse())
    const result = await request({ ...prompt, max_tool_calls: 4, tools: [{ type: 'none' }, { type: 'web_search' }],
      tool_choice: 'none' }, '/api/sub2api/v1/responses')
    expect(result.body).toContain('Paid answer')
    expect(mocks.fetch).toHaveBeenCalledTimes(2)
    expect(mocks.pickAccount).toHaveBeenCalledTimes(1)
    const [original, retry] = mocks.fetch.mock.calls.map(call => JSON.parse(call[1].body))
    expect(original).toMatchObject({ max_tool_calls: 4, tools: [{ type: 'web_search' }], tool_choice: 'none' })
    expect(retry).not.toHaveProperty('max_tool_calls')
    expect({ ...retry, max_tool_calls: 4 }).toEqual(original)
    expect(mocks.logs).toHaveLength(1)
    expect(mocks.logs[0]?.[26]).toBe(2)
    expect(mocks.penalizeAccount).not.toHaveBeenCalled()
  }))

  it('does not replay a nested or unrelated rejection', () => withRelay(async request => {
    mocks.accounts[0]!.proxyUrl = 'https://relay.example'
    const error = { code: 'unsupported_parameter', param: 'tools[0].max_tool_calls', message: 'Unsupported parameter: max_tool_calls' }
    mocks.fetch.mockResolvedValueOnce(Response.json({ error }, { status: 400 }))
    await request({ ...prompt, max_tool_calls: 4 }, '/api/sub2api/v1/responses')
    expect(mocks.fetch).toHaveBeenCalledOnce()
  }))
})

describe('Sub2API v0.2.30-v0.2.31 relay regressions', () => {
  it('fails over to the next account when Anthropic emits a pre-first-byte SSE error after ping', () => withRelay(async request => {
    mocks.accounts = [
      { id: 'cl-1', concurrencyLimit: null, metadata: null },
      { id: 'cl-2', concurrencyLimit: null, metadata: null },
    ]
    mocks.fetch
      .mockResolvedValueOnce(new Response(
        'event: ping\ndata: {"type":"ping"}\n\nevent: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      ))
      .mockResolvedValueOnce(claudeResponse())

    const response = await request({
      model: 'claude-sonnet-5',
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
    }, '/api/claude/v1/messages')
    expect(response.status).toBe(200)
    expect(response.body).toContain('Hello')
    expect(response.body).not.toContain('overloaded_error')
    expect(mocks.ensureFreshToken.mock.calls.map(([account]) => account.id)).toEqual(['cl-1', 'cl-2'])
    expect(mocks.penalizeAccount).toHaveBeenCalledWith('cl-1', 'rate_limited', null)
  }))

  it('filters empty Responses SSE heartbeat frames from streaming passthrough output', () => withRelay(async request => {
    const rawSse = [
      'data:',
      '',
      'event: keepalive',
      'data:   ',
      '',
      `data: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_hb', model: 'gpt-5.4' } })}`,
      '',
      'data:',
      '',
      `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'Clean text' })}`,
      '',
      `data: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_hb', model: 'gpt-5.4', status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Clean text' }] }], usage: { input_tokens: 10, output_tokens: 4 } } })}`,
      '',
    ].join('\n')
    mocks.fetch.mockResolvedValueOnce(new Response(rawSse, { headers: { 'content-type': 'text/event-stream' } }))

    const response = await request({ model: 'gpt-5.4', input: 'hi', stream: true }, '/v1/responses')
    expect(response.status).toBe(200)
    expect(response.body).toContain('Clean text')
    expect(response.body).not.toContain('event: keepalive')
    expect(response.body).not.toMatch(/(?:^|\n)data:\s*(?:\n\n|$)/)
  }))

  it('returns HTTP 400 invalid_request_error without failover on deterministic OpenAI non-stream SSE client errors', () => withRelay(async request => {
    mocks.accounts = [
      { id: 'oa-1', concurrencyLimit: null, metadata: null },
      { id: 'oa-2', concurrencyLimit: null, metadata: null },
    ]
    mocks.fetch.mockResolvedValueOnce(sse([{
      type: 'response.failed',
      response: {
        error: {
          code: 'invalid_image_format',
          message: 'You uploaded an unsupported image. Please make sure your image is valid.',
        },
      },
    }]))

    const response = await request({
      model: 'gpt-6.2-sol',
      stream: false,
      messages: [{ role: 'user', content: 'describe image' }],
    }, '/v1/chat/completions')
    expect(response.status).toBe(400)
    expect(JSON.parse(response.body)).toMatchObject({
      error: { type: 'invalid_request_error', code: 'invalid_image_format' },
    })
    expect(mocks.fetch).toHaveBeenCalledTimes(1)
    expect(mocks.penalizeAccount).not.toHaveBeenCalled()
    expect(mocks.penalizeAccountModel).not.toHaveBeenCalled()
  }))

  it('relays Gemini Interactions API through Sub2API and rejects Code Assist OAuth-only keys cleanly', () => withRelay(async request => {
    mocks.balance = 100_000
    mocks.key.allowedProviders = ['sub2api']
    mocks.accounts[0]!.proxyUrl = 'https://gateway.example.com'
    mocks.fetch.mockResolvedValueOnce(Response.json({
      interaction: {
        id: 'int_1',
        usage: {
          total_input_tokens: 120,
          total_output_tokens: 300,
          total_cached_tokens: 20,
          total_thought_tokens: 10,
          output_tokens_by_modality: [{ modality: 'IMAGE', tokens: 250 }],
        },
        outputs: [{ type: 'image', mime_type: 'image/png', data: 'IMG' }],
      },
    }))

    const ok = await request({
      model: 'gemini-nano-banana-3',
      input: 'draw a banana',
      previous_interaction_id: 'int_0',
    }, '/api/sub2api/v1beta/interactions')
    expect(ok.status).toBe(200)
    expect(mocks.fetch.mock.calls[0]![0]).toBe('https://gateway.example.com/v1beta/interactions')
    expect(mocks.logs).toHaveLength(1)
    expect(mocks.logs[0]?.[9]).toBe(100) // inputTokens: 120 - 20 cached
    expect(mocks.logs[0]?.[10]).toBe(60) // outputTokens: (300 - 250 image) + 10 thought

    mocks.key.allowedProviders = ['gemini']
    const unsupported = await request({ model: 'gemini-nano-banana-3', input: 'draw' }, '/v1beta/interactions')
    expect(unsupported.status).toBe(400)
    expect(JSON.parse(unsupported.body)).toMatchObject({
      error: { code: 400, status: 'INVALID_ARGUMENT', message: expect.stringContaining('Interactions API') },
    })
  }))

  it('derives missing prompt_cache_key from explicit session headers and strips claude-*-3p OAuth markers', () => withRelay(async request => {
    mocks.balance = 100_000
    const resp = await request(
      { model: 'gpt-5.4', input: 'hello', stream: true },
      '/v1/responses',
      { 'x-session-id': 'hdr-sess-42' },
    )
    expect(resp.status).toBe(200)
    const sentOpenaiBody = JSON.parse(mocks.fetch.mock.calls[0]![1].body)
    const sentOpenaiHeaders = new Headers(mocks.fetch.mock.calls[0]![1].headers)
    expect(sentOpenaiBody.prompt_cache_key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(sentOpenaiHeaders.get('session_id')).toBe(sentOpenaiBody.prompt_cache_key)

    mocks.fetch.mockResolvedValueOnce(claudeResponse())
    const claude = await request({
      model: 'claude-sonnet-5',
      system: [
        { type: 'text', text: `x-anthropic-billing-header: cc_version=${config.CLAUDE_CLI_VERSION}.a1b; cc_entrypoint=claude-desktop-3p; cch=3f09a;` },
        { type: 'text', text: "You are Claude Code, Anthropic's official CLI for Claude." },
      ],
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
    }, '/api/claude/v1/messages', {
      'user-agent': 'claude-cli/2.1.70 (external, claude-desktop-3p)',
    })
    expect(claude.status).toBe(200)
    const sentClaudeHeaders = new Headers(mocks.fetch.mock.calls[1]![1].headers)
    const sentClaudeBody = JSON.parse(mocks.fetch.mock.calls[1]![1].body)
    expect(sentClaudeHeaders.get('user-agent')).toBe('claude-cli/2.1.70 (external, cli)')
    expect(sentClaudeBody.system[0].text).toContain('cc_entrypoint=cli;')
    expect(sentClaudeBody.system[0].text).not.toContain('claude-desktop-3p')
  }))

  it('rolls back a tentative sticky session binding when a committed stream fails with zero output', () => withRelay(async request => {
    mocks.accounts = [
      { id: 'oa-prior', concurrencyLimit: null, metadata: null },
      { id: 'oa-bad', concurrencyLimit: null, metadata: null },
    ]
    const body = { model: 'gpt-5.4', input: 'sticky rollback test', stream: true }
    const sessionKey = computeSessionKey('openai', 'key-1', { session_id: 'rb-sess' }, body)!
    await bindStickyAccount(sessionKey, 'oa-prior', null)

    // Pick oa-bad on this attempt (e.g. oa-prior was temporarily skipped), then fail with zero output after response.created.
    mocks.pickAccount.mockImplementationOnce(async () => ({ id: 'oa-bad', concurrencyLimit: null, metadata: null }))
    mocks.fetch.mockResolvedValueOnce(new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_0', model: 'gpt-5.4' } })}\n\n`))
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type: 'response.failed', response: { error: { code: 'cyber_policy', message: 'blocked' } } })}\n\n`))
        controller.close()
      },
    }), { headers: { 'content-type': 'text/event-stream' } }))

    const response = await request(body, '/v1/responses', { session_id: 'rb-sess' })
    expect(response.status).toBe(200)
    expect(await getStickyAccountId(sessionKey)).toBe('oa-prior')
  }))
})

describe('Sub2API main relay compatibility after v0.2.32', () => {
  it.each(['/v1/messages', '/api/claude/v1/messages', '/api/sub2api/v1/messages'].flatMap(url =>
    [true, false].map(stream => ({ url, stream }))))('preserves literal integer tool arguments %j', ({ url, stream }) => withRelay(async request => {
    mocks.accounts[0]!.proxyUrl = 'https://relay.example'
    mocks.fetch.mockResolvedValueOnce(stream ? claudeResponse() : Response.json({ type: 'message', role: 'assistant',
      content: [{ type: 'text', text: 'OK' }], stop_reason: 'end_turn', usage: { input_tokens: 5, output_tokens: 1 } }))
    const args = '{"order_id":9007199254740993,"items":[-1234567890123456789,1.25,"1234567890123456789"]}'
    const payload = `{"model":"claude-sonnet-5","stream":${stream},"max_tokens":128,"messages":[
      {"role":"user","content":"go"},
      {"role":"assistant","content":[{"type":"tool_use","id":"a","name":"lookup","input":${args}}]},
      {"role":"user","content":[{"type":"tool_result","tool_use_id":"a","content":"OK"}]}]}`
    const result = await request(payload, url)
    expect(result.status).toBe(200)
    expect(mocks.fetch.mock.calls[0]![1].body).toContain(args)
    expect(mocks.logs[0]![6]).toContain('"order_id": 9007199254740993')
  }))

  it.each([
    ['gpt-5.4', 'user', 'AQID', 'unsupported_audio'],
    ['gpt-6.3-astra', 'assistant', 'AQID', 'unsupported_audio'],
    ['gpt-6.3-astra', 'system', 'AQID', 'unsupported_audio'],
    ['gpt-6.3-astra', 'user', 'not base64', 'invalid_audio'],
  ])('rejects dropped or invalid Chat audio on %s (%s)', (model, role, data, code) => withRelay(async request => {
    const res = await request({ model, messages: [{ role, content: [
      { type: 'text', text: 'transcribe' }, { type: 'input_audio', input_audio: { data, format: 'wav' } },
    ] }] }, '/v1/chat/completions')
    expect(res.status).toBe(400)
    expect(JSON.parse(res.body).error.code).toBe(code)
    expect(mocks.fetch).not.toHaveBeenCalled()
    expect(mocks.penalizeAccount).not.toHaveBeenCalled()
  }))

  const broken = (code: string) => new Response(new ReadableStream<Uint8Array>({
    start(c) { c.enqueue(new TextEncoder().encode(': ping\n\ndata: {"type":"response.created"}\n\n')) },
    pull(c) { c.error(Object.assign(new Error('read failed'), { code })) },
  }), { headers: { 'content-type': 'text/event-stream' } })
  it.each([true, false].flatMap(stream => ['ECONNRESET', 'ERR_HTTP2_STREAM_ERROR'].map(code => ({ stream, code }))))(
    'rotates after a pre-output read failure and settles once %j', ({ stream, code }) => withRelay(async request => {
      mocks.accounts.push({ ...mocks.accounts[0]!, id: 'second' })
      mocks.fetch.mockResolvedValueOnce(broken(code))
      if (code === 'ECONNRESET') mocks.fetch.mockResolvedValueOnce(broken(code))
      mocks.fetch.mockImplementationOnce(openaiResponse)
      const res = await request({ model: 'gpt-5.4', messages: [{ role: 'user', content: 'go' }], stream }, '/v1/chat/completions')
      expect(res.body).toContain('Paid answer')
      expect(res.body).not.toContain('upstream_stream_closed')
      expect(mocks.ensureFreshToken.mock.calls.map(([a]) => a.id)).toEqual(['account-1', 'second'])
      expect(mocks.logs).toHaveLength(1)
      expect(mocks.logs[0]![26]).toBe(code === 'ECONNRESET' ? 3 : 2)
      expect(mocks.penalizeAccount).not.toHaveBeenCalled()
    }),
  )

  it('reports a pre-output read failure after exhausting candidates', () => withRelay(async request => {
    mocks.fetch.mockResolvedValueOnce(broken('ERR_HTTP2_STREAM_ERROR'))
    const res = await request({ model: 'gpt-5.4', messages: [{ role: 'user', content: 'go' }] }, '/v1/chat/completions')
    expect(res.status).toBe(502)
    expect(res.body).toContain('upstream_stream_read_error')
    expect(mocks.logs).toHaveLength(1)
    expect(mocks.logs[0]![22]).toBe('error')
  }))

  it.each(['http', 'sse'])('preserves a session when only the side model is unsupported over %s', mode => withRelay(async request => {
    const headers = { 'session-id': 'side-model-' + mode }
    const key = computeSessionKey('openai', 'key-1', headers, { model: 'gpt-6.3-astra', input: 'original' })!
    await bindStickyAccount(key, 'account-1', null)
    mocks.accounts.push({ ...mocks.accounts[0]!, id: 'second' })
    const error = { code: 'unsupported_model', message: 'model not supported' }
    mocks.fetch.mockResolvedValueOnce(mode === 'http' ? Response.json({ error }, { status: 400 })
      : sse([{ type: 'response.failed', response: { error } }])).mockImplementationOnce(openaiResponse)
    const result = await request({ model: 'gpt-5.4', input: 'side' }, '/v1/responses', headers)
    expect(result.body).toContain('Paid answer')
    expect(await getStickyAccountId(key)).toBe('account-1')
    expect(mocks.penalizeAccountModel).toHaveBeenCalledWith('account-1', 'gpt-5.4', 'error', undefined)
  }))

  it.each(['generateContent', 'streamGenerateContent', 'countTokens'])('meters group search only for native generation (%s)', action => withRelay(async request => {
    mocks.key.accountGroupId = 'search-group'
    mocks.key.geminiSearchPricePer1k = 12
    mocks.accounts[0]!.metadata = { project: 'project' }
    const response = { candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP',
      groundingMetadata: { webSearchQueries: ['one', 'one', 'two'] } }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4 } }
    mocks.fetch.mockResolvedValueOnce(action === 'streamGenerateContent' ? sse([{ response }]) : Response.json({ response }))
    const res = await request({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
      `/api/gemini/v1beta/models/gemini-4-neon:${action}`)
    expect(res.status).toBe(200)
    expect(mocks.logs).toHaveLength(1)
    const snapshot = JSON.parse(String(mocks.logs[0]![34]))
    expect(snapshot.geminiSearch).toEqual(action === 'countTokens' ? undefined : { count: 2, pricePer1k: 12 })
  }))
})

describe('v0.2.33 Messages stream boundaries', () => {
  const prompt = { model: 'claude-sonnet-5-6', stream: true, messages: [{ role: 'user', content: 'hi' }] }
  const frame = (type: string, extra = {}) => `event: ${type}\ndata: ${JSON.stringify({ type, ...extra })}\n\n`
  const ping = frame('ping')
  const start = frame('message_start', { message: { id: 'm1', role: 'assistant', usage: { input_tokens: 30 } } })
  const partial = start + frame('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'Partial' } }) +
    frame('message_delta', { usage: { output_tokens: 5 } })
  const stream = (data: string, broken = false) => {
    let first = true
    return new Response(new ReadableStream<Uint8Array>({ pull(c) {
      if (first) { first = false; c.enqueue(new TextEncoder().encode(data)); return }
      if (broken) c.error(Object.assign(new Error('read failed'), { code: 'ERR_HTTP2_STREAM_ERROR' }))
      else c.close()
    } }, { highWaterMark: 0 }), { headers: { 'content-type': 'text/event-stream' } })
  }
  it.each([true, false])('rotates after only ping (read error=%s) before committing or charging', broken => withRelay(async request => {
    mocks.accounts.push({ ...mocks.accounts[0]!, id: 'second' })
    mocks.fetch.mockResolvedValueOnce(stream(ping, broken)).mockImplementationOnce(claudeResponse)
    const r = await request(prompt, '/v1/messages')
    expect(r.body).toContain('Hello')
    expect(r.body).not.toContain('event: ping')
    expect(mocks.ensureFreshToken.mock.calls.map(([a]) => a.id)).toEqual(['account-1', 'second'])
    expect(mocks.penalizeAccount).not.toHaveBeenCalled()
    expect(mocks.logs).toHaveLength(1)
    expect(mocks.logs[0]![26]).toBe(2)
  }))
  it('surfaces an exhausted pre-output error as HTTP 502', () => withRelay(async request => {
    mocks.fetch.mockResolvedValueOnce(stream(ping, true))
    const r = await request(prompt, '/api/claude/v1/messages')
    expect(r.status).toBe(502)
    expect(JSON.parse(r.body)).toMatchObject({ type: 'error', error: { code: 'upstream_stream_read_error' } })
    expect(mocks.logs[0]![22]).toBe('error')
  }))
  it.each([true, false].flatMap(broken => ['claude', 'sub2api'].map(provider => ({ provider, broken }))))(
    'sends one Messages error after partial output and retains usage %j', ({ provider, broken }) => withRelay(async request => {
      mocks.accounts[0]!.proxyUrl = 'https://gateway.example'
      mocks.accounts.push({ ...mocks.accounts[0]!, id: 'second' })
      mocks.fetch.mockResolvedValueOnce(stream(partial, broken))
      const r = await request(prompt, `/api/${provider}/v1/messages`)
      const code = broken ? 'upstream_stream_closed' : 'upstream_stream_truncated'
      expect(r.body).toContain('Partial')
      expect(r.body.match(/event: error/g)).toHaveLength(1)
      expect(events(r.body).at(-1)).toMatchObject({ type: 'error', error: { type: 'api_error', code } })
      expect(mocks.fetch).toHaveBeenCalledOnce()
      expect(mocks.logs).toHaveLength(1)
      expect(mocks.logs[0]!.slice(9, 11)).toEqual([30, 5])
      expect(mocks.logs[0]!.slice(22, 24)).toEqual(['error', code])
    }))
  it('retains explicit errors exactly once and accepts a message_stop without a trailing separator', () => withRelay(async request => {
    mocks.fetch.mockResolvedValueOnce(stream(partial + frame('error', { error: { type: 'api_error', message: 'failed' } })))
    const r = await request(prompt, '/v1/messages')
    expect(r.body.match(/event: error/g)).toHaveLength(1)
    expect(r.body).not.toContain('upstream_stream_truncated')
    mocks.balance = 100000
    mocks.fetch.mockResolvedValueOnce(stream(partial + frame('message_stop').trim()))
    const good = await request(prompt, '/v1/messages')
    expect(good.body).not.toContain('event: error')
    expect(mocks.logs.at(-1)?.[22]).toBe('success')
  }))
})

describe('v0.2.33 Responses history and effort', () => {
  const error = { message: 'This request contains account-bound history or file references. Please retry.' }
  const history = { type: 'reasoning', id: 'rs-old', encrypted_content: 'synthetic' }
  const text = { type: 'message', id: 'msg-old', role: 'user', content: 'continue' }
  const path = '/api/sub2api/v1/responses'
  it('retries explicit account-bound history once on the same gateway, retaining tool pairs', () => withRelay(async request => {
    mocks.accounts[0]!.proxyUrl = 'https://gateway.example'
    mocks.fetch.mockResolvedValueOnce(Response.json({ error }, { status: 400 })).mockImplementationOnce(openaiResponse)
    const messages = [history, { type: 'compaction', encrypted_content: 'old' }, text,
      { type: 'function_call', id: 'fc-old', call_id: 'call1', name: 'lookup', arguments: '{}' },
      { type: 'function_call_output', id: 'o-old', call_id: 'call1', output: 'ok' }]
    const result = await request({ model: 'gpt-6.2-sol', input: messages }, path)
    expect(result.body).toContain('Paid answer')
    expect(mocks.fetch).toHaveBeenCalledTimes(2)
    expect(mocks.pickAccount).toHaveBeenCalledOnce()
    const [first, second] = mocks.fetch.mock.calls.map(call => JSON.parse(call[1].body))
    expect(first.input).toEqual(messages)
    expect(second.input).toEqual([
      { type: 'message', role: 'user', content: 'continue' },
      { type: 'function_call', call_id: 'call1', name: 'lookup', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call1', output: 'ok' },
    ])
    expect(mocks.logs).toHaveLength(1)
    expect(mocks.logs[0]![26]).toBe(2)
    expect(mocks.penalizeAccount).not.toHaveBeenCalled()
  }))
  it.each([
    { previous_response_id: 'prev' }, { conversation: 'thread' }, { input: [history] }, { input: [text] },
    { input: [history, text, { type: 'item_reference', id: 'ref' }] },
    { input: [history, text, { type: 'function_call_output', call_id: 'lost', output: 'value' }] },
    { input: [history, { ...text, content: [{ type: 'input_file', file_id: 'file' }] }] },
    { tools: [{ type: 'file_search', vector_store_ids: ['store'] }] },
  ])('keeps a rejection that needs the original references %j', fields => withRelay(async request => {
    mocks.accounts[0]!.proxyUrl = 'https://gateway.example'
    mocks.fetch.mockResolvedValueOnce(Response.json({ error }, { status: 400 }))
    const result = await request({ model: 'gpt-6.2-sol', input: [history, text], ...fields }, path)
    expect(result.body).toContain('response.failed')
    expect(mocks.fetch).toHaveBeenCalledOnce()
  }))
  it.each([false, true])('bounds retry and does not match quoted customer text (quoted=%s)', quoted => withRelay(async request => {
    mocks.accounts[0]!.proxyUrl = 'https://gateway.example'
    mocks.fetch.mockImplementation(async () => Response.json({ error: { message: (quoted ? 'Quoted: ' : '') + error.message } }, { status: 400 }))
    await request({ model: 'gpt-6.2-sol', input: [history, text] }, path)
    expect(mocks.fetch).toHaveBeenCalledTimes(quoted ? 1 : 2)
  }))
  it.each(['/v1/responses', '/v1/chat/completions'])('keeps mapped GPT-6.3 persistent and records the mode at %s', url => withRelay(async request => {
    mocks.key.modelMappings = { coding: 'gpt-6.3-astra' }
    mocks.fetch.mockImplementationOnce(openaiResponse)
    const reasoning = { summary: 'auto', experimental: { persistent: { deadline: '24h' } } }
    const r = await request({ model: 'coding', messages: [text], input: 'hi', reasoning }, url)
    expect(r.status).toBe(200)
    expect(JSON.parse(mocks.fetch.mock.calls[0]![1].body).reasoning).toEqual(reasoning)
    expect(mocks.logs[0]![33]).toBe('persistent')
  }))
})

describe('v0.2.33 Claude Chat signed history', () => {
  const model = 'claude-opus-5-5'
  const signed = { type: 'thinking', thinking: 'opaque-test', signature: 'signature-a-b' }
  const redacted = { type: 'redacted_thinking', data: 'redacted-blob' }
  const tool = { type: 'tool_use', id: 'call-weather', name: 'weather', input: {} }
  const first = { role: 'user', content: 'weather?' }
  const history = () => sse([
    { type: 'message_start', message: { id: 'msg-1', model: 'echo', usage: { input_tokens: 3 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: signed.thinking } },
    { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'signature-a' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: '-b' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: redacted },
    { type: 'content_block_stop', index: 1 },
    { type: 'content_block_start', index: 2, content_block: tool },
    { type: 'content_block_stop', index: 2 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 12 } },
    { type: 'message_stop' },
  ])
  it.each(['stream', 'buffer', 'json'])('round trips two turns without leaking plaintext (%s)', mode => withRelay(async request => {
    mocks.balance = 1_000_000
    mocks.key.modelMappings = { alias: model }
    mocks.fetch.mockResolvedValueOnce(mode === 'json' ? Response.json({ model: 'echo', id: 'm1', type: 'message',
      content: [signed, redacted, tool], stop_reason: 'tool_use', usage: { input_tokens: 3, output_tokens: 12 } }) : history())
    const reply = await request({ model: 'alias', messages: [first], stream: mode === 'stream' }, '/v1/chat/completions')
    expect(reply.status).toBe(200)
    expect(reply.body).not.toContain(signed.thinking)
    const details = mode === 'stream' ? events(reply.body).flatMap(e => e.choices[0].delta.reasoning_details ?? [])
      : JSON.parse(reply.body).choices[0].message.reasoning_details
    expect(details).toMatchObject([0, 1].map(index => ({ type: 'reasoning.encrypted', format: 'anthropic-claude-v1', index })))
    mocks.fetch.mockImplementationOnce(claudeResponse)
    const assistant = { role: 'assistant', content: null, reasoning_content: 'plain-text', reasoning_details: details,
      tool_calls: [{ type: 'function', id: tool.id, function: { name: tool.name, arguments: '{}' } }] }
    await request({ model: 'alias', messages: [first, assistant, { role: 'tool', tool_call_id: tool.id, content: 'sunny' }] }, '/v1/chat/completions')
    const sent = JSON.parse(mocks.fetch.mock.calls[1]![1].body)
    expect(sent.messages[1].content).toEqual([signed, redacted, tool])
    expect(sent.messages[2].content[0].tool_use_id).toBe(tool.id)
    expect(mocks.logs.at(-1)?.[6]).not.toContain(details[0].data)
  }))
  it.each([['Invalid signature in thinking block', 2], ['Bad tool name', 1]] as const)(
    'retries only a rejected signature and keeps tools intact (%s)', (message, attempts) => withRelay(async request => {
      const detail = { type: 'reasoning.encrypted', format: 'anthropic-claude-v1',
        data: 'anthropic-thinking-v1:' + Buffer.from(JSON.stringify(signed)).toString('base64').replace(/=+$/, '') }
      mocks.fetch.mockImplementation(async () => Response.json({ type: 'error', error: { type: 'invalid_request_error', message } }, { status: 400 }))
      const assistant = { role: 'assistant', content: 'keep', reasoning_details: [detail],
        tool_calls: [{ id: tool.id, type: 'function', function: { name: tool.name, arguments: '{}' } }] }
      const result = await request({ model, messages: [first, assistant] }, '/v1/chat/completions')
      expect(result.status).toBe(400)
      expect(mocks.fetch).toHaveBeenCalledTimes(attempts)
      expect(mocks.pickAccount).toHaveBeenCalledOnce()
      expect(JSON.parse(mocks.fetch.mock.calls[0]![1].body).messages[1].content[0]).toEqual(signed)
      if (attempts === 2) expect(JSON.parse(mocks.fetch.mock.calls[1]![1].body).messages[1].content)
        .toEqual([{ type: 'text', text: 'keep' }, tool])
      expect(mocks.logs).toHaveLength(1)
      expect(mocks.logs[0]![26]).toBe(attempts)
    }))
})

describe('v0.2.33 Grok compaction', () => {
  const input = [{ type: 'message', role: 'user', content: 'earlier' }, { type: 'compaction_trigger' }]
  const complete = { object: 'response', model: 'grok-4.7', id: 'resp-compact', status: 'completed',
    output: [{ type: 'reasoning', encrypted_content: 'opaque-upstream', summary: [] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '<summary>context</summary>' }] }],
    usage: { input_tokens: 21, output_tokens: 10 } }
  it.each([true, false])('bridges a mapped compaction turn and restores history (stream=%s)', stream => withRelay(async request => {
    mocks.balance = 1_000_000
    mocks.key.modelMappings = { coding: 'grok-4.7' }
    mocks.fetch.mockResolvedValueOnce(Response.json(complete))
    const r = await request({ model: 'coding', stream, input, tools: [{ type: 'function', name: 'test', parameters: { type: 'object' } }],
      prompt_cache_key: 'prior', tool_choice: 'auto', stream_options: { include_usage: true } }, '/v1/responses')
    expect(r.status).toBe(200)
    const body = JSON.parse(mocks.fetch.mock.calls[0]![1].body)
    expect(body).toMatchObject({ stream: false, store: false, tool_choice: 'none', include: ['reasoning.encrypted_content'] })
    expect(body).not.toHaveProperty('prompt_cache_key')
    expect(body).not.toHaveProperty('stream_options')
    expect(body.input).toHaveLength(2)
    expect(body.input[0]).toEqual(input[0])
    expect(body.input[1].content[0].text).toContain('<summary>')
    const result = stream ? events(r.body).at(-1)?.response : JSON.parse(r.body)
    expect(result).toMatchObject({ model: 'coding', output: [{ type: 'compaction', encrypted_content: 'opaque-upstream',
      summary: [{ type: 'summary_text', text: '<summary>context</summary>' }] }] })
    if (stream) expect(events(r.body)).toMatchObject([
      { type: 'response.output_item.done', sequence_number: 0, item: result.output[0] },
      { type: 'response.completed', sequence_number: 1 },
    ])
    expect(mocks.logs[0]!.slice(9, 11)).toEqual([21, 10])
    expect(mocks.logs[0]!.slice(27, 29)).toEqual(['grok-4.7', false])
    mocks.fetch.mockImplementationOnce(openaiResponse)
    await request({ model: 'coding', input: [...result.output, input[0]] }, '/v1/responses')
    const next = JSON.parse(mocks.fetch.mock.calls[1]![1].body)
    expect(next.input[0]).toMatchObject({ type: 'reasoning', encrypted_content: 'opaque-upstream' })
    expect(next.input[1].content[0].text).toContain('<summary>context</summary>')
    expect(next.input[2]).toEqual(input[0])
  }))
  it.each(['/api/grok/v1/responses/compact', '/v1/responses/compact', '/responses/compact'])(
    'accepts explicit compact requests with SSE upstream at %s', url => withRelay(async request => {
      mocks.fetch.mockResolvedValueOnce(sse([{ type: 'response.completed', response: complete }]))
      const r = await request({ model: 'grok-4.7', input: 'hi' }, url)
      expect(JSON.parse(r.body).output[0].type).toBe('compaction')
      expect(mocks.fetch).toHaveBeenCalledOnce()
    }))
  it.each([true, false])('does not fabricate a compact item or replay a paid turn when the blob is missing (%s)', stream => withRelay(async request => {
    mocks.fetch.mockResolvedValueOnce(Response.json({ ...complete, output: complete.output.slice(1) }))
    const r = await request({ model: 'grok-4.7', input, stream }, '/api/grok/v1/responses')
    expect(r.body).toContain('invalid_compaction')
    expect(r.body).not.toContain('<summary>')
    expect(mocks.fetch).toHaveBeenCalledOnce()
    expect(mocks.logs[0]![22]).toBe('error')
    expect(mocks.logs[0]!.slice(9, 11)).toEqual([21, 10])
  }))
})

describe('v0.2.33 consistent image counts', () => {
  const item = { id: 'image-1', type: 'image_generation_call', status: 'completed', result: 'QUJD' }
  it.each(['responses', 'images/generations'].flatMap(path =>
    ['item-only', 'repeated', 'generating', 'empty'].map(kind => ({ path, kind }))))(
    'keeps group mode and counts only finished images %j', ({ path, kind }) => withRelay(async request => {
      mocks.key.imageBillingMode = 'per_image'
      const items = kind === 'item-only' ? [{ type: 'response.output_item.done', item }] : []
      const output = kind === 'repeated' ? [item, item] : kind === 'generating' ? [{ ...item, status: 'generating' }] : []
      const usage = { input_tokens: 10, output_tokens: 21, output_tokens_details: { image_tokens: 20 } }
      mocks.fetch.mockResolvedValueOnce(sse([...items, { type: 'response.completed', response: { output, usage, status: 'completed' } }]))
      const prompt = path === 'responses' ? { model: 'gpt-6.3-astra', tools: [{ type: 'image_generation' }], input: 'draw' }
        : { model: 'gpt-image-2', prompt: 'draw' }
      const res = await request({ ...prompt, stream: true }, `/api/openai/v1/${path}`)
      const count = kind === 'item-only' || kind === 'repeated' ? 1 : 0
      expect(mocks.logs[0]![16]).toBe(count)
      expect(JSON.parse(String(mocks.logs[0]![34])).imageBillingMode).toBe('per_image')
      if (count) expect(res.body).toContain('QUJD')
      if (!count && path !== 'responses') expect(res.body).toContain('image_generation_no_output')
      expect(mocks.logs).toHaveLength(1)
      expect(mocks.fetch).toHaveBeenCalledOnce()
    }))
})
