export type AccountQuotaWindowKey =
  | 'hourly'
  | 'weekly'
  | 'weekly_sonnet'
  | 'weekly_fable'
  | 'primary'
  | 'secondary'
  | 'model'

export interface AccountQuotaWindow {
  model?: string
  key: AccountQuotaWindowKey
  label: string
  usedPercent: number | null
  resetAt: number | null
  exceeded: boolean
}

export interface AccountQuotaSnapshot {
  source: 'claude' | 'openai' | 'minimax' | 'antigravity'
  updatedAt: number
  windows: AccountQuotaWindow[]
  /**
   * OpenAI only: number of rate-limit reset credits available to consume.
   * Sourced from the ChatGPT `wham/usage` endpoint (not relay headers), so it's
   * only populated by the explicit quota query, not passive header scraping.
   */
  resetCredits?: number | null
}

function headerNumber(headers: Headers, name: string): number | null {
  const value = headers.get(name)
  if (!value) return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function parseEpochMs(raw: string | null): number | null {
  if (!raw) return null
  const n = Number(raw.trim())
  if (!Number.isFinite(n) || n <= 0) return null
  return n > 10_000_000_000 ? Math.trunc(n) : Math.trunc(n * 1000)
}

function parseTimeMs(raw: string | null | undefined): number | null {
  if (!raw) return null
  const epoch = parseEpochMs(raw)
  if (epoch != null) return epoch
  const parsed = Date.parse(raw)
  return Number.isFinite(parsed) ? parsed : null
}

function resetAfter(headers: Headers, name: string, now: number): number | null {
  const seconds = headerNumber(headers, name)
  return seconds == null || seconds < 0 ? null : now + seconds * 1000
}

function percentFromUtilization(value: number | null): number | null {
  if (value == null) return null
  const percent = value <= 1 ? value * 100 : value
  return Math.max(0, Math.min(100, percent))
}

function percentFromLimitRemaining(limit: number | null, remaining: number | null): number | null {
  if (limit == null || remaining == null || limit <= 0) return null
  return Math.max(0, Math.min(100, ((limit - remaining) / limit) * 100))
}

function percentFromPercent(value: number | null): number | null {
  if (value == null) return null
  return Math.max(0, Math.min(100, value))
}

function parseClaudeQuota(headers: Headers, now: number): AccountQuotaSnapshot | null {
  const specs = [
    { key: 'hourly' as const, label: '5小时', prefix: 'anthropic-ratelimit-unified-5h-' },
    { key: 'weekly' as const, label: '7天', prefix: 'anthropic-ratelimit-unified-7d-' },
    { key: 'weekly_fable' as const, label: '7天 Fable', prefix: 'anthropic-ratelimit-unified-7d_oi-' },
  ]
  const windows = specs.flatMap<AccountQuotaWindow>((spec) => {
    const utilization = headerNumber(headers, `${spec.prefix}utilization`)
    const resetAt = parseEpochMs(headers.get(`${spec.prefix}reset`))
    const exceeded = headers.get(`${spec.prefix}surpassed-threshold`)?.toLowerCase() === 'true'
    if (utilization == null && resetAt == null && !exceeded) return []
    const usedPercent = percentFromUtilization(utilization)
    return [
      {
        key: spec.key,
        label: spec.label,
        usedPercent,
        resetAt,
        exceeded: exceeded || (usedPercent != null && usedPercent >= 100),
      },
    ]
  })

  if (windows.length) return { source: 'claude', updatedAt: now, windows }

  const tokenUsedPercent = percentFromLimitRemaining(
    headerNumber(headers, 'anthropic-ratelimit-tokens-limit'),
    headerNumber(headers, 'anthropic-ratelimit-tokens-remaining'),
  )
  const tokenResetAt = parseTimeMs(headers.get('anthropic-ratelimit-tokens-reset'))
  if (tokenUsedPercent != null || tokenResetAt != null) {
    return {
      source: 'claude',
      updatedAt: now,
      windows: [
        {
          key: 'primary',
          label: 'Token',
          usedPercent: tokenUsedPercent,
          resetAt: tokenResetAt,
          exceeded: tokenUsedPercent != null && tokenUsedPercent >= 100,
        },
      ],
    }
  }

  return null
}

interface ClaudeOAuthUsageWindow {
  utilization?: unknown
  resets_at?: unknown
}

function readClaudeOAuthWindow(
  body: Record<string, unknown>,
  field: string,
  key: Extract<AccountQuotaWindowKey, 'hourly' | 'weekly' | 'weekly_sonnet' | 'weekly_fable'>,
  label: string,
): AccountQuotaWindow[] {
  const raw = body[field]
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return []
  const row = raw as ClaudeOAuthUsageWindow
  const utilization = typeof row.utilization === 'number' && Number.isFinite(row.utilization) && row.utilization >= 0
    ? row.utilization : null
  const resetAt = typeof row.resets_at === 'string' ? parseTimeMs(row.resets_at) : null
  if (utilization == null && resetAt == null) return []
  const usedPercent = percentFromPercent(utilization)
  return [
    {
      key,
      label,
      usedPercent,
      resetAt,
      exceeded: usedPercent != null && usedPercent >= 100,
    },
  ]
}

export function extractClaudeOAuthUsageQuota(
  body: unknown,
  now = Date.now(),
): AccountQuotaSnapshot | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null
  const row = body as Record<string, unknown>
  const windows = [
    ...readClaudeOAuthWindow(row, 'five_hour', 'hourly', '5小时'),
    ...readClaudeOAuthWindow(row, 'seven_day', 'weekly', '7天'),
    ...readClaudeOAuthWindow(row, 'seven_day_sonnet', 'weekly_sonnet', '7天 Sonnet'),
    ...readClaudeOAuthWindow(row, 'seven_day_overage_included', 'weekly_fable', '7天 Fable'),
  ]
  return windows.length ? { source: 'claude', updatedAt: now, windows } : null
}

interface CodexRawWindow {
  usedPercent: number | null
  resetAt: number | null
  windowMinutes: number | null
  hasData: boolean
}

function readCodexWindow(headers: Headers, prefix: string, now: number): CodexRawWindow {
  const usedPercent = percentFromPercent(headerNumber(headers, `${prefix}-used-percent`))
  const resetAt =
    resetAfter(headers, `${prefix}-reset-after-seconds`, now) ??
    parseEpochMs(headers.get(`${prefix}-reset-at`))
  const windowMinutes = headerNumber(headers, `${prefix}-window-minutes`)
  return {
    usedPercent,
    resetAt,
    windowMinutes,
    hasData: usedPercent != null || resetAt != null || windowMinutes != null,
  }
}

function codexQuotaWindow(
  key: Extract<AccountQuotaWindowKey, 'hourly' | 'weekly'>,
  raw: CodexRawWindow,
): AccountQuotaWindow[] {
  if (!raw.hasData) return []
  const label = key === 'hourly' ? '5小时' : '7天'
  return [
    {
      key,
      label,
      usedPercent: raw.usedPercent,
      resetAt: raw.resetAt,
      exceeded: raw.usedPercent != null && raw.usedPercent >= 100,
    },
  ]
}

function parseOpenAIQuota(headers: Headers, now: number): AccountQuotaSnapshot | null {
  const primary = readCodexWindow(headers, 'x-codex-primary', now)
  const secondary = readCodexWindow(headers, 'x-codex-secondary', now)
  if (!primary.hasData && !secondary.hasData) return null

  let primaryIs5h = false
  if (primary.windowMinutes != null && secondary.windowMinutes != null) {
    primaryIs5h = primary.windowMinutes < secondary.windowMinutes
  } else if (primary.windowMinutes != null) {
    primaryIs5h = primary.windowMinutes <= 360
  } else if (secondary.windowMinutes != null) {
    primaryIs5h = secondary.windowMinutes > 360
  }

  // Codex used to omit window-minutes; sub2api treats that legacy shape as
  // primary=7d and secondary=5h.
  const fiveHour = primaryIs5h ? primary : secondary
  const sevenDay = primaryIs5h ? secondary : primary
  const windows = [
    ...codexQuotaWindow('hourly', fiveHour),
    ...codexQuotaWindow('weekly', sevenDay),
  ]

  return windows.length ? { source: 'openai', updatedAt: now, windows } : null
}

export function extractAccountQuota(
  provider: string,
  headers: Headers,
  now = Date.now(),
): AccountQuotaSnapshot | null {
  if (provider === 'claude') return parseClaudeQuota(headers, now)
  if (provider === 'openai') return parseOpenAIQuota(headers, now)
  return null
}

/**
 * True when a quota window applies to the whole account. Fable's 7d_oi window
 * is model-scoped, so it is useful for display but must not pause an account
 * that can still serve non-Fable Claude models.
 */
export function isAccountScopedQuotaWindow(window: AccountQuotaWindow): boolean {
  return window.key !== 'weekly_fable' && window.key !== 'model'
}

// A successful OAuth usage request can still be partial, or describe an
// exhausted window with no reset time. Neither proves the account recovered.
export function claudeQuotaRecovered(quota: AccountQuotaSnapshot | null | undefined, threshold: number): boolean {
  if (quota?.source !== 'claude') return false
  const ceiling = threshold > 0 ? Math.min(100, threshold) : 100
  const recovered = (window: AccountQuotaWindow) => !window.exceeded && window.usedPercent != null &&
    Number.isFinite(window.usedPercent) && window.usedPercent >= 0 && window.usedPercent < ceiling
  return ['hourly', 'weekly'].every(key => quota.windows.some(w => w.key === key && recovered(w))) &&
    quota.windows.every(w => !isAccountScopedQuotaWindow(w) || recovered(w))
}

export function quotaWindowPauseUntil(window: AccountQuotaWindow, thresholdPercent: number, now = Date.now()): number | null {
  if (window.resetAt == null || window.resetAt <= now) return null
  return window.exceeded || (thresholdPercent > 0 && window.usedPercent != null && window.usedPercent >= thresholdPercent) ? window.resetAt : null
}

/**
 * True when an upstream explicitly reports a model-scoped quota window below
 * the recovery threshold (e.g. after reset credits or window rollover). A
 * missing utilization never counts as recovered.
 */
export function isQuotaWindowRecovered(
  window: AccountQuotaWindow,
  thresholdPercent = 100,
): boolean {
  if (window.exceeded || window.usedPercent == null || !Number.isFinite(window.usedPercent) || window.usedPercent < 0) {
    return false
  }
  const ceiling = Number.isFinite(thresholdPercent) && thresholdPercent > 0
    ? Math.min(95, thresholdPercent)
    : 95
  return window.usedPercent < ceiling
}

/**
 * Latest breached window reset that should pause the account, given a usage
 * threshold. A window pauses when the upstream already marks it `exceeded`, or
 * when its `usedPercent` has reached `thresholdPercent`. Returns null if none.
 *
 * `thresholdPercent`: 1–100 lowers the bar for an early pause; 0 disables the
 * early pause (genuinely exceeded windows still pause, so a rate-limited account
 * is never kept in rotation).
 */
export function quotaPauseUntil(
  quota: AccountQuotaSnapshot | null | undefined,
  thresholdPercent = 100,
  now = Date.now(),
): number | null {
  if (!quota) return null
  const threshold = Number.isFinite(thresholdPercent) ? thresholdPercent : 100
  const resetTimes = quota.windows
    .filter(isAccountScopedQuotaWindow)
    .filter((window) => {
      if (window.resetAt == null || window.resetAt <= now) return false
      if (window.exceeded) return true
      return threshold > 0 && window.usedPercent != null && window.usedPercent >= threshold
    })
    .map((window) => window.resetAt!)
  return resetTimes.length ? Math.max(...resetTimes) : null
}

/** Legacy helper: pause only on windows the upstream marks exceeded. */
export function quotaCooldownUntil(
  quota: AccountQuotaSnapshot | null | undefined,
  now = Date.now(),
): number | null {
  return quotaPauseUntil(quota, 100, now)
}

/**
 * Per-account auto-pause override stored in `metadata.autopausePercent`:
 * undefined → inherit the global default; 0 → disabled (no early pause);
 * 1–100 → this account's own threshold. Returns null when no override is set.
 */
export function accountAutopausePercent(metadata: unknown): number | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null
  const raw = (metadata as { autopausePercent?: unknown }).autopausePercent
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null
  return Math.max(0, Math.min(100, Math.trunc(raw)))
}

/** Effective threshold for an account: its override if set, else the global default. */
export function resolveAutopausePercent(metadata: unknown, globalPercent: number): number {
  const override = accountAutopausePercent(metadata)
  return override == null ? globalPercent : override
}

function isQuotaWindow(value: unknown): value is AccountQuotaWindow {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const row = value as Partial<AccountQuotaWindow>
  const keys: AccountQuotaWindowKey[] = [
    'hourly',
    'weekly',
    'weekly_sonnet',
    'weekly_fable',
    'primary',
    'secondary',
    'model',
  ]
  return (
    typeof row.key === 'string' &&
    keys.includes(row.key as AccountQuotaWindowKey) &&
    typeof row.label === 'string' &&
    (row.key !== 'model' || (typeof row.model === 'string' && row.model.length > 0)) &&
    (typeof row.usedPercent === 'number' || row.usedPercent === null) &&
    (typeof row.resetAt === 'number' || row.resetAt === null) &&
    typeof row.exceeded === 'boolean'
  )
}

export function accountQuotaFromMetadata(metadata: unknown): AccountQuotaSnapshot | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null
  // Reset credits are persisted separately from the window snapshot because the
  // relay's header-scrape path rewrites `metadata.quota` on every request and
  // would otherwise drop them. Overlay the standalone count on read.
  const standaloneCredits = (metadata as { openaiResetCredits?: unknown }).openaiResetCredits
  const resetCreditsOverride =
    typeof standaloneCredits === 'number' ? Math.max(0, Math.trunc(standaloneCredits)) : null

  const quota = (metadata as { quota?: unknown }).quota
  if (!quota || typeof quota !== 'object' || Array.isArray(quota)) {
    // No window snapshot yet, but we may still know the credit balance.
    return resetCreditsOverride == null
      ? null
      : { source: 'openai', updatedAt: 0, windows: [], resetCredits: resetCreditsOverride }
  }
  const row = quota as Partial<AccountQuotaSnapshot>
  if (row.source !== 'claude' && row.source !== 'openai' && row.source !== 'minimax' && row.source !== 'antigravity') return null
  if (typeof row.updatedAt !== 'number' || !Array.isArray(row.windows)) return null
  const windows = row.windows.filter(isQuotaWindow)
  const inlineCredits = typeof row.resetCredits === 'number' ? row.resetCredits : null
  const resetCredits = resetCreditsOverride ?? inlineCredits
  // Keep the snapshot when reset credits are known even if no windows reported,
  // so the dashboard can still surface the credit balance for an idle account.
  if (!windows.length && resetCredits == null) return null
  // Only attach resetCredits when known — keeps non-OpenAI snapshots clean.
  return resetCredits == null
    ? { source: row.source, updatedAt: row.updatedAt, windows }
    : { source: row.source, updatedAt: row.updatedAt, windows, resetCredits }
}
