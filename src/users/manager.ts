import { createHash, randomBytes } from 'node:crypto'
import bcrypt from 'bcryptjs'
import { pool } from '../db/index'
import { microsToUsd } from '../wallet/money'
import { config } from '../config'
import { dayKeyInTz, startOfDayMs, startOfTodayMs } from '../time'
import { publicModelProvider } from '../providers/publicIdentity'
import { userPasswordSchema } from '../auth/password'

const INVITE_TTL_MS = 7 * 24 * 60 * 60_000
const BCRYPT_ROUNDS = 10

export class UserManagerError extends Error {
  constructor(
    message: string,
    public readonly statusCode = 400
  ) {
    super(message)
  }
}

export interface UserView {
  id: string
  email: string
  name: string
  status: 'active' | 'disabled'
  concurrencyLimit: number | null
  balanceMicros: number
  balance: number
  acceptedAt: number | null
  lastLoginAt: number | null
  createdAt: number
}

export interface UserListRow extends UserView {
  keyCount: number
  requestCount: number
  totalCost: number
  isAdmin: boolean
}

export interface InviteResult {
  user: UserView
  token: string
  expiresAt: number
}

export interface UserUsageLog {
  subscriptionPoints: number | null
  usageSource: string
  id: string
  ts: number
  provider: string
  model: string | null
  status: string
  errorCategory: string | null
  modelMismatch: boolean
  latencyMs: number | null
  firstTokenMs: number | null
  inputTokens: number
  outputTokens: number
  reasoningTokens: number
  cacheCreateTokens: number
  cacheReadTokens: number
  imageInputTokens: number
  imageCacheReadTokens: number
  imageOutputTokens: number
  geminiSearchCount: number
  imageCount: number
  imageSize: string | null
  imageModel: string | null
  videoSeconds: number
  videoResolution: string | null
  cost: number
  apiKeyName: string | null
  requestInput: string | null
}

function generateId(): string {
  return randomBytes(12).toString('hex')
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase()
}

function defaultName(email: string): string {
  return email.split('@')[0] || email
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

function hashPassword(password: string): string {
  return bcrypt.hashSync(userPasswordSchema.parse(password), BCRYPT_ROUNDS)
}

function asUser(row: Record<string, unknown>): UserView {
  const balanceMicros = Number(row.balance_micros)
  return {
    id: row.id as string,
    email: row.email as string,
    name: row.name as string,
    status: row.status as 'active' | 'disabled',
    concurrencyLimit: row.concurrency_limit == null ? null : Number(row.concurrency_limit),
    balanceMicros,
    balance: microsToUsd(balanceMicros),
    acceptedAt: row.accepted_at == null ? null : Number(row.accepted_at),
    lastLoginAt: row.last_login_at == null ? null : Number(row.last_login_at),
    createdAt: Number(row.created_at)
  }
}

function asUserListRow(row: Record<string, unknown>): UserListRow {
  return {
    ...asUser(row),
    keyCount: Number(row.key_count ?? 0),
    requestCount: Number(row.request_count ?? 0),
    totalCost: Number(row.total_cost ?? 0),
    isAdmin: row.is_admin === true
  }
}

function asUsageLog(row: Record<string, unknown>): UserUsageLog {
  return {
    subscriptionPoints: row.subscription_points == null ? null : Number(row.subscription_points),
    id: row.id as string,
    ts: Number(row.ts),
    provider: publicModelProvider(row.provider as string, String(row.model ?? '')),
    model: (row.model as string | null) ?? null,
    status: row.status as string,
    usageSource: typeof row.usage_source === 'string' ? row.usage_source : 'unknown',
    errorCategory: row.status === 'success' ? null : normalizeUserErrorCategory(row.error_code, row.upstream_status) ?? '请求失败',
    modelMismatch: row.model_mismatch === true,
    latencyMs: row.latency_ms == null ? null : Number(row.latency_ms),
    firstTokenMs: row.first_token_ms == null ? null : Number(row.first_token_ms),
    inputTokens: Number(row.input_tokens),
    outputTokens: Number(row.output_tokens),
    reasoningTokens: Number(row.reasoning_tokens ?? 0),
    cacheCreateTokens: Number(row.cache_create_tokens),
    cacheReadTokens: Number(row.cache_read_tokens),
    imageInputTokens: Number(row.image_input_tokens ?? 0),
    imageCacheReadTokens: Number(row.image_cache_read_tokens ?? 0),
    imageOutputTokens: Number(row.image_output_tokens ?? 0),
    geminiSearchCount: Number(row.gemini_search_count ?? 0),
    imageCount: Number(row.image_count ?? 0),
    imageSize: (row.image_size as string | null) ?? null,
    imageModel: (row.image_model as string | null) ?? null,
    videoSeconds: Number(row.video_seconds ?? 0),
    videoResolution: (row.video_resolution as string | null) ?? null,
    cost: Number(row.cost),
    apiKeyName: (row.api_key_name as string | null) ?? null,
    requestInput: (row.request_input as string | null) ?? null
  }
}

function normalizeUserErrorCategory(codeValue: unknown, statusValue: unknown): string | null {
  const code = typeof codeValue === 'string' ? codeValue.toLowerCase() : ''
  const status = Number(statusValue)
  if (status === 429 || code.includes('rate') || code.includes('quota')) return '上游限流'
  if (status === 401) return '上游认证失败'
  if (status === 403 || code.includes('policy')) return '请求被拒绝'
  if (status === 404 || code.includes('model')) return '模型不支持'
  if (status >= 500) return '上游服务异常'
  return code || status >= 400 ? '请求失败' : null
}

export async function getUserById(id: string): Promise<UserView | null> {
  const { rows } = await pool.query<Record<string, unknown>>(
    `SELECT id, email, name, status, concurrency_limit, balance_micros, accepted_at, last_login_at, created_at
     FROM users WHERE id = $1`,
    [id]
  )
  return rows[0] ? asUser(rows[0]) : null
}

export async function listUsers(): Promise<UserListRow[]> {
  const { rows } = await pool.query<Record<string, unknown>>(
    `SELECT u.id, u.email, u.name, u.status, u.concurrency_limit, u.balance_micros, u.accepted_at,
            u.last_login_at, u.created_at,
            (u.id = (SELECT value FROM settings WHERE key = 'admin.user_id')) AS is_admin,
            (SELECT COUNT(*) FROM api_keys k WHERE k.user_id = u.id) AS key_count,
            (SELECT COUNT(*) FROM usage_logs l WHERE l.user_id = u.id) AS request_count,
            (SELECT COALESCE(SUM(l.cost), 0) FROM usage_logs l WHERE l.user_id = u.id) AS total_cost
     FROM users u
     ORDER BY u.created_at DESC, u.email`
  )
  return rows.map(asUserListRow)
}

export async function createUserInvite(input: { email: string; name?: string | null; createdBy?: string | null }): Promise<InviteResult> {
  const email = normalizeEmail(input.email)
  if (!email) throw new UserManagerError('email is required')
  const name = input.name?.trim() || defaultName(email)
  const token = randomBytes(32).toString('hex')
  const tokenHash = hashToken(token)
  const expiresAt = Date.now() + INVITE_TTL_MS
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const existing = await client.query<Record<string, unknown>>('SELECT id, password_hash FROM users WHERE email = $1 FOR UPDATE', [email])
    let userId = existing.rows[0]?.id as string | undefined
    if (userId) {
      await client.query('UPDATE users SET name = $1 WHERE id = $2', [name, userId])
    } else {
      userId = generateId()
      await client.query(
        `INSERT INTO users (id, email, name, status, balance_micros)
         VALUES ($1, $2, $3, 'active', 0)`,
        [userId, email, name]
      )
    }
    await client.query('UPDATE user_invites SET accepted_at = $1 WHERE user_id = $2 AND accepted_at IS NULL', [Date.now(), userId])
    await client.query(
      `INSERT INTO user_invites (id, user_id, token_hash, expires_at, created_by)
       VALUES ($1, $2, $3, $4, $5)`,
      [generateId(), userId, tokenHash, expiresAt, input.createdBy ?? null]
    )
    const userRow = await client.query<Record<string, unknown>>(
      `SELECT id, email, name, status, balance_micros, accepted_at, last_login_at, created_at
       FROM users WHERE id = $1`,
      [userId]
    )
    await client.query('COMMIT')
    return { user: asUser(userRow.rows[0]!), token, expiresAt }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
}

export async function previewInvite(token: string): Promise<{ email: string; name: string; expiresAt: number }> {
  const { rows } = await pool.query<Record<string, unknown>>(
    `SELECT i.expires_at, i.accepted_at, u.email, u.name, u.status
     FROM user_invites i JOIN users u ON u.id = i.user_id WHERE i.token_hash = $1`,
    [hashToken(token.trim())],
  )
  const row = rows[0]
  if (!row || row.accepted_at != null || Number(row.expires_at) <= Date.now() || row.status === 'disabled') {
    throw new UserManagerError('邀请链接无效或已失效，请联系邀请人重新发送。', 400)
  }
  return { email: String(row.email), name: String(row.name), expiresAt: Number(row.expires_at) }
}

export async function acceptInvite(input: { token: string; password: string; name?: string | null }): Promise<UserView> {
  userPasswordSchema.parse(input.password)
  const tokenHash = hashToken(input.token.trim())
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const invite = await client.query<Record<string, unknown>>(
      `SELECT i.id AS invite_id, i.user_id, i.expires_at, i.accepted_at AS invite_accepted_at,
              u.email, u.name, u.status
       FROM user_invites i
       JOIN users u ON u.id = i.user_id
       WHERE i.token_hash = $1
       FOR UPDATE`,
      [tokenHash]
    )
    const row = invite.rows[0]
    if (!row) throw new UserManagerError('invalid invite token', 400)
    if (row.invite_accepted_at != null) throw new UserManagerError('invite already used', 400)
    if (Number(row.expires_at) < Date.now()) throw new UserManagerError('invite expired', 400)
    if (row.status === 'disabled') throw new UserManagerError('user is disabled', 403)

    const userId = row.user_id as string
    const name = input.name?.trim() || (row.name as string)
    const passwordHash = hashPassword(input.password)
    const now = Date.now()
    await client.query(
      `UPDATE users
       SET name = $1, password_hash = $2, accepted_at = COALESCE(accepted_at, $3)
       WHERE id = $4`,
      [name, passwordHash, now, userId]
    )
    await client.query('UPDATE user_invites SET accepted_at = $1 WHERE id = $2', [now, row.invite_id])
    const updated = await client.query<Record<string, unknown>>(
      `SELECT id, email, name, status, balance_micros, accepted_at, last_login_at, created_at
       FROM users WHERE id = $1`,
      [userId]
    )
    await client.query('COMMIT')
    return asUser(updated.rows[0]!)
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
}

/**
 * Self-service registration. Creates an active user with a password set, or
 * adopts a pre-created invite-only row that never set a password. Rejects an
 * email that already has a password or Google identity. The `FOR UPDATE` row lock makes
 * concurrent registrations of the same email safe.
 */
export async function registerUser(input: { email: string; password: string; name?: string | null }): Promise<UserView> {
  const email = normalizeEmail(input.email)
  if (!email) throw new UserManagerError('email is required')
  const name = input.name?.trim() || defaultName(email)
  const passwordHash = hashPassword(input.password)
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const existing = await client.query<Record<string, unknown>>(
      'SELECT id, password_hash, status, google_sub FROM users WHERE email = $1 FOR UPDATE',
      [email]
    )
    const found = existing.rows[0]
    if (found?.password_hash || found?.google_sub) {
      throw new UserManagerError('该邮箱已被注册', 409)
    }
    const now = Date.now()
    let userId = found?.id as string | undefined
    if (userId) {
      // An invite-only row exists but never set a password — adopt it.
      if (found!.status === 'disabled') throw new UserManagerError('user is disabled', 403)
      await client.query(
        `UPDATE users SET name = $1, password_hash = $2, accepted_at = COALESCE(accepted_at, $3)
         WHERE id = $4`,
        [name, passwordHash, now, userId]
      )
    } else {
      userId = generateId()
      await client.query(
        `INSERT INTO users (id, email, name, password_hash, status, balance_micros, accepted_at)
         VALUES ($1, $2, $3, $4, 'active', 0, $5)`,
        [userId, email, name, passwordHash, now]
      )
    }
    const userRow = await client.query<Record<string, unknown>>(
      `SELECT id, email, name, status, balance_micros, accepted_at, last_login_at, created_at
       FROM users WHERE id = $1`,
      [userId]
    )
    await client.query('COMMIT')
    return asUser(userRow.rows[0]!)
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
}

export async function verifyUserCredentials(emailInput: string, password: string): Promise<UserView | null> {
  const email = normalizeEmail(emailInput)
  const { rows } = await pool.query<Record<string, unknown>>(
    `SELECT id, email, name, password_hash, status, balance_micros,
            accepted_at, last_login_at, created_at
     FROM users WHERE email = $1`,
    [email]
  )
  const row = rows[0]
  if (!row?.password_hash || row.status !== 'active') return null
  if (!bcrypt.compareSync(password, row.password_hash as string)) return null
  const now = Date.now()
  await pool.query('UPDATE users SET last_login_at = $1 WHERE id = $2', [now, row.id])
  row.last_login_at = now
  return asUser(row)
}

export async function updateUser(input: {
  id: string
  name?: string
  status?: 'active' | 'disabled'
  /** null clears the limit (unlimited); undefined leaves it unchanged. */
  concurrencyLimit?: number | null
}): Promise<UserView | null> {
  if (input.status === 'disabled') {
    const protectedUser = await pool.query<{ value: string }>("SELECT value FROM settings WHERE key = 'admin.user_id'")
    if (protectedUser.rows[0]?.value === input.id) throw new UserManagerError('不能禁用系统管理员账户', 400)
  }
  const patches: string[] = []
  const values: unknown[] = []
  if (input.name !== undefined) {
    values.push(input.name)
    patches.push(`name = $${values.length}`)
  }
  if (input.status !== undefined) {
    values.push(input.status)
    patches.push(`status = $${values.length}`)
  }
  if (input.concurrencyLimit !== undefined) {
    values.push(input.concurrencyLimit)
    patches.push(`concurrency_limit = $${values.length}`)
  }
  if (!patches.length) return getUserById(input.id)
  values.push(input.id)
  const connection = input.status === 'disabled' ? await pool.connect() : null
  try {
    if (connection) { await connection.query('BEGIN'); await connection.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [input.id]) }
    const { rows } = await (connection ?? pool).query<Record<string, unknown>>(
      `UPDATE users SET ${patches.join(', ')} WHERE id = $${values.length}
       RETURNING id, email, name, status, concurrency_limit, balance_micros, accepted_at, last_login_at, created_at`, values)
    if (connection) {
      await connection.query('UPDATE mcp_grants SET revoked_at=$2 WHERE user_id=$1 AND revoked_at IS NULL', [input.id, Date.now()])
      await connection.query('COMMIT')
    }
    return rows[0] ? asUser(rows[0]) : null
  } catch (error) { if (connection) await connection.query('ROLLBACK').catch(() => {}); throw error }
  finally { connection?.release() }
}

export async function listUserUsage(
  userId: string,
  page = 1,
  pageSize = 20,
  opts?: { startDate?: number; endDate?: number; status?: 'success' | 'error' }
): Promise<{
  page: number
  pageSize: number
  total: number
  logs: UserUsageLog[]
}> {
  const safePage = Math.max(1, Math.floor(Number.isFinite(page) ? page : 1))
  const safePageSize = Math.max(1, Math.min(100, Math.floor(Number.isFinite(pageSize) ? pageSize : 20)))
  const offset = (safePage - 1) * safePageSize

  const startDate = opts?.startDate != null && Number.isFinite(opts.startDate) ? opts.startDate : null
  const endDate = opts?.endDate != null && Number.isFinite(opts.endDate) ? opts.endDate : null

  const dateConditions: string[] = []
  const dateValues: unknown[] = []
  if (startDate != null) {
    dateValues.push(startDate)
    dateConditions.push(`l.ts >= $${dateValues.length + 1}`)
  }
  if (endDate != null) {
    dateValues.push(endDate)
    dateConditions.push(`l.ts < $${dateValues.length + 1}`)
  }
  if (opts?.status) {
    dateValues.push(opts.status)
    dateConditions.push(`l.status = $${dateValues.length + 1}`)
  }
  const dateClause = dateConditions.length > 0 ? `AND ${dateConditions.join(' AND ')}` : ''

  const baseValues: unknown[] = [userId, ...dateValues]
  const countValues = [...baseValues]
  const dataValues = [...baseValues, safePageSize, offset]

  const [total, logs] = await Promise.all([
    pool.query<Record<string, unknown>>(`SELECT COUNT(*) AS total FROM usage_logs l WHERE l.user_id = $1 ${dateClause}`, countValues),
    pool.query<Record<string, unknown>>(
      `SELECT l.id, l.ts, l.provider, l.model, l.status, l.usage_source, l.error_code,
              l.upstream_status, l.attempt_count, l.upstream_model, l.model_mismatch,
              l.latency_ms, l.first_token_ms,
              l.input_tokens, l.output_tokens, l.reasoning_tokens, l.cache_create_tokens,
              l.cache_read_tokens, l.image_input_tokens, l.image_output_tokens,
              l.image_cache_read_tokens,
              l.billing_price->'geminiSearch'->>'count' AS gemini_search_count,
              l.image_count, l.image_size, l.image_model, l.video_seconds, l.video_resolution, l.cost, l.request_input, l.subscription_points,
              CASE WHEN l.api_key_id LIKE 'studio:%' THEN '创作工作台' ELSE k.name END AS api_key_name
       FROM usage_logs l
       LEFT JOIN api_keys k ON k.id = l.api_key_id
       WHERE l.user_id = $1 ${dateClause}
       ORDER BY l.ts DESC, l.id DESC
       LIMIT $${dataValues.length - 1} OFFSET $${dataValues.length}`,
      dataValues
    )
  ])
  return {
    page: safePage,
    pageSize: safePageSize,
    total: Number(total.rows[0]?.total ?? 0),
    logs: logs.rows.map(asUsageLog)
  }
}

export interface UserUsageSummary {
  requests24h: number
  tokens24h: number
  cost24h: number
  requests30d: number
  tokens30d: number
  cost30d: number
  requestsTotal: number
  success30d: number
}

export interface UserUsageDay {
  day: string
  requests: number
  errors: number
  cost: number
}

export interface UserFailureCategory {
  category: string
  count: number
}

function pastDayKey(today: string, daysAgo: number): string {
  const [year, month, date] = today.split('-').map(Number)
  return new Date(Date.UTC(year!, month! - 1, date! - daysAgo)).toISOString().slice(0, 10)
}

export async function userUsageSummary(userId: string): Promise<UserUsageSummary> {
  // "Today" = since midnight in the configured stats timezone (default Beijing);
  // the *24h fields are kept for compatibility but now carry calendar-today figures.
  const since24h = startOfTodayMs()
  // Keep the 30-day cards aligned with the daily chart's 30 calendar buckets.
  const since30d = startOfDayMs(pastDayKey(dayKeyInTz(Date.now()), 29))
  const tokenSum = `input_tokens + output_tokens + cache_create_tokens + cache_read_tokens +
     image_input_tokens + image_output_tokens + image_cache_read_tokens`
  const { rows } = await pool.query<Record<string, unknown>>(
    `SELECT
       (SELECT COUNT(*) FROM usage_logs WHERE user_id = $1 AND ts >= $2) AS requests24h,
       (SELECT COALESCE(SUM(${tokenSum}), 0) FROM usage_logs WHERE user_id = $1 AND ts >= $2) AS tokens24h,
       (SELECT COALESCE(SUM(cost), 0) FROM usage_logs WHERE user_id = $1 AND ts >= $2 AND subscription_points IS NULL) AS cost24h,
       (SELECT COUNT(*) FROM usage_logs WHERE user_id = $1 AND ts >= $3) AS requests30d,
       (SELECT COALESCE(SUM(${tokenSum}), 0) FROM usage_logs WHERE user_id = $1 AND ts >= $3) AS tokens30d,
       (SELECT COALESCE(SUM(cost), 0) FROM usage_logs WHERE user_id = $1 AND ts >= $3 AND subscription_points IS NULL) AS cost30d,
       (SELECT COUNT(*) FROM usage_logs WHERE user_id = $1) AS requestsTotal,
       (SELECT COUNT(*) FROM usage_logs WHERE user_id = $1 AND ts >= $3 AND status = 'success') AS success30d`,
    [userId, since24h, since30d]
  )
  const r = rows[0] ?? {}
  const num = (v: unknown): number => {
    const n = Number(v)
    return Number.isFinite(n) ? n : 0
  }
  return {
    requests24h: num(r.requests24h),
    tokens24h: num(r.tokens24h),
    cost24h: num(r.cost24h),
    requests30d: num(r.requests30d),
    tokens30d: num(r.tokens30d),
    cost30d: num(r.cost30d),
    requestsTotal: num(r.requeststotal),
    success30d: num(r.success30d)
  }
}

/** Calendar-day totals for the signed-in user, including days with no usage. */
export async function userUsageDaily(userId: string, days: 7 | 30 = 30): Promise<UserUsageDay[]> {
  const now = Date.now()
  const today = dayKeyInTz(now)
  const since = startOfDayMs(pastDayKey(today, days - 1))
  const { rows } = await pool.query<Record<string, unknown>>(
    `SELECT to_char(to_timestamp(ts / 1000) AT TIME ZONE $3, 'YYYY-MM-DD') AS day,
            COUNT(*) AS requests,
            COUNT(*) FILTER (WHERE status = 'error') AS errors,
            COALESCE(SUM(cost) FILTER (WHERE subscription_points IS NULL), 0) AS cost
     FROM usage_logs
     WHERE user_id = $1 AND ts >= $2
     GROUP BY day
     ORDER BY day`,
    [userId, since, config.STATS_TIMEZONE]
  )
  const byDay = new Map(rows.map((row) => [row.day as string, row]))
  const daily: UserUsageDay[] = []
  for (let i = days - 1; i >= 0; i--) {
    const day = pastDayKey(today, i)
    const row = byDay.get(day)
    daily.push({
      day,
      requests: Number(row?.requests ?? 0),
      errors: Number(row?.errors ?? 0),
      cost: Number(row?.cost ?? 0),
    })
  }
  return daily
}

export async function userFailureCategoriesToday(userId: string): Promise<UserFailureCategory[]> {
  const { rows } = await pool.query<Record<string, unknown>>(
    `SELECT error_code, upstream_status, COUNT(*) AS count
     FROM usage_logs
     WHERE user_id = $1 AND ts >= $2 AND status = 'error'
     GROUP BY error_code, upstream_status`,
    [userId, startOfTodayMs()]
  )
  const totals = new Map<string, number>()
  for (const row of rows) {
    const category = normalizeUserErrorCategory(row.error_code, row.upstream_status) ?? '请求失败'
    totals.set(category, (totals.get(category) ?? 0) + Number(row.count))
  }
  return [...totals].map(([category, count]) => ({ category, count })).sort((a, b) => b.count - a.count || a.category.localeCompare(b.category, 'zh-CN'))
}
