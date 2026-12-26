import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { config } from '../config'
import { ApiKeyLimitError, createApiKey, deleteApiKey, getApiKeySecret, listApiKeysForUser, updateApiKey } from '../keys/manager'
import { userPasswordSchema } from '../auth/password'
import { normalizeModelMappings } from '../keys/modelMapping'
import { groupExists, listGroups } from '../accounts/groups'
import { requireUser } from '../middleware/userAuth'
import { waffoConfiguration } from '../payments/providers/waffo'
import { checkLoginRateLimit, verifyTurnstileToken } from '../auth/security'
import {
  acceptInvite,
  previewInvite,
  listUserUsage,
  userFailureCategoriesToday,
  userUsageDaily,
  userUsageSummary,
  UserManagerError,
  verifyUserCredentials,
} from '../users/manager'
import { listWalletTransactions } from '../wallet/manager'
import {
  createPaymentOrder,
  listPaymentOrdersForUser,
  PaymentOrderError,
  queryPaymentOrder,
} from '../payments/manager'
import { getAvailableProviders } from '../payments/providers/index'
import { isOnlinePaymentEnabled } from '../db/settings'
import { redeemCode, RedeemError } from '../redeem/manager'
import { checkRateLimit } from '../middleware/limits'
import { internalKeyProviders, publicKeyProviders, publicGroupName } from '../providers/publicIdentity'
import {
  listPlans,
  listUserSubscriptions,
  purchaseSubscription,
  SubscriptionError,
} from '../subscriptions/manager'

const providerSchema = z.enum(['claude', 'openai', 'gemini', 'antigravity', 'deepseek', 'xiaomi', 'zhipu', 'qwen', 'kimi', 'minimax', 'grok', 'sub2api', 'media', 'grsai'])

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
  turnstileToken: z.string().optional(),
})

const acceptInviteSchema = z.object({
  token: z.string().min(1),
  password: userPasswordSchema,
  name: z.string().trim().min(1).optional(),
})

const createKeySchema = z.object({
  name: z.string().min(1),
  allowedProviders: z.array(providerSchema).optional(),
  allowedModels: z.array(z.string().trim().min(1)).optional(),
  modelMappings: z.record(z.string()).optional(),
  accountGroupId: z.string().min(1).nullable().optional(),
  rateLimit: z.number().int().positive().optional(),
  concurrencyLimit: z.number().int().positive().optional(),
  quotaLimit: z.number().positive().optional(),
  expiresAt: z.number().int().optional(),
})

const updateKeySchema = z
  .object({
    enabled: z.boolean().optional(),
    name: z.string().min(1).optional(),
    allowedProviders: z.array(providerSchema).nullable().optional(),
    allowedModels: z.array(z.string().trim().min(1)).nullable().optional(),
    modelMappings: z.record(z.string()).nullable().optional(),
    accountGroupId: z.string().min(1).nullable().optional(),
    rateLimit: z.number().int().positive().nullable().optional(),
    concurrencyLimit: z.number().int().positive().nullable().optional(),
    quotaLimit: z.number().positive().nullable().optional(),
    expiresAt: z.number().int().nullable().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: 'no fields to update' })

const idParamSchema = z.object({ id: z.string().min(1) })

const paginationQuerySchema = z.object({
  page: z.coerce.number().int().positive().max(100_000).default(1),
  pageSize: z.coerce.number().int().positive().max(100).default(20),
})

const usageQuerySchema = paginationQuerySchema.extend({
  startDate: z.coerce.number().int().positive().optional(),
  endDate: z.coerce.number().int().positive().optional(),
  status: z.enum(['success', 'error']).optional(),
})

const createPaymentOrderSchema = z.object({
  amount: z.number().refine((v) => Number.isFinite(v) && v > 0, {
    message: 'amount must be positive',
  }),
  provider: z.enum(['manual', 'alipay', 'alipay_web', 'wechat']).optional(),
})

const redeemSchema = z.object({
  code: z.string().trim().min(1).max(100),
})

const purchaseSchema = z.object({
  planId: z.string().trim().min(1),
})

/** Max redeem attempts per user per minute — guards against code enumeration. */
const REDEEM_RATE_LIMIT = 10

function userSessionPayload(user: { id: string; email: string; name: string }) {
  return { sub: user.id, role: 'user', email: user.email, name: user.name }
}

function sendUserError(reply: { code: (statusCode: number) => { send: (body: unknown) => unknown } }, err: unknown) {
  if (err instanceof UserManagerError) {
    return reply.code(err.statusCode).send({ error: err.message })
  }
  if (err instanceof PaymentOrderError) {
    return reply.code(err.statusCode).send({ error: err.message })
  }
  if (err instanceof RedeemError) {
    return reply.code(err.statusCode).send({ error: err.message })
  }
  if (err instanceof SubscriptionError) {
    return reply.code(err.statusCode).send({ error: err.message })
  }
  throw err
}

export function registerUserRoutes(app: FastifyInstance): void {
  app.post('/api/users/login', async (request, reply) => {
    const body = loginSchema.safeParse(request.body)
    if (!body.success) {
      return reply.code(400).send({ error: 'invalid request body' })
    }
    if (!(await checkLoginRateLimit(request.ip, body.data.email))) {
      return reply.code(429).send({ error: '登录尝试过于频繁，请稍后再试' })
    }
    if (!(await verifyTurnstileToken(body.data.turnstileToken, request.ip))) {
      return reply.code(400).send({ error: '人机验证失败，请重试' })
    }
    const user = await verifyUserCredentials(body.data.email, body.data.password)
    if (!user) {
      return reply.code(401).send({ error: 'invalid email or password' })
    }
    const token = app.jwt.sign(userSessionPayload(user), { expiresIn: '7d' })
    return { token, user }
  })

  // POST keeps the bearer invite token out of API URL logs; this endpoint is read-only.
  app.post('/api/users/invites/preview', async (request, reply) => {
    const body = z.object({ token: z.string().trim().min(1).max(256) }).safeParse(request.body)
    if (!body.success) return reply.code(400).send({ error: '邀请链接不完整，请联系邀请人重新发送。' })
    reply.header('Cache-Control', 'no-store')
    try { return await previewInvite(body.data.token) }
    catch (err) { return sendUserError(reply, err) }
  })

  app.post('/api/users/invites/accept', async (request, reply) => {
    const body = acceptInviteSchema.safeParse(request.body)
    if (!body.success) {
      return reply.code(400).send({ error: body.error.issues.find(issue => issue.path[0] === 'password')?.message ?? 'invalid request body' })
    }
    try {
      const user = await acceptInvite(body.data)
      const token = app.jwt.sign(userSessionPayload(user), { expiresIn: '7d' })
      return { token, user }
    } catch (err) {
      return sendUserError(reply, err)
    }
  })

  app.get('/api/users/me', { preHandler: requireUser }, async (request) => {
    return { user: request.currentUser! }
  })

  app.get('/api/users/payment-providers', { preHandler: requireUser }, async () => {
    const onlinePaymentsEnabled = await isOnlinePaymentEnabled()
    return {
      onlinePaymentsEnabled,
      providers: getAvailableProviders().filter(provider => onlinePaymentsEnabled || provider === 'manual'),
    }
  })

  app.get('/api/users/wallet', { preHandler: requireUser }, async (request) => {
    return {
      user: request.currentUser!,
      ...(await listWalletTransactions(request.currentUser!.id, 1, 10)),
    }
  })

  app.post('/api/users/payment-orders', { preHandler: requireUser }, async (request, reply) => {
    const body = createPaymentOrderSchema.safeParse(request.body)
    if (!body.success) {
      return reply.code(400).send({ error: 'invalid request body' })
    }
    try {
      const order = await createPaymentOrder({
        userId: request.currentUser!.id,
        amount: body.data.amount,
        provider: body.data.provider,
      })
      return reply.code(201).send({ order })
    } catch (err) {
      return sendUserError(reply, err)
    }
  })

  app.get<{ Querystring: { page?: string; pageSize?: string } }>(
    '/api/users/payment-orders',
    { preHandler: requireUser },
    async (request, reply) => {
      const query = paginationQuerySchema.safeParse(request.query)
      if (!query.success) {
        return reply.code(400).send({ error: 'invalid pagination query' })
      }
      return listPaymentOrdersForUser(request.currentUser!.id, query.data.page, query.data.pageSize)
    },
  )

  app.post<{ Params: { id: string } }>(
    '/api/users/payment-orders/:id/query',
    { preHandler: requireUser },
    async (request, reply) => {
      const id = request.params.id?.trim()
      if (!id) return reply.code(400).send({ error: 'invalid payment order id' })
      try {
        const order = await queryPaymentOrder({ id, userId: request.currentUser!.id })
        return { order }
      } catch (err) {
        return sendUserError(reply, err)
      }
    },
  )

  app.post('/api/users/redeem', { preHandler: requireUser }, async (request, reply) => {
    const body = redeemSchema.safeParse(request.body)
    if (!body.success) {
      return reply.code(400).send({ error: 'invalid request body' })
    }
    const userId = request.currentUser!.id
    if (!(await checkRateLimit(`redeem:${userId}`, REDEEM_RATE_LIMIT))) {
      return reply.code(429).send({ error: '兑换尝试过于频繁，请稍后再试' })
    }
    try {
      const result = await redeemCode(userId, body.data.code)
      return { ok: true, ...result }
    } catch (err) {
      return sendUserError(reply, err)
    }
  })

  app.get('/api/users/subscriptions', { preHandler: requireUser }, async (request) => {
    return { subscriptions: await listUserSubscriptions(request.currentUser!.id) }
  })

  app.get('/api/users/subscription-plans', { preHandler: requireUser }, async () => {
    const [plans, onlinePaymentsEnabled] = await Promise.all([listPlans(true), isOnlinePaymentEnabled()])
    const waffo = waffoConfiguration()
    return {
      plans: plans.map(({ waffoProductId, ...plan }) => ({
        ...plan,
        checkoutAvailable: plan.paymentProvider !== 'waffo' || Boolean(onlinePaymentsEnabled && waffo.configured && waffoProductId && plan.hasAccounts),
      })),
      waffo: { configured: waffo.configured, mode: waffo.mode },
      onlinePaymentsEnabled,
    }
  })

  app.post('/api/users/subscriptions/purchase', { preHandler: requireUser }, async (request, reply) => {
    const body = purchaseSchema.safeParse(request.body)
    if (!body.success) {
      return reply.code(400).send({ error: 'invalid request body' })
    }
    try {
      const result = await purchaseSubscription(request.currentUser!.id, body.data.planId)
      return reply.code(201).send({ ok: true, ...result })
    } catch (err) {
      return sendUserError(reply, err)
    }
  })

  app.get<{ Querystring: { page?: string; pageSize?: string } }>(
    '/api/users/wallet/transactions',
    { preHandler: requireUser },
    async (request, reply) => {
      const query = paginationQuerySchema.safeParse(request.query)
      if (!query.success) {
        return reply.code(400).send({ error: 'invalid pagination query' })
      }
      return listWalletTransactions(request.currentUser!.id, query.data.page, query.data.pageSize)
    },
  )

  app.get<{ Querystring: { page?: string; pageSize?: string; startDate?: string; endDate?: string; status?: string } }>(
    '/api/users/usage',
    { preHandler: requireUser },
    async (request, reply) => {
      const query = usageQuerySchema.safeParse(request.query)
      if (!query.success) {
        return reply.code(400).send({ error: 'invalid query' })
      }
      return listUserUsage(request.currentUser!.id, query.data.page, query.data.pageSize, {
        startDate: query.data.startDate,
        endDate: query.data.endDate,
        status: query.data.status,
      })
    },
  )

  app.get('/api/users/usage/summary', { preHandler: requireUser }, async (request) => {
    return userUsageSummary(request.currentUser!.id)
  })

  app.get<{ Querystring: { days?: string } }>('/api/users/usage/daily', { preHandler: requireUser }, async (request, reply) => {
    const query = z.object({ days: z.coerce.number().int().refine((days) => days === 7 || days === 30).default(30) }).safeParse(request.query)
    if (!query.success) return reply.code(400).send({ error: 'invalid query' })
    const [daily, failureCategories] = await Promise.all([
      userUsageDaily(request.currentUser!.id, query.data.days as 7 | 30),
      userFailureCategoriesToday(request.currentUser!.id),
    ])
    return { daily, failureCategories }
  })

  // Read-only group list so users can bind a key to a group (but not manage groups).
  app.get('/api/users/account-groups', { preHandler: requireUser }, async () => {
    const groups = await listGroups()
    return {
      groups: groups.map((g) => ({
        id: g.id, name: publicGroupName(g.name), rateMultiplier: g.rateMultiplier,
        ...(g.geminiSearchPricePer1k > 0 ? { geminiSearchPricePer1k: g.geminiSearchPricePer1k } : {}),
        providers: publicKeyProviders(g.providers),
      })),
    }
  })

  app.get('/api/users/keys', { preHandler: requireUser }, async (request) => {
    return { keys: (await listApiKeysForUser(request.currentUser!.id)).map(key => ({ ...key, allowedProviders: publicKeyProviders(key.allowedProviders) })) }
  })

  app.post('/api/users/keys', { preHandler: requireUser }, async (request, reply) => {
    const body = createKeySchema.safeParse(request.body)
    if (!body.success) {
      return reply.code(400).send({ error: 'invalid request body' })
    }
    if (body.data.accountGroupId && !(await groupExists(body.data.accountGroupId))) {
      return reply.code(400).send({ error: 'account group not found' })
    }
    const user = request.currentUser!
    try {
      return reply.code(201).send(await createApiKey({
        ...body.data,
        allowedProviders: internalKeyProviders(body.data.allowedProviders),
        userId: user.id,
        ownerLabel: user.name || user.email,
        modelMappings: normalizeModelMappings(body.data.modelMappings),
      }, {
        maxActive: config.API_KEY_MAX_ACTIVE_PER_USER,
        maxPerHour: config.API_KEY_MAX_CREATES_PER_HOUR,
      }))
    } catch (err) {
      if (err instanceof ApiKeyLimitError) return reply.code(429).send({ error: err.message })
      throw err
    }
  })

  app.get<{ Params: { id: string } }>(
    '/api/users/keys/:id/secret',
    { preHandler: requireUser },
    async (request, reply) => {
      const params = idParamSchema.safeParse(request.params)
      if (!params.success) {
        return reply.code(400).send({ error: 'invalid key id' })
      }
      const key = await getApiKeySecret(params.data.id, request.currentUser!.id)
      if (!key) {
        return reply.code(404).send({ error: 'full API key is unavailable' })
      }
      return { key }
    },
  )

  app.patch<{ Params: { id: string } }>(
    '/api/users/keys/:id',
    { preHandler: requireUser },
    async (request, reply) => {
      const params = idParamSchema.safeParse(request.params)
      const body = updateKeySchema.safeParse(request.body)
      if (!params.success || !body.success) {
        return reply.code(400).send({ error: 'invalid request body' })
      }
      if (body.data.accountGroupId && !(await groupExists(body.data.accountGroupId))) {
        return reply.code(400).send({ error: 'account group not found' })
      }
      try {
        await updateApiKey(params.data.id, {
          ...body.data,
          allowedProviders: internalKeyProviders(body.data.allowedProviders),
          modelMappings:
            'modelMappings' in body.data
              ? normalizeModelMappings(body.data.modelMappings)
              : undefined,
        }, request.currentUser!.id, {
          maxActive: config.API_KEY_MAX_ACTIVE_PER_USER,
          maxPerHour: config.API_KEY_MAX_CREATES_PER_HOUR,
        })
      } catch (err) {
        if (err instanceof ApiKeyLimitError) return reply.code(429).send({ error: err.message })
        throw err
      }
      return { ok: true }
    },
  )

  app.delete<{ Params: { id: string } }>(
    '/api/users/keys/:id',
    { preHandler: requireUser },
    async (request, reply) => {
      const params = idParamSchema.safeParse(request.params)
      if (!params.success) {
        return reply.code(400).send({ error: 'invalid key id' })
      }
      const deleted = await deleteApiKey(params.data.id, request.currentUser!.id)
      if (deleted === 0) return reply.code(404).send({ error: 'API key not found' })
      return { ok: true }
    },
  )
}
