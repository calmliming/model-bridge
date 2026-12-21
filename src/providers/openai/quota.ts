import { randomUUID } from 'node:crypto'
import type { AccountQuotaSnapshot, AccountQuotaWindow } from '../../accounts/quota'
import type {
  OpenAIAccountMetadata,
  OpenAIRateLimitWindow,
  OpenAIResetCreditResult,
  OpenAIUsageResponse,
} from './types'
import { CODEX_ORIGINATOR, CODEX_USER_AGENT } from './constants'

const USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage'
const RESET_CREDITS_URL = 'https://chatgpt.com/backend-api/wham/rate-limit-reset-credits'
const REQUEST_TIMEOUT_MS = 20_000

/** Raised when a ChatGPT quota/reset call cannot be completed. */
export class OpenAIQuotaError extends Error {
  constructor(
    message: string,
    readonly statusCode = 400,
    readonly tokenRevoked = false,
  ) {
    super(message)
    this.name = 'OpenAIQuotaError'
  }
}

/**
 * Classifies a 401 quota response body as a revoked/invalidated OAuth token.
 * A generic 401 can mean the access token simply expired; only explicit
 * revocation signals should mark an account disabled.
 */
export function isOpenAIQuotaTokenRevokedBody(text: string): boolean {
  if (!text) return false
  try {
    const parsed = JSON.parse(text) as { error?: { code?: unknown; message?: unknown } }
    const code = typeof parsed?.error?.code === 'string' ? parsed.error.code.trim().toLowerCase() : ''
    if (code === 'token_revoked' || code === 'token_invalidated') return true
    if (code) return false
    const message = typeof parsed?.error?.message === 'string' ? parsed.error.message.trim().toLowerCase() : ''
    return message.startsWith('encountered invalidated oauth token')
  } catch {
    return false
  }
}

/** Reads the stored ChatGPT account id from account metadata. */
export function openAIAccountIdFromMetadata(metadata: unknown): string | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null
  const openai = (metadata as { openai?: OpenAIAccountMetadata }).openai
  if (!openai || typeof openai !== 'object') return null
  return openai.chatgptAccountId ?? openai.organizationId ?? null
}

/** Common headers for ChatGPT backend quota/reset calls. */
function quotaHeaders(accessToken: string, chatgptAccountId: string): Record<string, string> {
  return {
    authorization: `Bearer ${accessToken}`,
    'chatgpt-account-id': chatgptAccountId,
    'user-agent': CODEX_USER_AGENT,
    originator: CODEX_ORIGINATOR,
    'oai-language': 'en-US',
    accept: 'application/json',
  }
}

async function fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  try {
    return await fetch(url, { ...init, signal: controller.signal })
  } catch (err) {
    if ((err as Error).name === 'AbortError') {
      throw new OpenAIQuotaError(`上游请求超时（${REQUEST_TIMEOUT_MS / 1000}s）`, 504)
    }
    throw new OpenAIQuotaError(`上游请求失败：${(err as Error).message}`, 502)
  } finally {
    clearTimeout(timer)
  }
}

/** Maps a ChatGPT rate-limit window onto the generic quota window shape. */
function mapWindow(
  key: AccountQuotaWindow['key'],
  label: string,
  window: OpenAIRateLimitWindow | null | undefined,
  now: number,
): AccountQuotaWindow | null {
  if (!window || typeof window !== 'object') return null
  const usedPercent =
    typeof window.used_percent === 'number'
      ? Math.max(0, Math.min(100, window.used_percent))
      : null
  let resetAt: number | null = null
  if (typeof window.reset_at === 'number' && window.reset_at > 0) {
    resetAt = window.reset_at > 10_000_000_000 ? Math.trunc(window.reset_at) : window.reset_at * 1000
  } else if (typeof window.reset_after_seconds === 'number' && window.reset_after_seconds >= 0) {
    resetAt = now + window.reset_after_seconds * 1000
  }
  if (usedPercent == null && resetAt == null) return null
  return {
    key,
    label,
    usedPercent,
    resetAt,
    exceeded: usedPercent != null && usedPercent >= 100,
  }
}

// Windows at or below this length are the 5h (hourly) bucket; longer ones are
// the 7d (weekly) bucket. Matches the 360-minute boundary used by the relay
// header-scrape path in accounts/quota.ts.
const FIVE_HOUR_MAX_SECONDS = 6 * 3600

/** Decides which window is the 5h (hourly) bucket from its window length. */
function classifyWindows(
  primary: OpenAIRateLimitWindow | null | undefined,
  secondary: OpenAIRateLimitWindow | null | undefined,
): { hourly: OpenAIRateLimitWindow | null | undefined; weekly: OpenAIRateLimitWindow | null | undefined } {
  const primarySeconds = typeof primary?.limit_window_seconds === 'number' ? primary.limit_window_seconds : null
  const secondarySeconds = typeof secondary?.limit_window_seconds === 'number' ? secondary.limit_window_seconds : null
  // Preferred: both lengths known — the shorter window is the 5h bucket.
  if (primarySeconds != null && secondarySeconds != null) {
    return primarySeconds <= secondarySeconds
      ? { hourly: primary, weekly: secondary }
      : { hourly: secondary, weekly: primary }
  }
  // Only one length known — classify that window and place the other opposite.
  if (primarySeconds != null) {
    return primarySeconds <= FIVE_HOUR_MAX_SECONDS
      ? { hourly: primary, weekly: secondary }
      : { hourly: secondary, weekly: primary }
  }
  if (secondarySeconds != null) {
    return secondarySeconds <= FIVE_HOUR_MAX_SECONDS
      ? { hourly: secondary, weekly: primary }
      : { hourly: primary, weekly: secondary }
  }
  // No lengths at all: ChatGPT/Codex order the 7d window first as
  // `primary_window` and the 5h window as `secondary_window`. This mirrors the
  // relay header-scrape path (accounts/quota.ts). The previous primary→5h
  // fallback mislabeled a lone 7d window as "5小时" with a 7d reset.
  return { hourly: secondary, weekly: primary }
}

/** Builds an AccountQuotaSnapshot from a parsed `wham/usage` response. */
export function snapshotFromUsage(usage: OpenAIUsageResponse, now = Date.now()): AccountQuotaSnapshot {
  const rateLimit = usage.rate_limit ?? {}
  const { hourly, weekly } = classifyWindows(rateLimit.primary_window, rateLimit.secondary_window)
  const windows = [
    mapWindow('hourly', '5小时', hourly, now),
    mapWindow('weekly', '7天', weekly, now),
  ].filter((w): w is AccountQuotaWindow => w !== null)
  const available = usage.rate_limit_reset_credits?.available_count
  return {
    source: 'openai',
    updatedAt: now,
    windows,
    resetCredits: typeof available === 'number' ? Math.max(0, Math.trunc(available)) : null,
  }
}

/**
 * Queries a ChatGPT account's quota usage and reset-credit balance.
 * Logs only the account id and status — never the token or raw response.
 */
export async function fetchOpenAIQuota(
  accessToken: string,
  chatgptAccountId: string,
): Promise<AccountQuotaSnapshot> {
  const response = await fetchWithTimeout(USAGE_URL, {
    method: 'GET',
    headers: quotaHeaders(accessToken, chatgptAccountId),
  })
  if (!response.ok) {
    const bodyText = response.status === 401 ? await response.text().catch(() => '') : ''
    const tokenRevoked = response.status === 401 && isOpenAIQuotaTokenRevokedBody(bodyText)
    const detail = response.status === 401 || response.status === 403 ? '（请重新授权该账号）' : ''
    throw new OpenAIQuotaError(`查询配额失败：上游返回 ${response.status}${detail}`, response.status, tokenRevoked)
  }
  const data = (await response.json().catch(() => null)) as OpenAIUsageResponse | null
  if (!data) throw new OpenAIQuotaError('查询配额失败：无法解析上游响应', 502)
  return snapshotFromUsage(data)
}

function earliestResetCredit(data: unknown): string | undefined {
  if (!data || typeof data !== 'object') return
  const envelope = data as Record<string, unknown>
  const credits = Array.isArray(data) ? data : envelope.credits ?? envelope.rate_limit_reset_credits ?? envelope.items ?? envelope.data
  if (!Array.isArray(credits)) return
  const ids = new Set<string>()
  let first: { id: string; expires: number } | undefined
  const now = Date.now()
  for (const credit of credits) {
    if (!credit || typeof credit !== 'object') return
    const type = credit.reset_type ?? credit.resetType
    if (type && String(type).trim().toLowerCase() !== 'codex_rate_limits') continue
    if (credit.status && String(credit.status).trim().toLowerCase() !== 'available') continue
    const id = [credit.id, credit.credit_id, credit.creditId].find(value => typeof value === 'string' && value.trim())?.trim()
    const expiry = credit.expires_at ?? credit.expiresAt
    if (!id || typeof expiry !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/i.test(expiry)) return
    const expires = Date.parse(expiry)
    if (!Number.isFinite(expires) || ids.has(id)) return
    if (expires <= now) continue
    ids.add(id)
    if (!first || expires < first.expires) first = { id, expires }
  }
  const rawCount = envelope.available_count ?? envelope.availableCount
  const count = typeof rawCount === 'string' && /^\d+$/.test(rawCount.trim()) ? Number(rawCount) : rawCount
  if (count != null && count !== ids.size) return
  return first?.id
}

/** Target the first expiring credit only when the upstream returned a complete list. */
async function preferredResetCredit(headers: Record<string, string>): Promise<string | undefined> {
  try {
    const response = await fetch(RESET_CREDITS_URL, { method: 'GET', headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
    if (response.ok) return earliestResetCredit(await response.json())
    await response.body?.cancel()
  } catch { /* Older backends can still consume a credit without specifying its ID. */ }
  return undefined
}

/** A manual reset issues a single consume request, including after a failed credit lookup. */
export async function resetOpenAIQuota(
  accessToken: string,
  chatgptAccountId: string,
): Promise<OpenAIResetCreditResult> {
  const headers = quotaHeaders(accessToken, chatgptAccountId)
  const creditId = await preferredResetCredit(headers)
  const response = await fetchWithTimeout(RESET_CREDITS_URL + '/consume', {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ redeem_request_id: randomUUID(), credit_id: creditId }),
  })
  if (!response.ok) {
    let reason = ''
    if (response.status === 401 || response.status === 403) reason = '（请重新授权该账号）'
    else if (response.status === 429 || response.status === 400) reason = '（可能没有可用的 reset credit）'
    throw new OpenAIQuotaError(`重置限额失败：上游返回 ${response.status}${reason}`, response.status)
  }
  const data = (await response.json().catch(() => null)) as { windows_reset?: number } | null
  return { windowsReset: typeof data?.windows_reset === 'number' ? data.windows_reset : 0 }
}
