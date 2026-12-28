import { WriteExecutor } from './writeExecutor'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { config } from '../config'
import { DurableQueue, usageOutboxNamespace } from './durableQueue'
import type { PoolClient } from 'pg'
import { pool } from '../db/index'
import { calculateUsageCost, resolvePrice, resolveUsagePrice, type TierPrice } from './pricing'
import type { UsageData } from '../providers/types'
import { debitWalletForUsage } from '../wallet/manager'
import { roundUsd } from '../wallet/money'
import { consumeSubscriptionUsage, consumeWeightedSubscriptionUsage } from '../subscriptions/manager'
import { usagePoints, type SubscriptionQuotaMode } from '../subscriptions/usageWindows'
import { currentLiveRequestId } from './liveRequests'

export interface UsageRecord {
  /** Internal async-task identity; repeated settlement is a no-op. */
  idempotencyKey?: string
  /** Price captured at async task admission, before an administrator changes it. */
  priceSnapshot?: TierPrice
  apiKeyId: string
  userId?: string | null
  accountId: string | null
  provider: string
  model: string
  requestInput?: string | null
  sessionKeyHash?: string | null
  sessionSource?: string | null
  usage: UsageData
  status: string
  latencyMs: number
  firstTokenMs?: number | null
  errorCode?: string | null
  /** Must already be redacted by the caller; recorder also bounds its length. */
  errorMessage?: string | null
  upstreamStatus?: number | null
  attemptCount?: number
  upstreamModel?: string | null
  upstreamRequestId?: string | null
  reasoningEffort?: string | null
  requestStartedAt?: number
  modelMismatch?: boolean
  /** Group billing markup applied to the base list-price cost. Defaults to 1. */
  multiplier?: number
  /** Which budget this request bills to (decided at auth time). Defaults to balance. */
  billTo?: 'subscription' | 'balance'
  /** Subscription to charge when billTo === 'subscription'. */
  subscriptionId?: string | null
  subscriptionQuotaMode?: SubscriptionQuotaMode
}

const executor = new WriteExecutor(config.USAGE_WRITE_CONCURRENCY, config.USAGE_WRITE_QUEUE_MAX)
const pendingUsageWrites = new Set<Promise<boolean>>()

interface Settlement {
  unroundedCost: number; baseCost: number; cost: number
  price: TierPrice | null; imagePrice: TierPrice | null
  svgPrice?: TierPrice | null
  recordedAt: number; liveRequestId?: string
}
interface DeferredUsage { record: UsageRecord; settlement: Settlement }
const outbox = new DurableQueue<DeferredUsage>(join(config.USAGE_OUTBOX_DIR,
  usageOutboxNamespace(config.DATABASE_URL)))

function settlementFor(record: UsageRecord): Settlement {
  const usage = { ...record.usage }
  if (record.reasoningEffort) usage.reasoningEffort = record.reasoningEffort
  const pricedAt = record.requestStartedAt ?? Date.now()
  const unroundedCost = calculateUsageCost(record.provider, record.model, usage, pricedAt, record.priceSnapshot)
  const baseCost = roundUsd(unroundedCost)
  const price = record.priceSnapshot ?? resolveUsagePrice(record.provider, record.model, usage, pricedAt)
  const imagePrice = record.priceSnapshot ?? (usage.imageModel ? resolvePrice(record.provider, usage.imageModel, pricedAt) : price)
  const svgPrice = usage.svgUsage ? resolveUsagePrice(record.provider, usage.svgUsage.model, {
    inputTokens: usage.svgUsage.inputTokens, outputTokens: usage.svgUsage.outputTokens,
    reasoningTokens: usage.svgUsage.reasoningTokens, cacheReadTokens: 0, cacheCreateTokens: 0,
  }, pricedAt) : undefined
  const multiplier = Number.isFinite(record.multiplier) && record.multiplier! > 0 ? record.multiplier! : 1
  return { unroundedCost, baseCost, cost: roundUsd(baseCost * multiplier), price, imagePrice, ...(svgPrice !== undefined ? { svgPrice } : {}),
    recordedAt: Date.now(), liveRequestId: currentLiveRequestId() }
}

/**
 * Writes one usage-log row, bumps key quota, and charges the chosen budget.
 * Buffered callers may fail closed. Delivered streams use recordStreamUsage
 * and its independent durable outbox instead.
 */
async function persistUsage(record: UsageRecord, snapshot?: Settlement): Promise<boolean> {
  let client: PoolClient | null = null
  try {
    const usage = { ...record.usage }
    if (record.reasoningEffort) usage.reasoningEffort = record.reasoningEffort
    const { unroundedCost, baseCost, cost, price, imagePrice, svgPrice, recordedAt, liveRequestId } = snapshot ?? settlementFor(record)
    // The auth gate makes an optimistic subscription choice. Re-check the
    // exact request cost under the subscription row lock below, then fall back
    // to the wallet when this request would cross any configured window.
    const preferredBillTo: 'subscription' | 'balance' =
      record.billTo === 'subscription' && record.subscriptionId ? 'subscription' : 'balance'
    const id = record.idempotencyKey ? createHash('sha256').update(record.idempotencyKey).digest('hex').slice(0, 24) : randomBytes(12).toString('hex')
    const errorCode = record.errorCode?.trim().slice(0, 200) || null
    const errorMessage = record.errorMessage?.trim().slice(0, 2_000) || null
    const upstreamStatus = Number.isInteger(record.upstreamStatus) ? record.upstreamStatus! : null
    const attemptCount = Number.isFinite(record.attemptCount) ? Math.max(1, Math.trunc(record.attemptCount!)) : 1
    const upstreamModel = record.upstreamModel?.trim().slice(0, 300) || null
    client = await pool.connect()
    await client.query('BEGIN')
    if (record.idempotencyKey) {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`usage:${id}`])
      const existing = await client.query('SELECT id FROM usage_logs WHERE id = $1', [id])
      if (existing.rows.length) { await client.query('COMMIT'); return true }
    }
    let billTo: 'subscription' | 'balance' = preferredBillTo
    let subscriptionCharged = false
    let subscriptionPoints: number | null = null
    let subscriptionPointMultiplier: number | null = null
    if (preferredBillTo === 'subscription' && record.subscriptionQuotaMode === 'usage') {
      // Wallet markup does not change the weight of a subscription request.
      const basePoints = usagePoints(unroundedCost)
      subscriptionPoints = await consumeWeightedSubscriptionUsage(client, record.subscriptionId!, basePoints, Date.now(), record.model)
      subscriptionPointMultiplier = basePoints > 0 ? subscriptionPoints / basePoints : 1
      subscriptionCharged = true
    } else if (cost > 0 && preferredBillTo === 'subscription') {
      subscriptionCharged = await consumeSubscriptionUsage(client, record.subscriptionId!, cost)
      if (!subscriptionCharged) billTo = 'balance'
    }
    await client.query(
      `INSERT INTO usage_logs
         (id, api_key_id, user_id, account_id, provider, model, request_input,
          session_key_hash, session_source,
           input_tokens, output_tokens, reasoning_tokens, cache_create_tokens, cache_read_tokens,
           image_input_tokens, image_output_tokens, image_count, image_size, image_model,
           cost, base_cost, bill_to, status, error_code, error_message, upstream_status,
           attempt_count, upstream_model, model_mismatch, latency_ms, first_token_ms, upstream_request_id,
           service_tier, reasoning_effort, billing_price, image_cache_read_tokens, usage_source,
           subscription_id, subscription_points, video_seconds, video_resolution, ts)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
               $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26,
               $27, $28, $29, $30, $31, $32, $33, $34, $35, $36, $37, $38, $39, $40, $41, $42)`,
      [
        id,
        record.apiKeyId,
        record.userId ?? null,
        record.accountId,
        record.provider,
        record.model || null,
        record.requestInput ?? null,
        record.sessionKeyHash ?? null,
        record.sessionSource ?? null,
        record.usage.inputTokens,
        record.usage.outputTokens,
        record.usage.reasoningTokens,
        record.usage.cacheCreateTokens,
        record.usage.cacheReadTokens,
        record.usage.imageInputTokens ?? 0,
        record.usage.imageOutputTokens ?? 0,
        record.usage.imageCount ?? 0,
        record.usage.imageSize ?? null,
        record.usage.imageModel ?? null,
        cost,
        baseCost,
        billTo,
        record.status,
        errorCode,
        errorMessage,
        upstreamStatus,
        attemptCount,
        upstreamModel,
        record.modelMismatch === true,
        record.latencyMs,
        record.firstTokenMs ?? null,
        record.upstreamRequestId?.trim().slice(0, 200) || null,
        usage.serviceTier?.slice(0, 100) || null,
        usage.reasoningEffort?.slice(0, 100) || null,
        JSON.stringify({ price, imagePrice, ...(usage.svgUsage ? { svg: { ...usage.svgUsage, price: svgPrice } } : {}),
          imageBillingMode: usage.imageBillingMode, imageTool: usage.imageTool,
          geminiSearch: usage.geminiSearch,
          cacheCreate1hTokens: usage.cacheCreate1hTokens,
          cacheCreate12hTokens: usage.cacheCreate12hTokens,
          ...(subscriptionPointMultiplier != null ? { subscriptionPointMultiplier } : {}) }),
        record.usage.imageCacheReadTokens ?? 0,
        record.usage.usageSource ?? 'unknown',
        billTo === 'subscription' ? record.subscriptionId ?? null : null,
        subscriptionPoints,
        record.usage.videoSeconds ?? 0,
        record.usage.videoResolution ?? null,
        recordedAt,
      ]
    )
    if (record.apiKeyId && !record.apiKeyId.startsWith('studio:') && cost > 0) {
      await client.query('UPDATE api_keys SET quota_used = quota_used + $1, last_used_at = $2 WHERE id = $3', [
        cost,
        Date.now(),
        record.apiKeyId
      ])
    }
    if (cost > 0 && !subscriptionCharged && record.userId) {
      if (billTo === 'balance') {
        await debitWalletForUsage(client, record.userId, id, cost)
      }
    }
    if (liveRequestId) {
      await client.query(`UPDATE live_requests SET usage_log_id = $2, status = $3, error_code = $4,
        error_message = $5, finished_at = $6 WHERE id = $1`,
      [liveRequestId, id, record.status, errorCode, errorMessage, Date.now()])
    }
    await client.query('COMMIT')
    return true
  } catch (err) {
    await client?.query('ROLLBACK').catch(() => {})
    console.error('[usage] failed to record usage:', (err as Error).message)
    return false
  } finally {
    client?.release()
  }
}

export function recordUsage(record: UsageRecord): Promise<boolean> {
  const write = executor.run(() => persistUsage(record)).catch(async () => {
    // A delivered upstream result must remain recoverable even under overload.
    await recordStreamUsage(record)
    return false
  })
  return trackWrite(write)
}

function trackWrite(write: Promise<boolean>): Promise<boolean> {
  pendingUsageWrites.add(write)
  void write.then(
    () => pendingUsageWrites.delete(write),
    () => pendingUsageWrites.delete(write)
  )
  return write
}

/** Write ahead before touching PostgreSQL; an uncertain COMMIT is safe to replay. */
export function recordStreamUsage(record: UsageRecord): Promise<boolean> {
  return trackWrite((async () => {
    const deferred: DeferredUsage = { record: { ...record, usage: { ...record.usage }, idempotencyKey: record.idempotencyKey ?? `stream:${randomUUID()}` },
      settlement: settlementFor(record) }
    const id = createHash('sha256').update(deferred.record.idempotencyKey!).digest('hex').slice(0, 24)
    try { await outbox.put(id, deferred) }
    catch { console.error('[usage-outbox] write failed; attempting immediate database settlement:', id) }
    const recorded = await executor.run(() => persistUsage(deferred.record, deferred.settlement)).catch(() => false)
    if (recorded) {
      try { await outbox.ack(id) } catch { console.error('[usage-outbox] acknowledgement failed; idempotent replay retained:', id) }
    }
    return recorded
  })().catch(() => { console.error('[usage-outbox] failed to prepare usage settlement'); return false }))
}

let replaying: Promise<void> | null = null
export function replayPendingUsage(now = Date.now()): Promise<void> {
  if (replaying) return replaying
  replaying = (async () => {
    for (const entry of await outbox.pending(now)) {
      const { record, settlement } = entry.payload
      if (!record?.idempotencyKey || !settlement || !Number.isFinite(settlement.cost)) {
        console.error('[usage-outbox] invalid settlement retained:', entry.id)
        continue
      }
      if (await executor.run(() => persistUsage(record, settlement)).catch(() => false)) await outbox.ack(entry.id)
      else { await outbox.defer(entry, now); break }
    }
  })().finally(() => { replaying = null })
  return replaying
}

export async function startUsageRetryJob(): Promise<() => Promise<void>> {
  await outbox.init()
  const retry = () => replayPendingUsage().catch(() => console.error('[usage-outbox] replay failed; pending records retained'))
  void retry()
  const timer = setInterval(() => { void retry() }, 5_000)
  timer.unref()
  return async () => { clearInterval(timer); await replaying }
}

/** Waits until every usage write started before or during the drain has settled. */
export async function waitForPendingUsage(): Promise<void> {
  while (pendingUsageWrites.size > 0) {
    await Promise.allSettled([...pendingUsageWrites])
  }
}
