const providers = new Set(['kimi', 'zhipu', 'qwen', 'minimax', 'xiaomi', 'deepseek'])
const exhausted = /insufficient[_ ](?:balance|quota)|余额不足|额度.{0,12}(?:耗尽|用尽|用完)|套餐.{0,12}(?:耗尽|用尽)|已达到.{0,16}使用上限|quota.{0,20}(?:exhaust|exceed)|weekly.limit|daily.limit/i
const frequency = /请求频率|访问频率|速率限制|请求过于频繁|too many requests|rate[_ ]limit|concurren(?:t|cy).{0,40}limit|overloaded/i
const ZHIPU_QUOTA_RESET_PATTERN = /将在\s*(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})\s*重置/
const ZHIPU_QUOTA_RESET_MAX_AHEAD_MS = 35 * 24 * 60 * 60_000

function extractErrorField(text: string): { code: string; message: string } {
  try {
    const parsed = JSON.parse(text) as { error?: { code?: unknown; message?: unknown } }
    return {
      code: parsed?.error?.code != null ? String(parsed.error.code).trim() : '',
      message: typeof parsed?.error?.message === 'string' ? parsed.error.message : '',
    }
  } catch {
    return { code: '', message: '' }
  }
}

/**
 * Parses Zhipu Coding Plan 429 quota-exhaustion reset timestamps (e.g. error
 * 1308 / 1310: "您的限额将在 2026-12-07 18:05:04 重置") in fixed Beijing UTC+8.
 * Returns null when absent, in the past, or beyond the 35-day sanity cap.
 */
export function parseZhipuQuotaResetTime(text: string, now = Date.now()): number | null {
  if (!text) return null
  const { message } = extractErrorField(text)
  const source = message.trim() ? message : text
  const match = ZHIPU_QUOTA_RESET_PATTERN.exec(source)
  if (!match?.[1] || !match[2]) return null
  const resetAt = Date.parse(`${match[1]}T${match[2]}+08:00`)
  if (!Number.isFinite(resetAt) || resetAt <= now || resetAt - now > ZHIPU_QUOTA_RESET_MAX_AHEAD_MS) {
    return null
  }
  return resetAt
}

export function isCNQuotaExhausted(provider: string, status: number, text: string): boolean {
  if (!providers.has(provider) || ![402, 403, 429].includes(status)) return false
  if (exhausted.test(text)) return true
  if (provider === 'zhipu' && status === 429) {
    const { code } = extractErrorField(text)
    if (code === '1308' || code === '1310') return true
  }
  return false
}

/** Only strong provider-local frequency evidence overrides the generic cooldown. */
export function isCNFrequencyLimit(provider: string, status: number, text: string): boolean {
  if (!providers.has(provider) || isCNQuotaExhausted(provider, status, text)) return false
  if (status === 403) {
    if (provider !== 'kimi') return false
    const { message } = extractErrorField(text)
    const normalized = (message || text).replace(/\s+/g, ' ').trim()
    return normalized === "You've reached your concurrent request limit. Please wait for your ongoing requests to finish and try again."
  }
  if (status !== 429) return false
  if (frequency.test(text)) return true
  if (provider !== 'zhipu') return false
  if (text.includes('访问量过大')) return true
  return extractErrorField(text).code === '1305'
}
