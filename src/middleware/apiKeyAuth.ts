import type { FastifyReply, FastifyRequest } from 'fastify'
import { eq } from 'drizzle-orm'
import { db } from '../db/index'
import { apiKeys } from '../db/schema'
import { findApiKeyBySecret } from '../keys/manager'
import { microsToUsd } from '../wallet/money'
import { hasWindowHeadroom, resolveActiveSubscription } from '../subscriptions/manager'
import type { SubscriptionQuotaMode } from '../subscriptions/usageWindows'

export interface AuthedApiKey {
  id: string
  name: string
  allowedProviders: string[] | null
  allowedModels: string[] | null
  modelMappings: Record<string, string> | null
  accountGroupId: string | null
  geminiSearchPricePer1k?: number
  imageBillingMode?: 'tokens' | 'per_image' | 'both'
  groupMultiplier: number
  groupAllowedModels?: string[] | null
  rateLimit: number | null
  concurrencyLimit: number | null
  /** Max simultaneous in-flight requests across ALL of this user's keys; null = unlimited. */
  userConcurrencyLimit: number | null
  quotaLimit: number | null
  quotaUsed: number
  userId: string | null
  userBalance: number | null
  userBalanceMicros: number | null
  /** Which budget this request should bill to. */
  billTo: 'subscription' | 'balance'
  /** The subscription to charge when billTo === 'subscription'. */
  subscriptionId: string | null
  subscriptionQuotaMode?: SubscriptionQuotaMode
}

/**
 * Extracts the platform API key from a request, supporting the auth
 * styles of the official clients:
 *   - `Authorization: Bearer <key>`  (Claude Code, Codex CLI, OpenAI)
 *   - `x-api-key: <key>`             (Anthropic)
 *   - `x-goog-api-key` / `?key=`     (Gemini)
 */
export function extractApiKey(request: FastifyRequest): string | undefined {
  const auth = request.headers['authorization']
  if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim()
  }
  const xApiKey = request.headers['x-api-key']
  if (typeof xApiKey === 'string' && xApiKey) return xApiKey
  const xGoog = request.headers['x-goog-api-key']
  if (typeof xGoog === 'string' && xGoog) return xGoog
  const queryKey = (request.query as Record<string, unknown> | undefined)?.['key']
  if (typeof queryKey === 'string' && queryKey) return queryKey
  return undefined
}

/**
 * preHandler hook for relay routes (used from Phase B onward): validates
 * the platform API key and attaches the record to `request.apiKey`.
 */
export async function requireApiKey(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  return authenticateApiKey(request, reply, false)
}

/** Already-created tasks must remain readable after their charge exhausts a budget. */
export async function requireApiKeyForResult(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  return authenticateApiKey(request, reply, true)
}

async function authenticateApiKey(request: FastifyRequest, reply: FastifyReply, resultOnly: boolean): Promise<void> {
  const secret = extractApiKey(request)
  if (!secret) {
    reply.code(401).send({ error: 'missing API key' })
    return
  }
  const record = await findApiKeyBySecret(secret)
  if (!record || !record.enabled) {
    reply.code(401).send({ error: 'invalid or disabled API key' })
    return
  }
  if (record.expiresAt && record.expiresAt < Date.now()) {
    reply.code(401).send({ error: 'API key expired' })
    return
  }
  if (!resultOnly && record.quotaLimit != null && record.quotaUsed >= record.quotaLimit) {
    reply.code(429).send({ error: 'API key quota exceeded' })
    return
  }
  if (!record.userId || !record.userStatus) {
    reply.code(401).send({ error: 'API key owner is unavailable' })
    return
  }
  if (record.userStatus !== 'active') {
    reply.code(401).send({ error: 'API key owner is disabled' })
    return
  }
  const balanceMicros = record.userBalanceMicros ?? 0
  const billing = await resolveRelayBilling(reply, record.userId, record.accountGroupId, balanceMicros, resultOnly)
  if (!billing) return
  await db.update(apiKeys).set({ lastUsedAt: Date.now() }).where(eq(apiKeys.id, record.id))
  request.apiKey = {
    id: record.id,
    name: record.name,
    allowedProviders: record.allowedProviders ?? null,
    allowedModels: record.allowedModels ?? null,
    modelMappings: record.modelMappings ?? null,
    accountGroupId: record.accountGroupId ?? null,
    imageBillingMode: (record.imageBillingMode ?? 'both') as 'tokens' | 'per_image' | 'both',
    groupMultiplier: record.groupMultiplier ?? 1,
    geminiSearchPricePer1k: record.geminiSearchPricePer1k ?? 0,
    groupAllowedModels: record.groupAllowedModels ?? null,
    rateLimit: record.rateLimit ?? null,
    concurrencyLimit: record.concurrencyLimit ?? null,
    userConcurrencyLimit: record.userConcurrencyLimit ?? null,
    quotaLimit: record.quotaLimit ?? null,
    quotaUsed: record.quotaUsed,
    userId: record.userId,
    userBalanceMicros: balanceMicros,
    userBalance: microsToUsd(balanceMicros),
    ...billing,
  }
}

export async function resolveRelayBilling(
  reply: FastifyReply, userId: string, groupId: string | null, balanceMicros: number, resultOnly = false,
): Promise<Pick<AuthedApiKey, 'billTo' | 'subscriptionId' | 'subscriptionQuotaMode'> | undefined> {
  let subscriptionId: string | null = null
  let subscriptionQuotaMode: SubscriptionQuotaMode = 'spend'
  // Billing decision: prefer an active subscription for the key's group when
  // it still has window headroom; otherwise fall through to wallet balance.
  // Existing wallet debt blocks admission; otherwise block (402) only when
  // neither budget can cover further usage.
  // A request may settle above the balance or fall back from a subscription
  // whose remaining window cannot cover its final cost. Do not let another
  // subscription admission repeatedly incur wallet debt in that situation.
  if (!resultOnly && balanceMicros < 0) {
    reply.code(402).send({ error: 'insufficient balance' })
    return
  }
  let subscriptionUsable = false
  if (!resultOnly && groupId) {
    const sub = await resolveActiveSubscription(userId, groupId)
    if (sub) {
      subscriptionId = sub.subscriptionId
      subscriptionQuotaMode = sub.quotaMode ?? 'spend'
      if (subscriptionQuotaMode === 'usage') {
        const exhausted = sub.usageWindows.filter(window => window.remaining != null && window.remaining <= 0)
        if (exhausted.length) {
          const resetsAt = Math.max(...exhausted.map(window => window.resetsAt ?? Date.now()))
          reply.header('Retry-After', String(Math.max(1, Math.ceil((resetsAt - Date.now()) / 1000))))
          reply.code(429).send({ error: '订阅用量已达到上限，请等待额度重置', code: 'subscription_usage_exhausted', resetsAt, usageWindows: sub.usageWindows })
          return
        }
        subscriptionUsable = true
      } else {
        subscriptionUsable = await hasWindowHeadroom(sub.subscriptionId, sub.planLimits)
      }
    }
  }
  if (!subscriptionUsable && balanceMicros <= 0 && !resultOnly) {
    reply.code(402).send({ error: 'insufficient balance' })
    return
  }
  return { billTo: subscriptionUsable ? 'subscription' : 'balance', subscriptionId, subscriptionQuotaMode }
}

declare module 'fastify' {
  interface FastifyRequest {
    apiKey?: AuthedApiKey
  }
}
