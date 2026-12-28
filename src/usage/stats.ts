import { pool } from '../db/index'
import { config } from '../config'
import { clearExpiredAccountCooldowns } from '../accounts/scheduler'
import { cacheWriteCostMicros, resolvePrice, type TierPrice } from './pricing'
import { dayKeyInTz, startOfDayMs, startOfTodayMs } from '../time'
import { roundUsd } from '../wallet/money'

export interface DailyStat {
  day: string // YYYY-MM-DD (STATS_TIMEZONE, matches the dashboard "today" window)
  requests: number
  inputTokens: number
  outputTokens: number
  cacheCreateTokens: number
  cacheReadTokens: number
  cost: number
}

export interface ProviderStat {
  provider: string
  requests: number
  tokens: number
  inputTokens: number
  outputTokens: number
  cacheCreateTokens: number
  cacheReadTokens: number
  cost: number
}

export interface ModelStat {
  model: string
  requests: number
  tokens: number
  inputTokens: number
  outputTokens: number
  cacheCreateTokens: number
  cacheReadTokens: number
  cost: number
}

export interface KeyStat {
  id: string
  name: string
  ownerLabel: string | null
  requests: number
  tokens: number
  inputTokens: number
  outputTokens: number
  cacheCreateTokens: number
  cacheReadTokens: number
  cost: number
}

export interface StatsSummary {
  rangeDays: number
  totals: {
    requests: number
    inputTokens: number
    outputTokens: number
    cacheCreateTokens: number
    cacheReadTokens: number
    cost: number
  }
  daily: DailyStat[]
  byProvider: ProviderStat[]
  byModel: ModelStat[]
  byKey: KeyStat[]
}

export interface DashboardRecentLog {
  usageSource: string
  id: string
  ts: number
  provider: string
  model: string | null
  status: string
  errorCode: string | null
  errorMessage: string | null
  upstreamStatus: number | null
  attemptCount: number
  upstreamModel: string | null
  upstreamRequestId: string | null
  serviceTier: string | null
  reasoningEffort: string | null
  modelMismatch: boolean
  latencyMs: number | null
  firstTokenMs: number | null
  inputTokens: number
  outputTokens: number
  reasoningTokens: number
  cacheCreateTokens: number
  cacheCreate1hTokens?: number
  cacheCreate12hTokens?: number
  cacheReadTokens: number
  imageInputTokens: number
  imageCacheReadTokens: number
  imageOutputTokens: number
  geminiSearchCount?: number
  geminiSearchCost?: number
  imageCount: number
  imageSize: string | null
  imageModel: string | null
  videoSeconds: number
  videoResolution: string | null
  imageRequestCost: number
  videoCost: number
  cost: number
  baseCost: number
  billTo: string
  inputCost: number
  outputCost: number
  cacheCreateCost: number
  cacheReadCost: number
  imageInputCost: number
  imageCacheReadCost: number
  imageOutputCost: number
  inputPrice: number | null
  outputPrice: number | null
  cacheCreatePrice: number | null
  cacheCreate1hPrice?: number
  cacheCreate12hPrice?: number
  cacheReadPrice: number | null
  imageInputPrice: number | null
  imageCacheReadPrice: number | null
  imageOutputPrice: number | null
  apiKeyName: string | null
  accountName: string | null
  accountId: string | null
  requestInput: string | null
  sessionKeyHash: string | null
  sessionSource: string | null
}

export interface DashboardOverview {
  totals: {
    keyCount: number
    enabledKeyCount: number
    accountCount: number
    activeAccountCount: number
    coolingAccountCount: number
    disabledAccountCount: number
    errorAccountCount: number
    totalUsers: number
    activeUsers24h: number
    newUsers24h: number
    requestCount: number
    totalTokens: number
    totalCost: number
    requests24h: number
    tokens24h: number
    cost24h: number
    success24h: number
    avgLatencyMs24h: number
    rpm5m: number
    tpm5m: number
    tokens30d: number
    cost30d: number
  }
  daily: DailyStat[]
  byProvider: ProviderStat[]
}

export interface DashboardRecentLogsPage {
  page: number
  pageSize: number
  total: number
  logs: DashboardRecentLog[]
}

export interface DashboardRecentLogsFilter {
  provider?: string
  model?: string
  key?: string
  status?: 'success' | 'error'
  modelMismatch?: boolean
}

const MS_PER_DAY = 86_400_000

// All day-based stats bucket by config.STATS_TIMEZONE so the daily series, the
// range boundaries, and the dashboard "today" window (startOfTodayMs) share the
// same calendar-day definition. Passed to Postgres via `AT TIME ZONE` so the DB
// session timezone doesn't matter.
const STATS_TZ = config.STATS_TIMEZONE

interface StatsWindow { days: number; firstDay: string; start: number; end: number }
type ModelMetric = 'tokens' | 'requests' | 'cost'
const shiftDay = (day: string, offset: number) => new Date(Date.parse(`${day}T00:00:00Z`) + offset * MS_PER_DAY).toISOString().slice(0, 10)

export function statsWindow(days: number, startDate?: string, endDate?: string): StatsWindow {
  const valid = (day: string | undefined): day is string => !!day && /^[1-9]\d{3}-\d{2}-\d{2}$/.test(day)
    && Number.isFinite(Date.parse(`${day}T00:00:00Z`)) && new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) === day
  if ((startDate != null || endDate != null) && (!valid(startDate) || !valid(endDate))) throw new RangeError('请选择有效的开始和结束日期')
  const lastDay = endDate ?? dayKeyInTz(Date.now(), STATS_TZ)
  const firstDay = startDate ?? shiftDay(lastDay, 1 - clampDays(days))
  const count = Math.round((Date.parse(`${lastDay}T00:00:00Z`) - Date.parse(`${firstDay}T00:00:00Z`)) / MS_PER_DAY) + 1
  if (count < 1 || count > 366) throw new RangeError('日期范围须为 1–366 天，且结束日期不能早于开始日期')
  return { days: count, firstDay, start: startOfDayMs(firstDay, STATS_TZ), end: startOfDayMs(shiftDay(lastDay, 1), STATS_TZ) }
}

function clampDays(days: number): number {
  if (!Number.isFinite(days)) return 30
  return Math.max(1, Math.min(365, Math.floor(days)))
}

// pg returns NUMERIC and SUM(BIGINT) as strings to preserve precision. Most of
// our totals fit in JS Number safely, and downstream code expects numbers, so
// normalize each numeric column here.
function toNum(v: unknown): number {
  if (v === null || v === undefined) return 0
  if (typeof v === 'number') return v
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

function asDaily(row: Record<string, unknown>): DailyStat {
  return {
    day: row.day as string,
    requests: toNum(row.requests),
    inputTokens: toNum(row.inputtokens),
    outputTokens: toNum(row.outputtokens),
    cacheCreateTokens: toNum(row.cachecreatetokens),
    cacheReadTokens: toNum(row.cachereadtokens),
    cost: toNum(row.cost)
  }
}

function asProvider(row: Record<string, unknown>): ProviderStat {
  return {
    provider: row.provider as string,
    requests: toNum(row.requests),
    tokens: toNum(row.tokens),
    inputTokens: toNum(row.inputtokens),
    outputTokens: toNum(row.outputtokens),
    cacheCreateTokens: toNum(row.cachecreatetokens),
    cacheReadTokens: toNum(row.cachereadtokens),
    cost: toNum(row.cost)
  }
}

function asModel(row: Record<string, unknown>): ModelStat {
  return {
    model: row.model as string,
    requests: toNum(row.requests),
    tokens: toNum(row.tokens),
    inputTokens: toNum(row.inputtokens),
    outputTokens: toNum(row.outputtokens),
    cacheCreateTokens: toNum(row.cachecreatetokens),
    cacheReadTokens: toNum(row.cachereadtokens),
    cost: toNum(row.cost)
  }
}

function asKey(row: Record<string, unknown>): KeyStat {
  return {
    id: row.id as string,
    name: row.name as string,
    ownerLabel: (row.ownerlabel as string | null) ?? null,
    requests: toNum(row.requests),
    tokens: toNum(row.tokens),
    inputTokens: toNum(row.inputtokens),
    outputTokens: toNum(row.outputtokens),
    cacheCreateTokens: toNum(row.cachecreatetokens),
    cacheReadTokens: toNum(row.cachereadtokens),
    cost: toNum(row.cost)
  }
}

function asDashboardRecentLog(row: Record<string, unknown>): DashboardRecentLog {
  const provider = row.provider as string
  const model = (row.model as string | null) ?? null
  const ts = toNum(row.ts)
  const snapshot = row.billingprice as {
    geminiSearch?: { count: number; pricePer1k: number }
    price?: TierPrice | null
    imagePrice?: TierPrice | null
    imageBillingMode?: 'tokens' | 'per_image' | 'both'
    imageTool?: boolean
    cacheCreate1hTokens?: number
    cacheCreate12hTokens?: number
  } | null
  const price = snapshot?.price ?? resolvePrice(provider, model ?? '', ts)
  const inputTokens = toNum(row.inputtokens)
  const outputTokens = toNum(row.outputtokens)
  const reasoningTokens = toNum(row.reasoningtokens)
  const cacheCreateTokens = toNum(row.cachecreatetokens)
  const cacheCreate1hTokens = snapshot?.cacheCreate1hTokens
  const cacheCreate12hTokens = snapshot?.cacheCreate12hTokens
  const cacheReadTokens = toNum(row.cachereadtokens)
  const imageInputTokens = toNum(row.imageinputtokens)
  const imageCacheReadTokens = toNum(row.imagecachereadtokens)
  const imageOutputTokens = toNum(row.imageoutputtokens)
  const imageModel = (row.imagemodel as string | null) ?? null
  const imagePrice = snapshot?.imagePrice ?? (imageModel ? resolvePrice(provider, imageModel, ts) : price)
  const perImage = snapshot?.imageTool ? imagePrice?.imageRequest ?? price?.imageRequest : price?.imageRequest
  const flat = snapshot?.imageBillingMode === 'per_image' && perImage != null
  const textBilled = !flat || snapshot?.imageTool
  const imageCount = toNum(row.imagecount)
  const cost = toNum(row.cost)
  const rawBaseCost = toNum(row.basecost)
  const baseCost = rawBaseCost > 0 ? rawBaseCost : cost

  return {
    id: row.id as string,
    ts,
    provider,
    model,
    status: row.status as string,
    usageSource: typeof row.usagesource === 'string' ? row.usagesource : 'unknown',
    errorCode: (row.errorcode as string | null) ?? null,
    errorMessage: (row.errormessage as string | null) ?? null,
    upstreamStatus: row.upstreamstatus == null ? null : toNum(row.upstreamstatus),
    attemptCount: Math.max(1, toNum(row.attemptcount)),
    upstreamModel: (row.upstreammodel as string | null) ?? null,
    upstreamRequestId: (row.upstreamrequestid as string | null) ?? null,
    serviceTier: (row.servicetier as string | null) ?? null,
    reasoningEffort: (row.reasoningeffort as string | null) ?? null,
    modelMismatch: row.modelmismatch === true,
    latencyMs: row.latencyms == null ? null : toNum(row.latencyms),
    firstTokenMs: row.firsttokenms == null ? null : toNum(row.firsttokenms),
    inputTokens,
    outputTokens,
    reasoningTokens,
    cacheCreateTokens,
    ...(cacheCreate1hTokens !== undefined && price?.cacheWrite1h !== undefined
      ? { cacheCreate1hTokens, cacheCreate1hPrice: price.cacheWrite1h } : {}),
    ...(cacheCreate12hTokens !== undefined ? { cacheCreate12hTokens } : {}),
    cacheReadTokens,
    imageInputTokens,
    imageCacheReadTokens,
    imageOutputTokens,
    ...(snapshot?.geminiSearch ? {
      geminiSearchCount: snapshot.geminiSearch.count,
      geminiSearchCost: roundUsd(snapshot.geminiSearch.count * snapshot.geminiSearch.pricePer1k / 1000),
    } : {}),
    imageCount,
    imageSize: (row.imagesize as string | null) ?? null,
    imageModel,
    videoSeconds: toNum(row.videoseconds),
    videoResolution: (row.videoresolution as string | null) ?? null,
    imageRequestCost: snapshot?.imageBillingMode === 'tokens' ? 0 :
      roundUsd((provider === 'grsai' ? Number(imageCount > 0) : imageCount) * (perImage ?? 0)),
    videoCost: toNum(row.videoseconds) * (row.videoresolution === '1080p' ? price?.videoSecond1080 ?? 0
      : row.videoresolution === '768p' ? price?.videoSecond768 ?? 0 : price?.videoSecond480 ?? 0),
    cost,
    baseCost,
    billTo: (row.billto as string | null) ?? 'balance',
    inputCost: textBilled && price ? roundUsd((inputTokens * price.input) / 1_000_000) : 0,
    outputCost: textBilled && price ? roundUsd((outputTokens * price.output) / 1_000_000) : 0,
    cacheCreateCost: textBilled && price ? roundUsd(cacheWriteCostMicros({ cacheCreateTokens, cacheCreate12hTokens, cacheCreate1hTokens }, price) / 1_000_000) : 0,
    cacheReadCost: textBilled && price ? roundUsd((cacheReadTokens * price.cacheRead) / 1_000_000) : 0,
    imageInputCost: !flat && imagePrice ? roundUsd((imageInputTokens * (imagePrice.imageInput ?? 0)) / 1_000_000) : 0,
    imageCacheReadCost: !flat && imagePrice ? roundUsd((imageCacheReadTokens * (imagePrice.imageCacheRead ?? imagePrice.cacheRead)) / 1_000_000) : 0,
    imageOutputCost: !flat && imagePrice ? roundUsd((imageOutputTokens * (imagePrice.imageOutput ?? 0)) / 1_000_000) : 0,
    inputPrice: price?.input ?? null,
    outputPrice: price?.output ?? null,
    cacheCreatePrice: price?.cacheWrite ?? null,
    ...(cacheCreate12hTokens !== undefined && price ? { cacheCreate12hPrice: price.cacheWrite12h ?? price.cacheWrite } : {}),
    cacheReadPrice: price?.cacheRead ?? null,
    imageInputPrice: imagePrice?.imageInput ?? null,
    imageCacheReadPrice: imagePrice?.imageCacheRead ?? imagePrice?.cacheRead ?? null,
    imageOutputPrice: imagePrice?.imageOutput ?? null,
    apiKeyName: (row.apikeyname as string | null) ?? null,
    accountName: (row.accountname as string | null) ?? null,
    accountId: (row.accountid as string | null) ?? null,
    requestInput: (row.requestinput as string | null) ?? null,
    sessionKeyHash: (row.sessionkeyhash as string | null) ?? null,
    sessionSource: (row.sessionsource as string | null) ?? null
  }
}

/**
 * Per-day usage for the last `days` days, bucketed by STATS_TIMEZONE. Returns
 * a contiguous series with zero-filled gaps so the chart has no holes.
 */
export async function dailyStats(days: number, window = statsWindow(days)): Promise<DailyStat[]> {
  const range = window.days
  const since = window.start
  const { rows } = await pool.query<Record<string, unknown>>(
    `SELECT to_char(to_timestamp(ts / 1000) AT TIME ZONE $2, 'YYYY-MM-DD') AS day,
            COUNT(*) AS requests,
            COALESCE(SUM(input_tokens + image_input_tokens), 0) AS inputTokens,
            COALESCE(SUM(output_tokens + image_output_tokens), 0) AS outputTokens,
            COALESCE(SUM(cache_create_tokens), 0) AS cacheCreateTokens,
            COALESCE(SUM(cache_read_tokens + image_cache_read_tokens), 0) AS cacheReadTokens,
            COALESCE(SUM(cost), 0) AS cost
     FROM usage_logs
     WHERE ts >= $1 AND ts < $3
     GROUP BY day
     ORDER BY day`,
    [since, STATS_TZ, window.end]
  )
  const byDay = new Map(rows.map((r) => [r.day as string, asDaily(r)]))
  const out: DailyStat[] = []
  for (let i = range - 1; i >= 0; i--) {
    const day = shiftDay(window.firstDay, range - 1 - i)
    out.push(
      byDay.get(day) ?? {
        day,
        requests: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheCreateTokens: 0,
        cacheReadTokens: 0,
        cost: 0
      }
    )
  }
  return out
}

export async function statsByProvider(days: number, window = statsWindow(days)): Promise<ProviderStat[]> {
  const since = window.start
  const { rows } = await pool.query<Record<string, unknown>>(
    `SELECT provider,
            COUNT(*) AS requests,
            COALESCE(SUM(input_tokens + output_tokens + cache_create_tokens + cache_read_tokens + image_input_tokens + image_output_tokens + image_cache_read_tokens), 0) AS tokens,
            COALESCE(SUM(input_tokens + image_input_tokens), 0) AS inputTokens,
            COALESCE(SUM(output_tokens + image_output_tokens), 0) AS outputTokens,
            COALESCE(SUM(cache_create_tokens), 0) AS cacheCreateTokens,
            COALESCE(SUM(cache_read_tokens + image_cache_read_tokens), 0) AS cacheReadTokens,
            COALESCE(SUM(cost), 0) AS cost
     FROM usage_logs
     WHERE ts >= $1 AND ts < $2
     GROUP BY provider
     ORDER BY tokens DESC`,
    [since, window.end]
  )
  return rows.map(asProvider)
}

export async function statsByModel(days: number, limit = 10, window = statsWindow(days), metric: ModelMetric = 'tokens'): Promise<ModelStat[]> {
  const since = window.start
  const orderBy = ({ tokens: 'tokens', requests: 'requests', cost: 'cost' } as const)[metric] ?? 'tokens'
  const { rows } = await pool.query<Record<string, unknown>>(
    `SELECT COALESCE(model, '(unknown)') AS model,
            COUNT(*) AS requests,
            COALESCE(SUM(input_tokens + output_tokens + cache_create_tokens + cache_read_tokens + image_input_tokens + image_output_tokens + image_cache_read_tokens), 0) AS tokens,
            COALESCE(SUM(input_tokens + image_input_tokens), 0) AS inputTokens,
            COALESCE(SUM(output_tokens + image_output_tokens), 0) AS outputTokens,
            COALESCE(SUM(cache_create_tokens), 0) AS cacheCreateTokens,
            COALESCE(SUM(cache_read_tokens + image_cache_read_tokens), 0) AS cacheReadTokens,
            COALESCE(SUM(cost), 0) AS cost
     FROM usage_logs
     WHERE ts >= $1 AND ts < $3
     GROUP BY model
     ORDER BY ${orderBy} DESC, model ASC
     LIMIT $2`,
    [since, limit, window.end]
  )
  return rows.map(asModel)
}

export async function statsByKey(days: number, window = statsWindow(days)): Promise<KeyStat[]> {
  const since = window.start
  const { rows } = await pool.query<Record<string, unknown>>(
    `SELECT api_keys.id AS id,
            api_keys.name AS name,
            api_keys.owner_label AS ownerLabel,
            COUNT(usage_logs.id) AS requests,
            COALESCE(SUM(usage_logs.input_tokens + usage_logs.output_tokens + usage_logs.cache_create_tokens + usage_logs.cache_read_tokens + usage_logs.image_input_tokens + usage_logs.image_output_tokens + usage_logs.image_cache_read_tokens), 0) AS tokens,
            COALESCE(SUM(usage_logs.input_tokens + usage_logs.image_input_tokens), 0) AS inputTokens,
            COALESCE(SUM(usage_logs.output_tokens + usage_logs.image_output_tokens), 0) AS outputTokens,
            COALESCE(SUM(usage_logs.cache_create_tokens), 0) AS cacheCreateTokens,
            COALESCE(SUM(usage_logs.cache_read_tokens + usage_logs.image_cache_read_tokens), 0) AS cacheReadTokens,
            COALESCE(SUM(usage_logs.cost), 0) AS cost
     FROM api_keys
     LEFT JOIN usage_logs
            ON usage_logs.api_key_id = api_keys.id
           AND usage_logs.ts >= $1 AND usage_logs.ts < $2
     GROUP BY api_keys.id
     ORDER BY tokens DESC, name`,
    [since, window.end]
  )
  return rows.map(asKey)
}

export async function statsSummary(days: number, options: { startDate?: string; endDate?: string; orderBy?: ModelMetric } = {}): Promise<StatsSummary> {
  const window = statsWindow(days, options.startDate, options.endDate)
  const range = window.days
  const since = window.start
  const { rows } = await pool.query<Record<string, unknown>>(
    `SELECT COUNT(*) AS requests,
            COALESCE(SUM(input_tokens + image_input_tokens), 0) AS inputTokens,
            COALESCE(SUM(output_tokens + image_output_tokens), 0) AS outputTokens,
            COALESCE(SUM(cache_create_tokens), 0) AS cacheCreateTokens,
            COALESCE(SUM(cache_read_tokens + image_cache_read_tokens), 0) AS cacheReadTokens,
            COALESCE(SUM(cost), 0) AS cost
     FROM usage_logs WHERE ts >= $1 AND ts < $2`,
    [since, window.end]
  )
  const r = rows[0] ?? {}
  const totals = {
    requests: toNum(r.requests),
    inputTokens: toNum(r.inputtokens),
    outputTokens: toNum(r.outputtokens),
    cacheCreateTokens: toNum(r.cachecreatetokens),
    cacheReadTokens: toNum(r.cachereadtokens),
    cost: toNum(r.cost)
  }
  const [daily, byProvider, byModel, byKey] = await Promise.all([
    dailyStats(range, window),
    statsByProvider(range, window),
    statsByModel(range, 10, window, options.orderBy),
    statsByKey(range, window)
  ])
  return { rangeDays: range, totals, daily, byProvider, byModel, byKey }
}

/** Compact, mixed-source data used by the dashboard landing page. */
export async function dashboardOverview(): Promise<DashboardOverview> {
  const now = Date.now()
  await clearExpiredAccountCooldowns(now)
  // "Today" = since midnight in STATS_TIMEZONE, not a rolling 24h window.
  // The *24h field names are kept as-is; they now carry calendar-today figures.
  const sinceToday = startOfTodayMs()
  const since5m = now - 5 * 60_000
  const since30d = now - 30 * MS_PER_DAY

  const totalsRes = await pool.query<Record<string, unknown>>(
    `SELECT
       (SELECT COUNT(*) FROM api_keys) AS keyCount,
       (SELECT COUNT(*) FROM api_keys WHERE enabled = TRUE) AS enabledKeyCount,
       (SELECT COUNT(*) FROM accounts) AS accountCount,
       (SELECT COUNT(*) FROM accounts
          WHERE status != 'disabled'
            AND (cooldown_until IS NULL OR cooldown_until <= $1)) AS activeAccountCount,
       (SELECT COUNT(*) FROM accounts
          WHERE status != 'disabled'
            AND cooldown_until IS NOT NULL
            AND cooldown_until > $2) AS coolingAccountCount,
       (SELECT COUNT(*) FROM accounts WHERE status = 'disabled') AS disabledAccountCount,
       (SELECT COUNT(*) FROM accounts WHERE status = 'error') AS errorAccountCount,
       (SELECT COUNT(*) FROM users) AS totalUsers,
       (SELECT COUNT(DISTINCT user_id) FROM usage_logs WHERE ts >= $3 AND user_id IS NOT NULL) AS activeUsers24h,
       (SELECT COUNT(*) FROM users WHERE created_at >= $3) AS newUsers24h,
       (SELECT COUNT(*) FROM usage_logs) AS requestCount,
       (SELECT COALESCE(SUM(input_tokens + output_tokens + cache_create_tokens + cache_read_tokens + image_input_tokens + image_output_tokens + image_cache_read_tokens), 0)
          FROM usage_logs) AS totalTokens,
       (SELECT COALESCE(SUM(cost), 0) FROM usage_logs) AS totalCost,
       (SELECT COUNT(*) FROM usage_logs WHERE ts >= $3) AS requests24h,
       (SELECT COALESCE(SUM(input_tokens + output_tokens + cache_create_tokens + cache_read_tokens + image_input_tokens + image_output_tokens + image_cache_read_tokens), 0)
          FROM usage_logs WHERE ts >= $3) AS tokens24h,
       (SELECT COALESCE(SUM(cost), 0) FROM usage_logs WHERE ts >= $3) AS cost24h,
       (SELECT COUNT(*) FROM usage_logs WHERE ts >= $3 AND status = 'success') AS success24h,
       (SELECT COALESCE(AVG(latency_ms), 0)
          FROM usage_logs WHERE ts >= $3 AND latency_ms IS NOT NULL) AS avgLatencyMs24h,
       (SELECT COUNT(*) / 5.0 FROM usage_logs WHERE ts >= $4) AS rpm5m,
       (SELECT COALESCE(SUM(input_tokens + output_tokens + cache_create_tokens + cache_read_tokens + image_input_tokens + image_output_tokens + image_cache_read_tokens), 0) / 5.0
          FROM usage_logs WHERE ts >= $4) AS tpm5m,
       (SELECT COALESCE(SUM(input_tokens + output_tokens + cache_create_tokens + cache_read_tokens + image_input_tokens + image_output_tokens + image_cache_read_tokens), 0)
          FROM usage_logs WHERE ts >= $5) AS tokens30d,
       (SELECT COALESCE(SUM(cost), 0)
          FROM usage_logs WHERE ts >= $5) AS cost30d`,
    [now, now, sinceToday, since5m, since30d]
  )
  const t = totalsRes.rows[0] ?? {}
  const totals: DashboardOverview['totals'] = {
    keyCount: toNum(t.keycount),
    enabledKeyCount: toNum(t.enabledkeycount),
    accountCount: toNum(t.accountcount),
    activeAccountCount: toNum(t.activeaccountcount),
    coolingAccountCount: toNum(t.coolingaccountcount),
    disabledAccountCount: toNum(t.disabledaccountcount),
    errorAccountCount: toNum(t.erroraccountcount),
    totalUsers: toNum(t.totalusers),
    activeUsers24h: toNum(t.activeusers24h),
    newUsers24h: toNum(t.newusers24h),
    requestCount: toNum(t.requestcount),
    totalTokens: toNum(t.totaltokens),
    totalCost: toNum(t.totalcost),
    requests24h: toNum(t.requests24h),
    tokens24h: toNum(t.tokens24h),
    cost24h: toNum(t.cost24h),
    success24h: toNum(t.success24h),
    avgLatencyMs24h: Math.round(toNum(t.avglatencyms24h)),
    rpm5m: toNum(t.rpm5m),
    tpm5m: toNum(t.tpm5m),
    tokens30d: toNum(t.tokens30d),
    cost30d: toNum(t.cost30d)
  }

  const [daily, byProvider] = await Promise.all([dailyStats(14), statsByProvider(30)])

  return { totals, daily, byProvider }
}

export async function dashboardRecentLogs(
  page = 1,
  pageSize = 10,
  filters: DashboardRecentLogsFilter = {}
): Promise<DashboardRecentLogsPage> {
  const safePage = Math.max(1, Math.floor(Number.isFinite(page) ? page : 1))
  const safePageSize = Math.max(1, Math.min(100, Math.floor(Number.isFinite(pageSize) ? pageSize : 10)))
  const offset = (safePage - 1) * safePageSize
  const where: string[] = []
  const params: unknown[] = []

  const addParam = (value: unknown): string => {
    params.push(value)
    return `$${params.length}`
  }

  const provider = filters.provider?.trim()
  if (provider) {
    where.push(`usage_logs.provider = ${addParam(provider)}`)
  }

  const model = filters.model?.trim()
  if (model) {
    where.push(`usage_logs.model ILIKE ${addParam(`%${model}%`)}`)
  }

  const key = filters.key?.trim()
  if (key) {
    const keyParam = addParam(`%${key}%`)
    where.push(`(api_keys.name ILIKE ${keyParam} OR api_keys.key_prefix ILIKE ${keyParam} OR usage_logs.api_key_id ILIKE ${keyParam})`)
  }

  if (filters.status) {
    where.push(`usage_logs.status = ${addParam(filters.status)}`)
  }

  if (filters.modelMismatch !== undefined) {
    where.push(`usage_logs.model_mismatch = ${addParam(filters.modelMismatch)}`)
  }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''
  const logsParams = [...params, safePageSize, offset]

  const [totalRes, logsRes] = await Promise.all([
    pool.query<Record<string, unknown>>(
      `SELECT COUNT(*) AS total
       FROM usage_logs
       LEFT JOIN api_keys ON api_keys.id = usage_logs.api_key_id
       ${whereSql}`,
      params
    ),
    pool.query<Record<string, unknown>>(
      `SELECT usage_logs.id AS id,
              usage_logs.ts AS ts,
              usage_logs.provider AS provider,
              usage_logs.model AS model,
              usage_logs.status AS status,
              usage_logs.usage_source AS usageSource,
              usage_logs.error_code AS errorCode,
              usage_logs.error_message AS errorMessage,
              usage_logs.upstream_status AS upstreamStatus,
              usage_logs.upstream_request_id AS upstreamRequestId,
              usage_logs.service_tier AS serviceTier,
              usage_logs.reasoning_effort AS reasoningEffort,
              usage_logs.billing_price AS billingPrice,
              usage_logs.attempt_count AS attemptCount,
              usage_logs.upstream_model AS upstreamModel,
              usage_logs.model_mismatch AS modelMismatch,
              usage_logs.account_id AS accountId,
              usage_logs.latency_ms AS latencyMs,
              usage_logs.first_token_ms AS firstTokenMs,
              usage_logs.input_tokens AS inputTokens,
              usage_logs.output_tokens AS outputTokens,
              usage_logs.reasoning_tokens AS reasoningTokens,
              usage_logs.cache_create_tokens AS cacheCreateTokens,
              usage_logs.cache_read_tokens AS cacheReadTokens,
              usage_logs.image_input_tokens AS imageInputTokens,
              usage_logs.image_cache_read_tokens AS imageCacheReadTokens,
              usage_logs.image_output_tokens AS imageOutputTokens,
              usage_logs.image_count AS imageCount,
              usage_logs.image_size AS imageSize,
              usage_logs.image_model AS imageModel,
              usage_logs.video_seconds AS videoSeconds,
              usage_logs.video_resolution AS videoResolution,
              usage_logs.cost AS cost,
              usage_logs.base_cost AS baseCost,
              usage_logs.bill_to AS billTo,
              usage_logs.request_input AS requestInput,
              usage_logs.session_key_hash AS sessionKeyHash,
              usage_logs.session_source AS sessionSource,
              api_keys.name AS apiKeyName,
              accounts.name AS accountName
       FROM usage_logs
       LEFT JOIN api_keys ON api_keys.id = usage_logs.api_key_id
       LEFT JOIN accounts ON accounts.id = usage_logs.account_id
       ${whereSql}
       ORDER BY usage_logs.ts DESC, usage_logs.id DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      logsParams
    )
  ])

  return {
    page: safePage,
    pageSize: safePageSize,
    total: toNum(totalRes.rows[0]?.total),
    logs: logsRes.rows.map(asDashboardRecentLog)
  }
}

/** Convenience query for the failure-tracing API and operational tooling. */
export async function listFailedRequests(
  page = 1,
  pageSize = 20,
  filters: Omit<DashboardRecentLogsFilter, 'status'> = {}
): Promise<DashboardRecentLogsPage> {
  return dashboardRecentLogs(page, pageSize, { ...filters, status: 'error' })
}
