import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AccountQuotaSnapshot } from './quota'

const manager = vi.hoisted(() => ({
  ensureFreshToken: vi.fn(),
  getAccount: vi.fn(),
  refreshAccountToken: vi.fn(),
  updateAccountMetadata: vi.fn(),
  updateAccountQuota: vi.fn(),
}))

const openaiProvider = vi.hoisted(() => ({
  fetchOpenAIQuota: vi.fn(),
  resetOpenAIQuota: vi.fn(),
}))

const scheduler = vi.hoisted(() => ({
  clearAccountCooldown: vi.fn(),
  disableAccount: vi.fn(),
  penalizeAccount: vi.fn(),
}))

const settings = vi.hoisted(() => ({
  getQuotaAutopausePercent: vi.fn(),
}))

vi.mock('./manager', () => manager)
vi.mock('./scheduler', () => scheduler)
vi.mock('../db/settings', () => settings)

vi.mock('../providers/openai/quota', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../providers/openai/quota')>()
  return {
    ...actual,
    fetchOpenAIQuota: openaiProvider.fetchOpenAIQuota,
    resetOpenAIQuota: openaiProvider.resetOpenAIQuota,
  }
})

import { OpenAIQuotaError, queryOpenAIAccountQuota, queryOpenAIAccountQuotaReadOnly, resetOpenAIAccountQuota } from './openaiQuota'
import { encrypt } from '../crypto'

const quota: AccountQuotaSnapshot = {
  source: 'openai',
  updatedAt: 1_700_000_000_000,
  windows: [],
  resetCredits: 2,
}

describe('machine quota read permissions', () => {
  it('queries with a valid stored token without credential recovery or scheduling changes', async () => {
    manager.getAccount.mockResolvedValue({ ...openAIAccount({ openai: { chatgptAccountId: 'read-only-account' } }), oauthAccessToken: encrypt('read-token'), tokenExpiresAt: Date.now() + 3_600_000 })
    openaiProvider.fetchOpenAIQuota.mockResolvedValue(quota)
    await expect(queryOpenAIAccountQuotaReadOnly('acct-1')).resolves.toMatchObject({ quota })
    expect(openaiProvider.fetchOpenAIQuota).toHaveBeenCalledWith('read-token', 'read-only-account')
    expect(manager.ensureFreshToken).not.toHaveBeenCalled()
    expect(manager.refreshAccountToken).not.toHaveBeenCalled()
    expect(scheduler.clearAccountCooldown).not.toHaveBeenCalled()
  })
  it.each(['disabled', 'expired', 'reauth'])('requires administrator recovery for %s credentials', async state => {
    manager.getAccount.mockResolvedValue({ ...openAIAccount({ openai: { chatgptAccountId: 'read-only-account' }, ...(state === 'reauth' ? { reauth: { required: true } } : {}) }), status: state === 'disabled' ? 'disabled' : 'active', tokenExpiresAt: state === 'expired' ? Date.now() - 1 : Date.now() + 3_600_000 })
    await expect(queryOpenAIAccountQuotaReadOnly('acct-1')).rejects.toMatchObject({ statusCode: 409 })
    expect(openaiProvider.fetchOpenAIQuota).not.toHaveBeenCalled()
    expect(manager.refreshAccountToken).not.toHaveBeenCalled()
  })
})

function openAIAccount(metadata: unknown) {
  return {
    id: 'acct-1',
    provider: 'openai',
    name: 'OpenAI',
    status: 'active',
    oauthAccessToken: 'encrypted-access',
    oauthRefreshToken: 'encrypted-refresh',
    tokenExpiresAt: Date.now() + 60_000,
    cooldownUntil: null,
    weight: 1,
    concurrencyLimit: null,
    lastUsedAt: null,
    notes: null,
    metadata,
    createdAt: Date.now(),
  }
}

describe('queryOpenAIAccountQuota', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    manager.ensureFreshToken.mockResolvedValue('fresh-access-token')
    manager.refreshAccountToken.mockResolvedValue('fresh-access-token')
    manager.updateAccountMetadata.mockResolvedValue(undefined)
    manager.updateAccountQuota.mockResolvedValue(undefined)
    openaiProvider.fetchOpenAIQuota.mockResolvedValue(quota)
    scheduler.clearAccountCooldown.mockResolvedValue(undefined)
    scheduler.disableAccount.mockResolvedValue(undefined)
    scheduler.penalizeAccount.mockResolvedValue(undefined)
    settings.getQuotaAutopausePercent.mockResolvedValue(100)
  })

  it('forces a token refresh to backfill a missing ChatGPT account id before querying quota', async () => {
    manager.getAccount
      .mockResolvedValueOnce(openAIAccount({}))
      .mockResolvedValueOnce(openAIAccount({ openai: { chatgptAccountId: 'chatgpt-account-1' } }))

    const result = await queryOpenAIAccountQuota('acct-1')

    expect(result.resetCredits).toBe(2)
    expect(manager.refreshAccountToken).toHaveBeenCalledWith('acct-1')
    expect(manager.ensureFreshToken).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: { openai: { chatgptAccountId: 'chatgpt-account-1' } },
      }),
    )
    expect(openaiProvider.fetchOpenAIQuota).toHaveBeenCalledWith(
      'fresh-access-token',
      'chatgpt-account-1',
    )
  })

  it('keeps the reauthorization hint when a token refresh still cannot recover the ChatGPT account id', async () => {
    manager.getAccount.mockResolvedValueOnce(openAIAccount({})).mockResolvedValueOnce(openAIAccount({}))

    await expect(queryOpenAIAccountQuota('acct-1')).rejects.toMatchObject({
      name: 'OpenAIQuotaError',
      statusCode: 409,
      message: '缺少 ChatGPT 账户标识，无法刷新配额；请重新授权 OpenAI 账号后再试',
    } satisfies Partial<OpenAIQuotaError>)

    expect(manager.refreshAccountToken).toHaveBeenCalledWith('acct-1')
    expect(manager.ensureFreshToken).not.toHaveBeenCalled()
    expect(openaiProvider.fetchOpenAIQuota).not.toHaveBeenCalled()
  })

  it('disables the account and records reauth when quota probe reports token_revoked with unchanged token', async () => {
    const account = {
      ...openAIAccount({ openai: { chatgptAccountId: 'chatgpt-account-1' } }),
      oauthAccessToken: encrypt('revoked-token'),
    }
    manager.getAccount.mockResolvedValue(account)
    manager.ensureFreshToken.mockResolvedValue('revoked-token')
    openaiProvider.fetchOpenAIQuota.mockRejectedValueOnce(
      new OpenAIQuotaError('OpenAI 配额查询认证失败，请重新授权', 401, true),
    )

    await expect(queryOpenAIAccountQuota('acct-1')).rejects.toMatchObject({ statusCode: 401, tokenRevoked: true })
    expect(scheduler.disableAccount).toHaveBeenCalledWith('acct-1')
    expect(manager.updateAccountMetadata).toHaveBeenCalledWith(
      'acct-1',
      expect.objectContaining({ reauth: expect.objectContaining({ required: true, reason: 'token_revoked' }) }),
    )
  })

  it('does not disable the account on token_revoked if credentials were concurrently rotated, nor on read-only probes', async () => {
    const staleAccount = {
      ...openAIAccount({ openai: { chatgptAccountId: 'chatgpt-account-1' } }),
      oauthAccessToken: encrypt('stale-token'),
    }
    const rotatedAccount = {
      ...openAIAccount({ openai: { chatgptAccountId: 'chatgpt-account-1' } }),
      oauthAccessToken: encrypt('rotated-token'),
    }
    manager.getAccount.mockResolvedValueOnce(staleAccount).mockResolvedValueOnce(rotatedAccount)
    manager.ensureFreshToken.mockResolvedValue('stale-token')
    openaiProvider.fetchOpenAIQuota.mockRejectedValueOnce(
      new OpenAIQuotaError('revoked', 401, true),
    )

    await expect(queryOpenAIAccountQuota('acct-1')).rejects.toMatchObject({ statusCode: 401, tokenRevoked: true })
    expect(scheduler.disableAccount).not.toHaveBeenCalled()

    // Read-only machine probe must never mutate account status.
    manager.getAccount.mockResolvedValueOnce(staleAccount)
    openaiProvider.fetchOpenAIQuota.mockRejectedValueOnce(
      new OpenAIQuotaError('revoked', 401, true),
    )
    await expect(queryOpenAIAccountQuotaReadOnly('acct-1')).rejects.toMatchObject({ statusCode: 401, tokenRevoked: true })
    expect(scheduler.disableAccount).not.toHaveBeenCalled()
  })
})

describe('resetOpenAIAccountQuota', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    manager.ensureFreshToken.mockResolvedValue('fresh-access-token')
    manager.updateAccountMetadata.mockResolvedValue(undefined)
    manager.updateAccountQuota.mockResolvedValue(undefined)
    manager.getAccount.mockResolvedValue(
      openAIAccount({ openai: { chatgptAccountId: 'chatgpt-account-1' } }),
    )
    openaiProvider.resetOpenAIQuota.mockResolvedValue({ windowsReset: 1 })
    scheduler.clearAccountCooldown.mockResolvedValue(undefined)
    scheduler.penalizeAccount.mockResolvedValue(undefined)
    settings.getQuotaAutopausePercent.mockResolvedValue(100)
  })

  it('clears a stale cooldown once the reset frees the quota window', async () => {
    // Fresh snapshot after the reset: window well under threshold.
    openaiProvider.fetchOpenAIQuota.mockResolvedValue({
      source: 'openai',
      updatedAt: Date.now(),
      windows: [
        { key: 'hourly', label: '5小时', usedPercent: 1, resetAt: Date.now() + 3_600_000, exceeded: false },
      ],
      resetCredits: 1,
    } satisfies AccountQuotaSnapshot)

    const result = await resetOpenAIAccountQuota('acct-1')

    expect(result.windowsReset).toBe(1)
    expect(scheduler.clearAccountCooldown).toHaveBeenCalledWith('acct-1')
    expect(scheduler.penalizeAccount).not.toHaveBeenCalled()
  })

  it('keeps the account paused when a window still breaches the threshold after reset', async () => {
    const resetAt = Date.now() + 7 * 24 * 3_600_000
    openaiProvider.fetchOpenAIQuota.mockResolvedValue({
      source: 'openai',
      updatedAt: Date.now(),
      windows: [
        { key: 'weekly', label: '7天', usedPercent: 100, resetAt, exceeded: true },
      ],
      resetCredits: 1,
    } satisfies AccountQuotaSnapshot)

    await resetOpenAIAccountQuota('acct-1')

    expect(scheduler.penalizeAccount).toHaveBeenCalledWith('acct-1', 'rate_limited', resetAt)
    expect(scheduler.clearAccountCooldown).not.toHaveBeenCalled()
  })

  it('clears the cooldown optimistically when the post-reset quota refresh fails', async () => {
    openaiProvider.fetchOpenAIQuota.mockRejectedValue(new Error('upstream down'))

    await resetOpenAIAccountQuota('acct-1')

    expect(scheduler.clearAccountCooldown).toHaveBeenCalledWith('acct-1')
    expect(scheduler.penalizeAccount).not.toHaveBeenCalled()
  })
})
