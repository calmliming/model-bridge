import { eq } from 'drizzle-orm'
import { db } from './index'
import { settings } from './schema'
import { config } from '../config'
import { z } from 'zod'
import { PROVIDER_IDS } from '../providers/types'

/** Reads a value from the key/value settings table. */
export async function getSetting(key: string): Promise<string | undefined> {
  const [row] = await db.select().from(settings).where(eq(settings.key, key))
  return row?.value
}

/** Inserts or updates a value in the settings table. */
export async function setSetting(key: string, value: string): Promise<void> {
  await db.insert(settings)
    .values({ key, value })
    .onConflictDoUpdate({ target: settings.key, set: { value } })
}

const GROUP_UNAVAILABLE_KEY = 'group_unavailable_responses'
export const groupUnavailableSchema = z.record(z.enum(PROVIDER_IDS), z.object({
  status: z.number().int().min(400).max(599),
  message: z.string().trim().min(1).max(300),
}).strict())

export async function getGroupUnavailableResponses(): Promise<z.infer<typeof groupUnavailableSchema>> {
  const value = await getSetting(GROUP_UNAVAILABLE_KEY)
  if (!value) return {}
  try { return groupUnavailableSchema.parse(JSON.parse(value)) } catch { return {} }
}

export async function setGroupUnavailableResponses(rules: z.infer<typeof groupUnavailableSchema>): Promise<void> {
  await setSetting(GROUP_UNAVAILABLE_KEY, JSON.stringify(groupUnavailableSchema.parse(rules)))
}

const REGISTRATION_ENABLED_KEY = 'registration_enabled'

/** Whether self-service registration is open. Defaults to false (closed). */
export async function isRegistrationEnabled(): Promise<boolean> {
  return (await getSetting(REGISTRATION_ENABLED_KEY)) === 'true'
}

/** Opens or closes self-service registration. */
export async function setRegistrationEnabled(enabled: boolean): Promise<void> {
  await setSetting(REGISTRATION_ENABLED_KEY, enabled ? 'true' : 'false')
}

const ONLINE_PAYMENTS_ENABLED_KEY = 'online_payments_enabled'

/** Preserve existing configured payment channels until an admin disables new checkouts. */
export async function isOnlinePaymentEnabled(): Promise<boolean> {
  const value = await getSetting(ONLINE_PAYMENTS_ENABLED_KEY)
  return value === undefined || value === 'true'
}

export async function setOnlinePaymentEnabled(enabled: boolean): Promise<void> {
  await setSetting(ONLINE_PAYMENTS_ENABLED_KEY, enabled ? 'true' : 'false')
}

const QUOTA_AUTOPAUSE_PERCENT_KEY = 'quota_autopause_percent'
/** 100 = pause only when a window is actually exceeded (legacy behavior). */
export const DEFAULT_QUOTA_AUTOPAUSE_PERCENT = 100

function clampPercent(value: number, min: number): number {
  return Math.max(min, Math.min(100, Math.trunc(value)))
}

/**
 * Global usage% at which an account auto-pauses (cooldown) until the breaching
 * quota window resets. 100 keeps the legacy "pause only when exceeded" behavior;
 * a lower value pauses earlier so traffic shifts off a nearly-spent account.
 */
export async function getQuotaAutopausePercent(): Promise<number> {
  const raw = await getSetting(QUOTA_AUTOPAUSE_PERCENT_KEY)
  const n = raw == null ? NaN : Number(raw)
  return Number.isFinite(n) ? clampPercent(n, 1) : DEFAULT_QUOTA_AUTOPAUSE_PERCENT
}

/** Sets the global auto-pause threshold (clamped to 1–100). */
export async function setQuotaAutopausePercent(percent: number): Promise<void> {
  await setSetting(QUOTA_AUTOPAUSE_PERCENT_KEY, String(clampPercent(percent, 1)))
}

const OPENAI_SCHEDULING_STRATEGY_KEY = 'openai_scheduling_strategy'

/**
 * How OpenAI account fallback scheduling picks among available accounts:
 *   - `weighted_lru`        — default; weight then least-recently-used.
 *   - `prefer_soonest_reset` — prefer the account whose quota window resets
 *     soonest, so a nearly-spent account drains first and frees others.
 * Sticky sessions always take priority regardless of strategy.
 */
export type OpenAiSchedulingStrategy = 'weighted_lru' | 'prefer_soonest_reset'
export const DEFAULT_OPENAI_SCHEDULING_STRATEGY: OpenAiSchedulingStrategy = 'weighted_lru'

const OPENAI_SCHEDULING_STRATEGIES: OpenAiSchedulingStrategy[] = ['weighted_lru', 'prefer_soonest_reset']

function isOpenAiSchedulingStrategy(value: string | undefined): value is OpenAiSchedulingStrategy {
  return value != null && (OPENAI_SCHEDULING_STRATEGIES as string[]).includes(value)
}

/** Reads the OpenAI scheduling strategy, defaulting to the legacy weighted-LRU. */
export async function getOpenAiSchedulingStrategy(): Promise<OpenAiSchedulingStrategy> {
  const raw = await getSetting(OPENAI_SCHEDULING_STRATEGY_KEY)
  return isOpenAiSchedulingStrategy(raw) ? raw : DEFAULT_OPENAI_SCHEDULING_STRATEGY
}

/** Sets the OpenAI scheduling strategy (ignored if the value is unknown). */
export async function setOpenAiSchedulingStrategy(strategy: OpenAiSchedulingStrategy): Promise<void> {
  const value = isOpenAiSchedulingStrategy(strategy) ? strategy : DEFAULT_OPENAI_SCHEDULING_STRATEGY
  await setSetting(OPENAI_SCHEDULING_STRATEGY_KEY, value)
}

const PANEL_AUTHENTICATED_RATE_LIMIT_KEY = 'panel_authenticated_rate_limit'
const PANEL_PUBLIC_RATE_LIMIT_KEY = 'panel_public_rate_limit'
const PANEL_WRITE_RATE_LIMIT_KEY = 'panel_write_rate_limit'

export interface PanelRateLimitSettings {
  authenticated: number
  public: number
  write: number
}

function positiveInteger(raw: string | undefined, fallback: number): number {
  const value = raw == null ? NaN : Number(raw)
  return Number.isInteger(value) && value > 0 ? Math.min(value, 100_000) : fallback
}

/** Per-minute panel API thresholds; settings override environment defaults. */
export async function getPanelRateLimitSettings(): Promise<PanelRateLimitSettings> {
  const [authenticated, publicLimit, write] = await Promise.all([
    getSetting(PANEL_AUTHENTICATED_RATE_LIMIT_KEY),
    getSetting(PANEL_PUBLIC_RATE_LIMIT_KEY),
    getSetting(PANEL_WRITE_RATE_LIMIT_KEY),
  ])
  return {
    authenticated: positiveInteger(authenticated, config.PANEL_AUTHENTICATED_RATE_LIMIT),
    public: positiveInteger(publicLimit, config.PANEL_PUBLIC_RATE_LIMIT),
    write: positiveInteger(write, config.PANEL_WRITE_RATE_LIMIT),
  }
}

export async function setPanelRateLimitSettings(values: Partial<PanelRateLimitSettings>): Promise<void> {
  const writes: Promise<void>[] = []
  if (values.authenticated !== undefined) {
    writes.push(setSetting(PANEL_AUTHENTICATED_RATE_LIMIT_KEY, String(positiveInteger(String(values.authenticated), config.PANEL_AUTHENTICATED_RATE_LIMIT))))
  }
  if (values.public !== undefined) {
    writes.push(setSetting(PANEL_PUBLIC_RATE_LIMIT_KEY, String(positiveInteger(String(values.public), config.PANEL_PUBLIC_RATE_LIMIT))))
  }
  if (values.write !== undefined) {
    writes.push(setSetting(PANEL_WRITE_RATE_LIMIT_KEY, String(positiveInteger(String(values.write), config.PANEL_WRITE_RATE_LIMIT))))
  }
  await Promise.all(writes)
}
