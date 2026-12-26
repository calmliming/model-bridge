import { adminSessionVersion } from '../auth/sessionVersion'
import { randomBytes } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { eq } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../db/index'
import { oauthSessions } from '../db/schema'
import { config } from '../config'
import { emailRegistrationConfigured } from '../users/registrationEmail'
import { waffoConfiguration } from '../payments/providers/waffo'
import { changeAdminPassword, getAdminUserId, getAdminUsername, verifyAdminCredentials } from '../auth/admin'
import { adminPasswordSchema, ADMIN_PASSWORD_REQUIREMENT } from '../auth/password'
import { checkLoginRateLimit, turnstileEnabled, verifyTurnstileToken } from '../auth/security'
import { createApiKey, deleteApiKey, getApiKeySecret, listApiKeys, updateApiKey } from '../keys/manager'
import { dashboardOverview, dashboardRecentLogs, statsSummary } from '../usage/stats'
import {
  createAccount,
  deleteAccount,
  deleteAccounts,
  listAccounts,
  setAccountAutopause,
  setAccountConcurrencyLimit,
  setAccountGroups,
  setAccountNotes,
  setAccountProxyUrl,
  setAccountStatus,
  setAccountWeight,
  updateAccounts,
  updateAccountMetadata,
} from '../accounts/manager'
import { isRequestIdHeader } from '../http/upstreamDiagnostics'
import { addGroupMember, createGroup, deleteGroup, listGroupMembers, listGroups, removeGroupMember, setMemberWeight, updateGroup } from '../accounts/groups'
import { AccountTestError, refreshAccountQuota, testAccountConnectivity } from '../accounts/tester'
import {
  OpenAIQuotaError,
  queryOpenAIAccountQuota,
  resetOpenAIAccountQuota,
} from '../accounts/openaiQuota'
import {
  ClaudeResetError,
  claudeResetOutcomeMessage,
  queryClaudeResetCredits,
  redeemClaudeResetCredit,
} from '../accounts/claudeResetCredits'
import { getProvider, isSupportedProvider } from '../providers/registry'
import { PROVIDER_IDS } from '../providers/types'
import { OAuthConfigurationError } from '../providers/oauthErrors'
import { requireAdmin } from '../middleware/adminAuth'
import { normalizeModelMappings } from '../keys/modelMapping'
import {
  getOpenAiSchedulingStrategy,
  groupUnavailableSchema,
  getGroupUnavailableResponses,
  setGroupUnavailableResponses,
  getPanelRateLimitSettings,
  getQuotaAutopausePercent,
  isOnlinePaymentEnabled,
  isRegistrationEnabled,
  setOnlinePaymentEnabled,
  setOpenAiSchedulingStrategy,
  setPanelRateLimitSettings,
  setQuotaAutopausePercent,
  setRegistrationEnabled,
} from '../db/settings'
import {
  assignSubscription,
  createPlan,
  deletePlan,
  listPlans,
  listSubscriptionsForUser,
  SubscriptionError,
  updatePlan,
} from '../subscriptions/manager'
import {
  createUserInvite,
  getUserById,
  listUserUsage,
  listUsers,
  updateUser,
  UserManagerError,
} from '../users/manager'
import { adjustWalletUsd, listWalletTransactions } from '../wallet/manager'
import {
  cancelPaymentOrder,
  closeOnlinePaymentOrder,
  confirmPaymentOrder,
  listPaymentOrders,
  PaymentOrderError,
  queryPaymentOrder,
  queryPaymentRefund,
  refundPaymentOrder,
} from '../payments/manager'
import {
  deleteRedeemCode,
  exportRedeemCodes,
  generateRedeemCodes,
  listRedeemCodes,
  RedeemError,
  setRedeemCodeStatus,
} from '../redeem/manager'
import {
  checkSystemUpdates,
  getSystemUpdateStatus,
  startSystemUpdate,
  UpdaterError,
} from '../system/updater'
import { getSystemVersionInfo } from '../system/version'
import { assertSafeUpstreamUrl } from '../http/urlGuard'
import { resetPanelRateLimitSettingsCache } from '../middleware/panelRateLimit'

const loginSchema = z.object({
  username: z.string().min(1),
  password: z.string().min(1),
  turnstileToken: z.string().optional(),
})

const providerSchema = z.enum(PROVIDER_IDS)

function safeBaseUrl(value: string): boolean {
  try {
    assertSafeUpstreamUrl(value)
    return true
  } catch {
    return false
  }
}

const optionalBaseUrlSchema = z
  .string()
  .trim()
  .url()
  .refine((value) => value.startsWith('https://') || value.startsWith('http://'), 'baseUrl must be http(s)')
  .refine(safeBaseUrl, 'baseUrl is blocked by upstream URL guard')
  .optional()

const changePasswordSchema = z.object({
  currentPassword: z.string().min(1),
  newPassword: adminPasswordSchema,
})

const inviteUserSchema = z.object({
  email: z.string().email(),
  name: z.string().trim().min(1).optional(),
})

const updateUserSchema = z
  .object({
    name: z.string().trim().min(1).optional(),
    status: z.enum(['active', 'disabled']).optional(),
    // null = clear the limit (unlimited); omitted = unchanged.
    concurrencyLimit: z.number().int().positive().nullable().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: 'no fields to update' })

const walletAdjustSchema = z.object({
  amount: z.number().refine((v) => Number.isFinite(v) && v !== 0, {
    message: 'amount must be non-zero',
  }),
  note: z.string().trim().max(500).optional(),
})

const createKeySchema = z.object({
  userId: z.string().trim().min(1).nullable().optional(),
  name: z.string().min(1),
  ownerLabel: z.string().optional(),
  allowedProviders: z.array(providerSchema).optional(),
  allowedModels: z.array(z.string().trim().min(1)).optional(),
  modelMappings: z.record(z.string()).optional(),
  accountGroupId: z.string().trim().min(1).nullable().optional(),
  rateLimit: z.number().int().positive().optional(),
  concurrencyLimit: z.number().int().positive().optional(),
  quotaLimit: z.number().positive().optional(),
  expiresAt: z.number().int().optional(),
})

const updateKeySchema = z
  .object({
    userId: z.string().trim().min(1).nullable().optional(),
    enabled: z.boolean().optional(),
    name: z.string().min(1).optional(),
    ownerLabel: z.string().nullable().optional(),
    allowedProviders: z.array(providerSchema).nullable().optional(),
    allowedModels: z.array(z.string().trim().min(1)).nullable().optional(),
    modelMappings: z.record(z.string()).nullable().optional(),
    accountGroupId: z.string().trim().min(1).nullable().optional(),
    rateLimit: z.number().int().positive().nullable().optional(),
    concurrencyLimit: z.number().int().positive().nullable().optional(),
    quotaLimit: z.number().positive().nullable().optional(),
    expiresAt: z.number().int().nullable().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: 'no fields to update' })

const idParamSchema = z.object({
  id: z.string().min(1),
})

const oauthStartSchema = z.object({
  provider: z.enum(['claude', 'openai', 'gemini', 'antigravity', 'grok']),
  name: z.string().min(1),
})

const oauthFinishSchema = z
  .object({
    state: z.string().optional(),
    code: z.string().optional(),
    callbackUrl: z.string().optional(),
  })
  .refine((v) => !!(v.state && v.code) || !!v.callbackUrl, {
    message: 'need (state+code) or callbackUrl',
  })

const accountUpdateSchema = z
  .object({
    imageSizeTiers: z.array(z.enum(['1K', '2K', '4K', '8K'])).max(4).transform(values => [...new Set(values)]).optional(),
    upstreamRequestIdHeader: z.string().trim().refine(isRequestIdHeader).nullable().optional(),
    status: z.enum(['active', 'disabled']).optional(),
    weight: z.number().int().min(1).max(100).optional(),
    concurrencyLimit: z.number().int().min(1).max(1000).nullable().optional(),
    groupIds: z.array(z.string().trim().min(1)).optional(),
    notes: z.string().trim().max(1000).nullable().optional(),
    // 0 = disable early auto-pause; 1-100 = own threshold; null = inherit global
    autopausePercent: z.number().int().min(0).max(100).nullable().optional(),
    proxyUrl: optionalBaseUrlSchema.nullable(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: 'no fields to update' })

const accountIdsSchema = z.object({
  ids: z.array(z.string().trim().min(1)).min(1).max(200),
})

const accountBulkUpdateSchema = z.object({
  ids: accountIdsSchema.shape.ids,
  patch: accountUpdateSchema,
})

const geminiSearchPricePer1k = z.number().finite().nonnegative().max(1_000_000).optional()

const createGroupSchema = z.object({
  geminiSearchPricePer1k,
  name: z.string().trim().min(1).max(100),
  description: z.string().trim().max(500).nullable().optional(),
  imageBillingMode: z.enum(['tokens', 'per_image', 'both']).optional(),
  rateMultiplier: z.number().positive().max(100).optional(),
  allowedModels: z.array(z.string().trim().min(1).max(200)).min(1).max(200).nullable().optional(),
})

const updateGroupSchema = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    description: z.string().trim().max(500).nullable().optional(),
    imageBillingMode: z.enum(['tokens', 'per_image', 'both']).optional(),
    geminiSearchPricePer1k,
    rateMultiplier: z.number().positive().max(100).optional(),
    allowedModels: z.array(z.string().trim().min(1).max(200)).min(1).max(200).nullable().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: 'no fields to update' })

const memberWeightSchema = z.object({
  accountId: z.string().trim().min(1),
  weight: z.number().int().min(1).max(100).nullable(),
})

const addMemberSchema = z.object({
  accountId: z.string().trim().min(1),
})

const generateRedeemCodesSchema = z.object({
  count: z.number().int().min(1).max(1000),
  valueUsd: z.number().positive(),
  expiresAt: z.number().int().positive().nullable().optional(),
  note: z.string().trim().max(500).nullable().optional(),
})

const redeemCodesQuerySchema = z.object({
  page: z.coerce.number().int().positive().max(100_000).default(1),
  pageSize: z.coerce.number().int().positive().max(100).default(20),
  status: z.enum(['unused', 'used', 'disabled']).optional(),
  batchId: z.string().trim().min(1).optional(),
  validity: z.enum(['valid', 'expired', 'permanent']).optional(),
})

const updateRedeemCodeSchema = z.object({
  status: z.enum(['unused', 'disabled']),
})

const updateSettingsSchema = z
  .object({
    registrationEnabled: z.boolean().optional(),
    onlinePaymentsEnabled: z.boolean().optional(),
    quotaAutopausePercent: z.number().int().min(1).max(100).optional(),
    openaiSchedulingStrategy: z.enum(['weighted_lru', 'prefer_soonest_reset']).optional(),
    groupUnavailableResponses: groupUnavailableSchema.optional(),
    panelAuthenticatedRateLimit: z.number().int().positive().max(100_000).optional(),
    panelPublicRateLimit: z.number().int().positive().max(100_000).optional(),
    panelWriteRateLimit: z.number().int().positive().max(100_000).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: 'no fields to update' })

const planFields = {
  name: z.string().trim().min(1).max(100),
  description: z.string().trim().max(500).nullable().optional(),
  groupId: z.string().trim().min(1),
  price: z.number().min(0).optional(),
  dailyLimitUsd: z.number().positive().nullable().optional(),
  weeklyLimitUsd: z.number().positive().nullable().optional(),
  monthlyLimitUsd: z.number().positive().nullable().optional(),
  validityDays: z.number().int().positive().max(3650).optional(),
  forSale: z.boolean().optional(),
  sortOrder: z.number().int().optional(),
  paymentProvider: z.enum(['wallet', 'waffo']).optional(),
  waffoProductId: z.string().trim().regex(/^PROD_[A-Za-z0-9_-]+$/).nullable().optional(),
  quotaMode: z.enum(['spend', 'usage']).optional(),
  usageProfile: z.enum(['base', 'opencode-go']).optional(),
  fiveHourLimitPoints: z.number().finite().positive().nullable().optional(),
  weeklyLimitPoints: z.number().finite().positive().nullable().optional(),
  monthlyLimitPoints: z.number().finite().positive().nullable().optional(),
}
const createPlanSchema = z.object(planFields)
const updatePlanSchema = z
  .object({
    name: planFields.name.optional(),
    description: planFields.description,
    groupId: planFields.groupId.optional(),
    price: planFields.price,
    dailyLimitUsd: planFields.dailyLimitUsd,
    weeklyLimitUsd: planFields.weeklyLimitUsd,
    monthlyLimitUsd: planFields.monthlyLimitUsd,
    validityDays: planFields.validityDays,
    forSale: planFields.forSale,
    sortOrder: planFields.sortOrder,
    paymentProvider: planFields.paymentProvider,
    waffoProductId: planFields.waffoProductId,
    quotaMode: planFields.quotaMode,
    usageProfile: planFields.usageProfile,
    fiveHourLimitPoints: planFields.fiveHourLimitPoints,
    weeklyLimitPoints: planFields.weeklyLimitPoints,
    monthlyLimitPoints: planFields.monthlyLimitPoints,
  })
  .refine((v) => Object.keys(v).length > 0, { message: 'no fields to update' })

const assignSubscriptionSchema = z.object({
  planId: z.string().trim().min(1),
  note: z.string().trim().max(500).nullable().optional(),
})

const importTokenSchema = z.object({
  provider: providerSchema,
  name: z.string().min(1),
  accessToken: z.string().min(1),
  refreshToken: z.string().optional(),
  baseUrl: optionalBaseUrlSchema,
  expiresAt: z.number().int().positive().optional(),
  concurrencyLimit: z.number().int().min(1).max(1000).nullable().optional(),
  notes: z.string().trim().max(1000).nullable().optional(),
})

// Standard format: model-bridge native format
const batchImportAccountSchema = z.object({
  provider: providerSchema,
  name: z.string().min(1),
  accessToken: z.string().min(1),
  refreshToken: z.string().optional(),
  baseUrl: optionalBaseUrlSchema,
  expiresAt: z.number().int().positive().optional(),
  weight: z.number().int().min(1).max(100).optional(),
  concurrencyLimit: z.number().int().min(1).max(1000).nullable().optional(),
  groupIds: z.array(z.string()).optional(),
  notes: z.string().trim().max(1000).nullable().optional(),
})

// Codex format: compatibility with Codex session exports
const codexAccountSchema = z.object({
  type: z.literal('codex'),
  email: z.string().email(),
  token_source: z.string(),
  access_token: z.string().min(1),
  refresh_token: z.string().optional(),
  id_token: z.string().optional(),
  saved_at: z.string().optional(),
  // Optional fields for naming and grouping
  name: z.string().optional(),
  weight: z.number().int().min(1).max(100).optional(),
  concurrencyLimit: z.number().int().min(1).max(1000).nullable().optional(),
  groupIds: z.array(z.string()).optional(),
  notes: z.string().trim().max(1000).nullable().optional(),
})

const batchImportSchema = z.object({
  accounts: z.array(z.union([batchImportAccountSchema, codexAccountSchema])).min(1).max(100),
})

const paginationQuerySchema = z.object({
  page: z.coerce.number().int().positive().max(100_000).default(1),
  pageSize: z.coerce.number().int().positive().max(100).default(10),
})

const usageQuerySchema = paginationQuerySchema.extend({
  startDate: z.coerce.number().int().positive().optional(),
  endDate: z.coerce.number().int().positive().optional(),
})

const optionalTrimmedQuery = (max: number) =>
  z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    z.string().trim().min(1).max(max).optional(),
  )

const recentLogsQuerySchema = paginationQuerySchema.extend({
  provider: optionalTrimmedQuery(40).refine(
    (value) => value == null || /^[a-z][a-z0-9_-]*$/i.test(value),
    'invalid provider',
  ),
  model: optionalTrimmedQuery(160),
  key: optionalTrimmedQuery(120),
  status: z.enum(['success', 'error']).optional(),
  modelMismatch: z.preprocess(
    (value) => value === 'true' ? true : value === 'false' ? false : value,
    z.boolean().optional(),
  ),
})

const paymentOrdersQuerySchema = paginationQuerySchema.extend({
  status: z.enum(['pending', 'paid', 'canceled', 'expired']).optional(),
  search: z.string().trim().min(1).max(200).optional(),
  startDate: z.coerce.number().int().nonnegative().optional(),
  endDate: z.coerce.number().int().positive().optional(),
}).refine(query => query.startDate == null || query.endDate == null || query.startDate < query.endDate, {
  message: '结束日期必须晚于开始日期',
})

const paymentOrderActionSchema = z.object({
  providerOrderId: z.string().trim().max(200).optional(),
  note: z.string().trim().max(500).optional(),
})

const paymentRefundSchema = z.object({
  amount: z.number().positive(),
  reason: z.string().trim().max(256).optional(),
  outRequestNo: z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/).optional(),
})

function sendUserManagerError(
  reply: { code: (statusCode: number) => { send: (body: unknown) => unknown } },
  err: unknown,
) {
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

async function batchTestAccounts(ids: string[]) {
  const targetIds = [...new Set(ids)]
  const results: Array<{
    id: string
    success: boolean
    message?: string
    latencyMs?: number
    checkedAt?: number
    error?: string
  }> = []
  let index = 0
  const workerCount = Math.min(3, targetIds.length)
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (index < targetIds.length) {
        const id = targetIds[index++]
        try {
          const result = await testAccountConnectivity(id)
          results.push({
            id,
            success: result.success,
            message: result.message,
            latencyMs: result.latencyMs,
            checkedAt: result.checkedAt,
          })
        } catch (err) {
          results.push({
            id,
            success: false,
            error: err instanceof Error ? err.message : String(err),
          })
        }
      }
    }),
  )
  const successCount = results.filter((r) => r.success).length
  return {
    total: results.length,
    successCount,
    failureCount: results.length - successCount,
    results,
  }
}

async function batchRefreshQuotaAccounts(ids: string[]) {
  const targetIds = [...new Set(ids)]
  const results: Array<{
    id: string
    success: boolean
    message?: string
    latencyMs?: number
    checkedAt?: number
    error?: string
  }> = []
  let index = 0
  const workerCount = Math.min(3, targetIds.length)
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (index < targetIds.length) {
        const id = targetIds[index++]
        try {
          const result = await refreshAccountQuota(id)
          results.push({
            id,
            success: result.success,
            message: result.message,
            latencyMs: result.latencyMs,
            checkedAt: result.checkedAt,
          })
        } catch (err) {
          results.push({
            id,
            success: false,
            error: err instanceof Error ? err.message : String(err),
          })
        }
      }
    }),
  )
  const successCount = results.filter((r) => r.success).length
  return {
    total: results.length,
    successCount,
    failureCount: results.length - successCount,
    results,
  }
}

/** Registers all `/api/admin/*` endpoints used by the dashboard. */
export function registerAdminRoutes(app: FastifyInstance): void {
  // ── Authentication ───────────────────────────────────────
  app.post('/api/admin/login', async (request, reply) => {
    const body = loginSchema.safeParse(request.body)
    if (!body.success) {
      return reply.code(400).send({ error: 'invalid request body' })
    }
    if (!(await checkLoginRateLimit(request.ip, body.data.username))) {
      return reply.code(429).send({ error: '登录尝试过于频繁，请稍后再试' })
    }
    if (!(await verifyTurnstileToken(body.data.turnstileToken, request.ip))) {
      return reply.code(400).send({ error: '人机验证失败，请重试' })
    }
    if (!(await verifyAdminCredentials(body.data.username, body.data.password))) {
      return reply.code(401).send({ error: 'invalid username or password' })
    }
    const token = app.jwt.sign({ sub: body.data.username, role: 'admin', ver: adminSessionVersion() }, { expiresIn: '7d' })
    return { token, username: body.data.username }
  })

  app.get('/api/admin/me', { preHandler: requireAdmin }, async () => {
    const [username, userId] = await Promise.all([getAdminUsername(), getAdminUserId()])
    const user = userId ? await getUserById(userId) : null
    return { username, balance: user?.balance ?? 0 }
  })

  app.post('/api/admin/change-password', { preHandler: requireAdmin }, async (request, reply) => {
    const body = changePasswordSchema.safeParse(request.body)
    if (!body.success) {
      return reply.code(400).send({ error: `请填写当前密码；新${ADMIN_PASSWORD_REQUIREMENT}` })
    }
    if (!(await changeAdminPassword(body.data.currentPassword, body.data.newPassword))) {
      return reply.code(400).send({ error: 'current password is incorrect' })
    }
    return { ok: true }
  })

  // ── Platform settings ───────────────────────────────────
  app.get('/api/admin/settings', { preHandler: requireAdmin }, async () => {
    const panelLimits = await getPanelRateLimitSettings()
    return {
      registrationEnabled: await isRegistrationEnabled(),
      emailRegistrationReady: emailRegistrationConfigured(),
      onlinePaymentsEnabled: await isOnlinePaymentEnabled(),
      turnstileEnabled: turnstileEnabled(),
      turnstileConfigured: !!(config.TURNSTILE_SITE_KEY || config.TURNSTILE_SECRET_KEY),
      securityHeadersEnabled: config.SECURITY_HEADERS_ENABLED,
      quotaAutopausePercent: await getQuotaAutopausePercent(),
      openaiSchedulingStrategy: await getOpenAiSchedulingStrategy(),
      groupUnavailableResponses: await getGroupUnavailableResponses(),
      panelAuthenticatedRateLimit: panelLimits.authenticated,
      panelPublicRateLimit: panelLimits.public,
      panelWriteRateLimit: panelLimits.write,
    }
  })

  app.patch('/api/admin/settings', { preHandler: requireAdmin }, async (request, reply) => {
    const body = updateSettingsSchema.safeParse(request.body)
    if (!body.success) {
      return reply.code(400).send({ error: 'invalid request body' })
    }
    if (body.data.registrationEnabled !== undefined) {
      await setRegistrationEnabled(body.data.registrationEnabled)
    }
    if (body.data.onlinePaymentsEnabled !== undefined) {
      await setOnlinePaymentEnabled(body.data.onlinePaymentsEnabled)
    }
    if (body.data.quotaAutopausePercent !== undefined) {
      await setQuotaAutopausePercent(body.data.quotaAutopausePercent)
    }
    if (body.data.openaiSchedulingStrategy !== undefined) {
      await setOpenAiSchedulingStrategy(body.data.openaiSchedulingStrategy)
    }
    if (body.data.groupUnavailableResponses !== undefined) {
      await setGroupUnavailableResponses(body.data.groupUnavailableResponses)
    }
    await setPanelRateLimitSettings({
      authenticated: body.data.panelAuthenticatedRateLimit,
      public: body.data.panelPublicRateLimit,
      write: body.data.panelWriteRateLimit,
    })
    resetPanelRateLimitSettingsCache()
    const panelLimits = await getPanelRateLimitSettings()
    return {
      registrationEnabled: await isRegistrationEnabled(),
      emailRegistrationReady: emailRegistrationConfigured(),
      onlinePaymentsEnabled: await isOnlinePaymentEnabled(),
      turnstileEnabled: turnstileEnabled(),
      turnstileConfigured: !!(config.TURNSTILE_SITE_KEY || config.TURNSTILE_SECRET_KEY),
      securityHeadersEnabled: config.SECURITY_HEADERS_ENABLED,
      quotaAutopausePercent: await getQuotaAutopausePercent(),
      openaiSchedulingStrategy: await getOpenAiSchedulingStrategy(),
      groupUnavailableResponses: await getGroupUnavailableResponses(),
      panelAuthenticatedRateLimit: panelLimits.authenticated,
      panelPublicRateLimit: panelLimits.public,
      panelWriteRateLimit: panelLimits.write,
    }
  })

  // ── System update ────────────────────────────────────────
  app.get('/api/admin/system/version', { preHandler: requireAdmin }, async () => {
    return getSystemVersionInfo()
  })

  app.get('/api/admin/system/check-updates', { preHandler: requireAdmin }, async () => {
    return checkSystemUpdates()
  })

  app.post('/api/admin/system/update', { preHandler: requireAdmin }, async (_request, reply) => {
    try {
      return reply.code(202).send(await startSystemUpdate())
    } catch (err) {
      if (err instanceof UpdaterError) {
        return reply.code(err.statusCode).send({ error: err.message })
      }
      throw err
    }
  })

  app.get('/api/admin/system/update-status', { preHandler: requireAdmin }, async () => {
    return getSystemUpdateStatus()
  })

  // ── SaaS users / wallet ─────────────────────────────────
  app.get('/api/admin/users', { preHandler: requireAdmin }, async () => {
    return { users: await listUsers() }
  })

  app.post('/api/admin/users/invite', { preHandler: requireAdmin }, async (request, reply) => {
    const body = inviteUserSchema.safeParse(request.body)
    if (!body.success) {
      return reply.code(400).send({ error: 'invalid request body' })
    }
    try {
      const createdBy = (request.user as { sub?: string } | undefined)?.sub ?? 'admin'
      const result = await createUserInvite({ ...body.data, createdBy })
      const host = request.headers.host ?? ''
      const origin =
        typeof request.headers.origin === 'string'
          ? request.headers.origin
          : host
            ? `http://${host}`
            : ''
      const inviteUrl = origin
        ? `${origin}/accept-invite?token=${encodeURIComponent(result.token)}`
        : `/accept-invite?token=${encodeURIComponent(result.token)}`
      return reply.code(201).send({ ...result, inviteUrl })
    } catch (err) {
      return sendUserManagerError(reply, err)
    }
  })

  app.patch<{ Params: { id: string } }>(
    '/api/admin/users/:id',
    { preHandler: requireAdmin },
    async (request, reply) => {
      const params = idParamSchema.safeParse(request.params)
      const body = updateUserSchema.safeParse(request.body)
      if (!params.success || !body.success) {
        return reply.code(400).send({ error: 'invalid request body' })
      }
      if (body.data.status === 'disabled' && params.data.id === await getAdminUserId()) return reply.code(400).send({ error: '不能禁用系统管理员账户' })
      const user = await updateUser({ id: params.data.id, ...body.data })
      if (!user) return reply.code(404).send({ error: 'user not found' })
      return { user }
    },
  )

  app.post<{ Params: { id: string } }>(
    '/api/admin/users/:id/wallet',
    { preHandler: requireAdmin },
    async (request, reply) => {
      const params = idParamSchema.safeParse(request.params)
      const body = walletAdjustSchema.safeParse(request.body)
      if (!params.success || !body.success) {
        return reply.code(400).send({ error: 'invalid request body' })
      }
      try {
        const createdBy = (request.user as { sub?: string } | undefined)?.sub ?? 'admin'
        const transaction = await adjustWalletUsd({
          userId: params.data.id,
          amount: body.data.amount,
          note: body.data.note ?? null,
          createdBy,
        })
        return { transaction }
      } catch (err) {
        return reply.code(400).send({ error: (err as Error).message })
      }
    },
  )

  app.post<{ Params: { id: string } }>(
    '/api/admin/payment-orders/:id/query',
    { preHandler: requireAdmin },
    async (request, reply) => {
      const params = idParamSchema.safeParse(request.params)
      if (!params.success) return reply.code(400).send({ error: 'invalid payment order id' })
      try {
        return { order: await queryPaymentOrder({ id: params.data.id }) }
      } catch (err) {
        return sendUserManagerError(reply, err)
      }
    },
  )

  app.post<{ Params: { id: string } }>(
    '/api/admin/payment-orders/:id/close',
    { preHandler: requireAdmin },
    async (request, reply) => {
      const params = idParamSchema.safeParse(request.params)
      if (!params.success) return reply.code(400).send({ error: 'invalid payment order id' })
      try {
        const closedBy = (request.user as { sub?: string } | undefined)?.sub ?? 'admin'
        return { order: await closeOnlinePaymentOrder({ id: params.data.id, closedBy }) }
      } catch (err) {
        return sendUserManagerError(reply, err)
      }
    },
  )

  app.post<{ Params: { id: string } }>(
    '/api/admin/payment-orders/:id/refunds',
    { preHandler: requireAdmin },
    async (request, reply) => {
      const params = idParamSchema.safeParse(request.params)
      const body = paymentRefundSchema.safeParse(request.body)
      if (!params.success || !body.success) {
        return reply.code(400).send({ error: 'invalid refund request' })
      }
      try {
        const refund = await refundPaymentOrder({ id: params.data.id, ...body.data })
        return reply.code(201).send({ refund })
      } catch (err) {
        return sendUserManagerError(reply, err)
      }
    },
  )

  app.get<{ Params: { id: string; outRequestNo: string } }>(
    '/api/admin/payment-orders/:id/refunds/:outRequestNo',
    { preHandler: requireAdmin },
    async (request, reply) => {
      const params = z.object({
        id: z.string().trim().min(1),
        outRequestNo: z.string().trim().min(1).max(64),
      }).safeParse(request.params)
      if (!params.success) return reply.code(400).send({ error: 'invalid refund query' })
      try {
        return { refund: await queryPaymentRefund(params.data) }
      } catch (err) {
        return sendUserManagerError(reply, err)
      }
    },
  )

  app.get<{ Params: { id: string }; Querystring: { page?: string; pageSize?: string } }>(
    '/api/admin/users/:id/wallet',
    { preHandler: requireAdmin },
    async (request, reply) => {
      const params = idParamSchema.safeParse(request.params)
      const query = paginationQuerySchema.safeParse(request.query)
      if (!params.success || !query.success) {
        return reply.code(400).send({ error: 'invalid request' })
      }
      return listWalletTransactions(params.data.id, query.data.page, query.data.pageSize)
    },
  )

  app.get<{ Params: { id: string }; Querystring: { page?: string; pageSize?: string; startDate?: string; endDate?: string } }>(
    '/api/admin/users/:id/usage',
    { preHandler: requireAdmin },
    async (request, reply) => {
      const params = idParamSchema.safeParse(request.params)
      const query = usageQuerySchema.safeParse(request.query)
      if (!params.success || !query.success) {
        return reply.code(400).send({ error: 'invalid request' })
      }
      return listUserUsage(params.data.id, query.data.page, query.data.pageSize, {
        startDate: query.data.startDate,
        endDate: query.data.endDate,
      })
    },
  )

  app.get<{ Querystring: { page?: string; pageSize?: string; status?: string } }>(
    '/api/admin/payment-orders',
    { preHandler: requireAdmin },
    async (request, reply) => {
      const query = paymentOrdersQuerySchema.safeParse(request.query)
      if (!query.success) {
        return reply.code(400).send({ error: 'invalid pagination query' })
      }
      return listPaymentOrders(query.data)
    },
  )

  app.post<{ Params: { id: string } }>(
    '/api/admin/payment-orders/:id/confirm',
    { preHandler: requireAdmin },
    async (request, reply) => {
      const params = idParamSchema.safeParse(request.params)
      const body = paymentOrderActionSchema.safeParse(request.body)
      if (!params.success || !body.success) {
        return reply.code(400).send({ error: 'invalid request body' })
      }
      try {
        const paidBy = (request.user as { sub?: string } | undefined)?.sub ?? 'admin'
        const order = await confirmPaymentOrder({
          id: params.data.id,
          paidBy,
          providerOrderId: body.data.providerOrderId,
          note: body.data.note,
        })
        return { order }
      } catch (err) {
        return sendUserManagerError(reply, err)
      }
    },
  )

  app.post<{ Params: { id: string } }>(
    '/api/admin/payment-orders/:id/cancel',
    { preHandler: requireAdmin },
    async (request, reply) => {
      const params = idParamSchema.safeParse(request.params)
      const body = paymentOrderActionSchema.safeParse(request.body)
      if (!params.success || !body.success) {
        return reply.code(400).send({ error: 'invalid request body' })
      }
      try {
        const canceledBy = (request.user as { sub?: string } | undefined)?.sub ?? 'admin'
        const order = await cancelPaymentOrder({
          id: params.data.id,
          canceledBy,
          note: body.data.note,
        })
        return { order }
      } catch (err) {
        return sendUserManagerError(reply, err)
      }
    },
  )

  // ── API keys ─────────────────────────────────────────────
  app.get('/api/admin/keys', { preHandler: requireAdmin }, async () => {
    return { keys: await listApiKeys() }
  })

  app.post('/api/admin/keys', { preHandler: requireAdmin }, async (request, reply) => {
    const body = createKeySchema.safeParse(request.body)
    if (!body.success) {
      return reply.code(400).send({ error: 'invalid request body' })
    }
    const ownerId = body.data.userId ?? (await getAdminUserId())
    if (!ownerId) {
      return reply.code(500).send({ error: 'admin user is not initialized' })
    }
    const owner = await getUserById(ownerId)
    if (!owner || owner.status !== 'active') {
      return reply.code(400).send({ error: 'key owner user not found or disabled' })
    }
    return reply.code(201).send(await createApiKey({
      ...body.data,
      userId: ownerId,
      ownerLabel: body.data.ownerLabel?.trim() || owner.name,
      modelMappings: normalizeModelMappings(body.data.modelMappings),
    }))
  })

  app.get<{ Params: { id: string } }>(
    '/api/admin/keys/:id/secret',
    { preHandler: requireAdmin },
    async (request, reply) => {
      const params = idParamSchema.safeParse(request.params)
      if (!params.success) {
        return reply.code(400).send({ error: 'invalid key id' })
      }
      const key = await getApiKeySecret(params.data.id)
      if (!key) {
        return reply.code(404).send({ error: 'full API key is unavailable; recreate this key to enable copy' })
      }
      return { key }
    },
  )

  app.patch<{ Params: { id: string } }>(
    '/api/admin/keys/:id',
    { preHandler: requireAdmin },
    async (request, reply) => {
      const body = updateKeySchema.safeParse(request.body)
      if (!body.success) {
        return reply.code(400).send({ error: 'invalid request body' })
      }
      let owner: Awaited<ReturnType<typeof getUserById>> = null
      const patch = { ...body.data }
      if ('userId' in body.data) {
        const ownerId = body.data.userId ?? (await getAdminUserId())
        if (!ownerId) {
          return reply.code(500).send({ error: 'admin user is not initialized' })
        }
        owner = await getUserById(ownerId)
        if (!owner || owner.status !== 'active') {
          return reply.code(400).send({ error: 'key owner user not found or disabled' })
        }
        patch.userId = ownerId
      }
      await updateApiKey(request.params.id, {
        ...patch,
        ownerLabel:
          body.data.ownerLabel !== undefined
            ? body.data.ownerLabel
            : owner?.name,
        modelMappings:
          'modelMappings' in body.data
            ? normalizeModelMappings(body.data.modelMappings)
            : undefined,
      })
      return { ok: true }
    },
  )

  app.delete<{ Params: { id: string } }>(
    '/api/admin/keys/:id',
    { preHandler: requireAdmin },
    async (request, reply) => {
      const deleted = await deleteApiKey(request.params.id)
      if (deleted === 0) return reply.code(404).send({ error: 'API key not found' })
      return { ok: true }
    },
  )

  // ── Account groups ───────────────────────────────────────
  app.get('/api/admin/account-groups', { preHandler: requireAdmin }, async () => {
    return { groups: await listGroups() }
  })

  app.post('/api/admin/account-groups', { preHandler: requireAdmin }, async (request, reply) => {
    const body = createGroupSchema.safeParse(request.body)
    if (!body.success) {
      return reply.code(400).send({ error: 'invalid request body' })
    }
    return reply.code(201).send(await createGroup(body.data))
  })

  app.patch<{ Params: { id: string } }>(
    '/api/admin/account-groups/:id',
    { preHandler: requireAdmin },
    async (request, reply) => {
      const params = idParamSchema.safeParse(request.params)
      const body = updateGroupSchema.safeParse(request.body)
      if (!params.success || !body.success) {
        return reply.code(400).send({ error: 'invalid request body' })
      }
      await updateGroup(params.data.id, body.data)
      return { ok: true }
    },
  )

  app.delete<{ Params: { id: string } }>(
    '/api/admin/account-groups/:id',
    { preHandler: requireAdmin },
    async (request) => {
      await deleteGroup(request.params.id)
      return { ok: true }
    },
  )

  app.get<{ Params: { id: string } }>(
    '/api/admin/account-groups/:id/members',
    { preHandler: requireAdmin },
    async (request) => {
      return { members: await listGroupMembers(request.params.id) }
    },
  )

  app.patch<{ Params: { id: string } }>(
    '/api/admin/account-groups/:id/members',
    { preHandler: requireAdmin },
    async (request, reply) => {
      const body = memberWeightSchema.safeParse(request.body)
      if (!body.success) {
        return reply.code(400).send({ error: 'invalid request body' })
      }
      await setMemberWeight(request.params.id, body.data.accountId, body.data.weight)
      return { ok: true }
    },
  )

  app.post<{ Params: { id: string } }>(
    '/api/admin/account-groups/:id/members/add',
    { preHandler: requireAdmin },
    async (request, reply) => {
      const params = idParamSchema.safeParse(request.params)
      const body = addMemberSchema.safeParse(request.body)
      if (!params.success || !body.success) {
        return reply.code(400).send({ error: 'invalid request body' })
      }
      await addGroupMember(params.data.id, body.data.accountId)
      return reply.code(201).send({ ok: true })
    },
  )

  app.delete<{ Params: { id: string; accountId: string } }>(
    '/api/admin/account-groups/:id/members/:accountId',
    { preHandler: requireAdmin },
    async (request) => {
      await removeGroupMember(request.params.id, request.params.accountId)
      return { ok: true }
    },
  )

  // ── Redeem codes ─────────────────────────────────────────
  app.post('/api/admin/redeem-codes', { preHandler: requireAdmin }, async (request, reply) => {
    const body = generateRedeemCodesSchema.safeParse(request.body)
    if (!body.success) {
      return reply.code(400).send({ error: 'invalid request body' })
    }
    try {
      const result = await generateRedeemCodes({
        count: body.data.count,
        valueUsd: body.data.valueUsd,
        expiresAt: body.data.expiresAt ?? null,
        note: body.data.note ?? null,
        createdBy: 'admin',
      })
      return reply.code(201).send(result)
    } catch (err) {
      return sendUserManagerError(reply, err)
    }
  })

  app.get('/api/admin/redeem-codes', { preHandler: requireAdmin }, async (request, reply) => {
    const query = redeemCodesQuerySchema.safeParse(request.query)
    if (!query.success) {
      return reply.code(400).send({ error: 'invalid query' })
    }
    return listRedeemCodes(query.data)
  })

  app.get<{ Querystring: { batchId?: string } }>(
    '/api/admin/redeem-codes/export',
    { preHandler: requireAdmin },
    async (request, reply) => {
      const batchId = request.query.batchId?.trim()
      if (!batchId) {
        return reply.code(400).send({ error: 'batchId is required' })
      }
      return { codes: await exportRedeemCodes(batchId) }
    },
  )

  app.patch<{ Params: { id: string } }>(
    '/api/admin/redeem-codes/:id',
    { preHandler: requireAdmin },
    async (request, reply) => {
      const params = idParamSchema.safeParse(request.params)
      const body = updateRedeemCodeSchema.safeParse(request.body)
      if (!params.success || !body.success) {
        return reply.code(400).send({ error: 'invalid request body' })
      }
      try {
        await setRedeemCodeStatus(params.data.id, body.data.status)
        return { ok: true }
      } catch (err) {
        return sendUserManagerError(reply, err)
      }
    },
  )

  app.delete<{ Params: { id: string } }>(
    '/api/admin/redeem-codes/:id',
    { preHandler: requireAdmin },
    async (request, reply) => {
      try {
        await deleteRedeemCode(request.params.id)
        return { ok: true }
      } catch (err) {
        return sendUserManagerError(reply, err)
      }
    },
  )

  // ── Subscription plans ───────────────────────────────────
  app.get('/api/admin/subscription-plans', { preHandler: requireAdmin }, async () => {
    return { plans: await listPlans(false), waffo: waffoConfiguration() }
  })

  app.post('/api/admin/subscription-plans', { preHandler: requireAdmin }, async (request, reply) => {
    const body = createPlanSchema.safeParse(request.body)
    if (!body.success) {
      return reply.code(400).send({ error: 'invalid request body' })
    }
    try {
      return reply.code(201).send(await createPlan(body.data))
    } catch (err) {
      return sendUserManagerError(reply, err)
    }
  })

  app.patch<{ Params: { id: string } }>(
    '/api/admin/subscription-plans/:id',
    { preHandler: requireAdmin },
    async (request, reply) => {
      const body = updatePlanSchema.safeParse(request.body)
      if (!body.success) {
        return reply.code(400).send({ error: 'invalid request body' })
      }
      try {
        await updatePlan(request.params.id, body.data)
        return { ok: true }
      } catch (error) { return sendUserManagerError(reply, error) }
    },
  )

  app.delete<{ Params: { id: string } }>(
    '/api/admin/subscription-plans/:id',
    { preHandler: requireAdmin },
    async (request, reply) => {
      try {
        await deletePlan(request.params.id)
        return { ok: true }
      } catch (error) { return sendUserManagerError(reply, error) }
    },
  )

  app.get<{ Params: { id: string } }>(
    '/api/admin/users/:id/subscriptions',
    { preHandler: requireAdmin },
    async (request) => {
      return { subscriptions: await listSubscriptionsForUser(request.params.id) }
    },
  )

  app.post<{ Params: { id: string } }>(
    '/api/admin/users/:id/subscriptions',
    { preHandler: requireAdmin },
    async (request, reply) => {
      const body = assignSubscriptionSchema.safeParse(request.body)
      if (!body.success) {
        return reply.code(400).send({ error: 'invalid request body' })
      }
      try {
        const result = await assignSubscription({
          userId: request.params.id,
          planId: body.data.planId,
          assignedBy: 'admin',
          note: body.data.note ?? null,
        })
        return reply.code(201).send(result)
      } catch (err) {
        return sendUserManagerError(reply, err)
      }
    },
  )

  // ── Upstream accounts ────────────────────────────────────
  app.get('/api/admin/accounts', { preHandler: requireAdmin }, async () => {
    return { accounts: await listAccounts() }
  })

  // Step 1: store the chosen name + PKCE verifier, return the authorize URL.
  // `mode` tells the dashboard how to finish:
  //   'paste'    — Claude: user pastes the code back into the modal.
  //   'callback' — OpenAI: localhost:1455 callback completes the flow.
  app.post('/api/admin/accounts/oauth/start', { preHandler: requireAdmin }, async (request, reply) => {
    reply.header('Cache-Control', 'no-store')
    const body = oauthStartSchema.safeParse(request.body)
    if (!body.success || !isSupportedProvider(body.data.provider)) {
      return reply.code(400).send({ error: 'unsupported provider or missing name' })
    }
    const oauth = getProvider(body.data.provider)!
    const { verifier, challenge } = oauth.generatePkce()
    const state = randomBytes(16).toString('hex')
    let authorizeUrl: string
    try {
      // Validate configuration before creating a session that cannot be used.
      authorizeUrl = oauth.buildAuthorizeUrl(state, challenge)
    } catch (error) {
      if (!(error instanceof OAuthConfigurationError)) throw error
      return reply.code(error.statusCode).send({
        error: error.message,
        code: error.code,
        provider: error.provider,
        missingVariables: error.missingVariables,
      })
    }
    try {
      await db.insert(oauthSessions)
        .values({
          state,
          provider: body.data.provider,
          codeVerifier: verifier,
          accountName: body.data.name,
        })
    } catch (error) {
      // Drizzle errors can contain SQL parameters, including the PKCE verifier.
      // Log only the safe database code; request.log supplies the request ID.
      const cause = error instanceof Error && error.cause ? error.cause : error
      const code = cause && typeof cause === 'object' && 'code' in cause ? cause.code : undefined
      request.log.error({
        provider: body.data.provider,
        errorCode: typeof code === 'string' && /^[A-Z0-9_]{2,40}$/.test(code) ? code : 'UNKNOWN',
      }, 'OAuth session storage failed')
      return reply.code(503).send({
        error: '无法保存授权会话，请检查 PostgreSQL 连接与数据库表结构后重试',
        code: 'oauth_session_unavailable',
        requestId: request.id,
      })
    }
    return {
      state,
      authorizeUrl,
      mode: oauth.mode,
    }
  })

  // Step 2 (paste & callback-mode): exchange the pasted code for tokens.
  // For callback-mode providers, users can paste the full redirect URL from the
  // browser address bar when localhost:1455 isn't reachable (e.g. remote server).
  app.post('/api/admin/accounts/oauth/finish', { preHandler: requireAdmin }, async (request, reply) => {
    const body = oauthFinishSchema.safeParse(request.body)
    if (!body.success) {
      return reply.code(400).send({ error: 'invalid request body' })
    }
    let { state, code } = body.data
    // Parse callback URL if pasted: http://localhost:1455/auth/callback?code=...&state=...
    if (body.data.callbackUrl) {
      try {
        const url = new URL(body.data.callbackUrl)
        code = url.searchParams.get('code') ?? undefined
        state = url.searchParams.get('state') ?? undefined
        if (!code || !state) {
          return reply.code(400).send({ error: 'URL 中缺少 code 或 state 参数' })
        }
      } catch {
        // If URL parsing fails, try regex extraction
        const codeMatch = body.data.callbackUrl.match(/[?&]code=([^&]+)/)
        const stateMatch = body.data.callbackUrl.match(/[?&]state=([^&]+)/)
        code = codeMatch?.[1]
        state = stateMatch?.[1]
        if (!code || !state) {
          return reply.code(400).send({ error: '无法从 URL 中提取 code/state 参数' })
        }
      }
    }
    if (!code || !state) {
      return reply.code(400).send({ error: 'missing code or state' })
    }
    const [session] = await db
      .delete(oauthSessions)
      .where(eq(oauthSessions.state, state))
      .returning()
    if (!session || session.createdAt + 30 * 60_000 < Date.now()) {
      return reply.code(400).send({ error: 'OAuth session expired — please restart authorization' })
    }
    const oauth = getProvider(session.provider)
    if (!oauth) {
      return reply.code(400).send({ error: 'unsupported provider' })
    }
    let tokens
    try {
      tokens = await oauth.exchangeCode(code, session.codeVerifier, state)
    } catch (err) {
      return reply.code(400).send({ error: `authorization failed: ${(err as Error).message}` })
    }
    let metadata: Record<string, unknown> | null = null
    if (oauth.fetchAccountMetadata) {
      try {
        metadata = await oauth.fetchAccountMetadata(tokens.accessToken)
      } catch (err) {
        return reply
          .code(400)
          .send({ error: `account setup failed: ${(err as Error).message}` })
      }
    }
    const created = await createAccount({
      provider: session.provider,
      name: session.accountName ?? `${session.provider} account`,
      tokens,
      metadata,
    })
    return reply.code(201).send({ id: created.id })
  })

  // Direct token import: skip OAuth and create an account from a manually-
  // supplied access token (and optionally a refresh token). Useful for remote
  // servers where the OAuth callback to localhost:1455 can't work.
  app.post(
    '/api/admin/accounts/import/token',
    { preHandler: requireAdmin },
    async (request, reply) => {
      const body = importTokenSchema.safeParse(request.body)
      if (!body.success) {
        return reply.code(400).send({ error: 'invalid request body' })
      }
      const { provider, name, accessToken, refreshToken, baseUrl, expiresAt, concurrencyLimit, notes } = body.data
      if (provider === 'sub2api' && !baseUrl) {
        return reply.code(400).send({ error: 'baseUrl is required for sub2api accounts' })
      }
      const created = await createAccount({
        provider,
        name,
        proxyUrl: baseUrl ?? null,
        tokens: {
          accessToken,
          refreshToken: refreshToken ?? '',
          expiresAt: expiresAt ?? 0,
        },
        concurrencyLimit: concurrencyLimit ?? null,
        notes: notes ?? null,
        metadata: null,
      })
      return reply.code(201).send({ id: created.id, name, provider })
    },
  )

  // Batch import accounts: create multiple accounts at once from JSON payload.
  // Supports both model-bridge native format and Codex session export format.
  app.post(
    '/api/admin/accounts/import/batch',
    { preHandler: requireAdmin },
    async (request, reply) => {
      const body = batchImportSchema.safeParse(request.body)
      if (!body.success) {
        return reply.code(400).send({ error: 'invalid request body', details: body.error.errors })
      }

      const results: Array<{
        name: string
        provider: string
        success: boolean
        id?: string
        error?: string
      }> = []

      for (const raw of body.data.accounts) {
        // Normalize: detect Codex format and convert to standard fields
        let provider: string
        let name: string
        let accessToken: string
        let refreshToken: string
        let expiresAt: number
        let weight: number | undefined
        let baseUrl: string | undefined
        let concurrencyLimit: number | null | undefined
        let groupIds: string[]
        let notes: string | null | undefined

        if ('type' in raw && raw.type === 'codex') {
          // Codex format: derive provider from token_source, name from email
          provider = 'openai'
          name = raw.name || raw.email
          accessToken = raw.access_token
          refreshToken = raw.refresh_token ?? ''
          weight = raw.weight
          baseUrl = undefined
          concurrencyLimit = raw.concurrencyLimit
          groupIds = raw.groupIds ?? []
          notes = raw.notes

          // Parse JWT exp from access_token
          expiresAt = 0
          try {
            const payload = JSON.parse(Buffer.from(accessToken.split('.')[1], 'base64url').toString())
            if (payload.exp) expiresAt = payload.exp * 1000
          } catch { /* ignore parse errors */ }
        } else {
          // Standard format — discriminated by absence of `type`
          const std = raw as {
            provider: string
            name: string
            accessToken: string
            refreshToken?: string
            baseUrl?: string
            expiresAt?: number
            weight?: number
            concurrencyLimit?: number | null
            groupIds?: string[]
            notes?: string | null
          }
          provider = std.provider
          name = std.name
          accessToken = std.accessToken
          refreshToken = std.refreshToken ?? ''
          baseUrl = std.baseUrl
          expiresAt = std.expiresAt ?? 0
          weight = std.weight
          concurrencyLimit = std.concurrencyLimit
          groupIds = std.groupIds ?? []
          notes = std.notes
        }

        try {
          if (provider === 'sub2api' && !baseUrl) {
            throw new Error('baseUrl is required for sub2api accounts')
          }
          const created = await createAccount({
            provider,
            name,
            proxyUrl: baseUrl ?? null,
            tokens: { accessToken, refreshToken, expiresAt },
            metadata: null,
            groupIds,
            concurrencyLimit: concurrencyLimit ?? null,
            notes: notes ?? null,
          })

          if (weight !== undefined) {
            await setAccountWeight(created.id, weight)
          }

          results.push({ name, provider, success: true, id: created.id })
        } catch (err) {
          results.push({
            name,
            provider,
            success: false,
            error: err instanceof Error ? err.message : String(err),
          })
        }
      }

      const successCount = results.filter((r) => r.success).length
      const failureCount = results.filter((r) => !r.success).length

      return reply.code(200).send({
        total: results.length,
        successCount,
        failureCount,
        results,
      })
    },
  )

  app.post(
    '/api/admin/accounts/bulk-update',
    { preHandler: requireAdmin },
    async (request, reply) => {
      const body = accountBulkUpdateSchema.safeParse(request.body)
      if (!body.success) {
        return reply.code(400).send({ error: 'invalid request body', details: body.error.errors })
      }
      return updateAccounts(body.data.ids, body.data.patch)
    },
  )

  app.post(
    '/api/admin/accounts/bulk-delete',
    { preHandler: requireAdmin },
    async (request, reply) => {
      const body = accountIdsSchema.safeParse(request.body)
      if (!body.success) {
        return reply.code(400).send({ error: 'invalid request body', details: body.error.errors })
      }
      return deleteAccounts(body.data.ids)
    },
  )

  app.post(
    '/api/admin/accounts/batch-test',
    { preHandler: requireAdmin },
    async (request, reply) => {
      const body = accountIdsSchema.safeParse(request.body)
      if (!body.success) {
        return reply.code(400).send({ error: 'invalid request body', details: body.error.errors })
      }
      return batchTestAccounts(body.data.ids)
    },
  )

  app.post(
    '/api/admin/accounts/batch-quota-refresh',
    { preHandler: requireAdmin },
    async (request, reply) => {
      const body = accountIdsSchema.safeParse(request.body)
      if (!body.success) {
        return reply.code(400).send({ error: 'invalid request body', details: body.error.errors })
      }
      return batchRefreshQuotaAccounts(body.data.ids)
    },
  )

  app.patch<{ Params: { id: string } }>(
    '/api/admin/accounts/:id',
    { preHandler: requireAdmin },
    async (request, reply) => {
      const body = accountUpdateSchema.safeParse(request.body)
      if (!body.success) {
        return reply.code(400).send({ error: 'invalid request body' })
      }
      if (body.data.status) await setAccountStatus(request.params.id, body.data.status)
      if (body.data.weight !== undefined) await setAccountWeight(request.params.id, body.data.weight)
      if (body.data.concurrencyLimit !== undefined) {
        await setAccountConcurrencyLimit(request.params.id, body.data.concurrencyLimit)
      }
      if (body.data.groupIds !== undefined) await setAccountGroups(request.params.id, body.data.groupIds)
      if (body.data.notes !== undefined) await setAccountNotes(request.params.id, body.data.notes)
      if (body.data.autopausePercent !== undefined) {
        await setAccountAutopause(request.params.id, body.data.autopausePercent)
      }
      if (body.data.proxyUrl !== undefined) {
        await setAccountProxyUrl(request.params.id, body.data.proxyUrl ?? null)
      }
      if (body.data.upstreamRequestIdHeader !== undefined) {
        await updateAccountMetadata(request.params.id, { upstreamRequestIdHeader: body.data.upstreamRequestIdHeader })
      }
      return { ok: true }
    },
  )

  app.post<{ Params: { id: string } }>(
    '/api/admin/accounts/:id/test',
    { preHandler: requireAdmin },
    async (request, reply) => {
      try {
        return await testAccountConnectivity(request.params.id)
      } catch (err) {
        if (err instanceof AccountTestError && err.statusCode === 404) {
          return reply.code(404).send({ success: false, error: err.message })
        }
        return {
          success: false,
          message: err instanceof Error ? err.message : 'account connectivity test failed',
          latencyMs: 0,
          checkedAt: Date.now(),
        }
      }
    },
  )

  app.post<{ Params: { id: string } }>(
    '/api/admin/accounts/:id/quota/refresh',
    { preHandler: requireAdmin },
    async (request, reply) => {
      try {
        return await refreshAccountQuota(request.params.id)
      } catch (err) {
        if (err instanceof AccountTestError && err.statusCode === 404) {
          return reply.code(404).send({ success: false, error: err.message })
        }
        return {
          success: false,
          message: err instanceof Error ? err.message : 'account quota refresh failed',
          latencyMs: 0,
          checkedAt: Date.now(),
        }
      }
    },
  )

  app.delete<{ Params: { id: string } }>(
    '/api/admin/accounts/:id',
    { preHandler: requireAdmin },
    async (request) => {
      await deleteAccount(request.params.id)
      return { ok: true }
    },
  )

  // ── OpenAI quota + reset credits (OAuth accounts only) ──────────
  app.get<{ Params: { id: string } }>(
    '/api/admin/accounts/:id/openai/quota',
    { preHandler: requireAdmin },
    async (request, reply) => {
      try {
        const result = await queryOpenAIAccountQuota(request.params.id)
        return { success: true, quota: result.quota, resetCredits: result.resetCredits }
      } catch (err) {
        if (err instanceof OpenAIQuotaError) {
          return reply.code(err.statusCode).send({ success: false, error: err.message })
        }
        request.log.warn(`openai quota query failed for ${request.params.id}`)
        return reply.code(500).send({ success: false, error: '查询配额失败' })
      }
    },
  )

  app.post<{ Params: { id: string } }>(
    '/api/admin/accounts/:id/openai/reset-quota',
    { preHandler: requireAdmin },
    async (request, reply) => {
      try {
        const result = await resetOpenAIAccountQuota(request.params.id)
        return {
          success: true,
          message: `已消耗一次 reset credit，重置了 ${result.windowsReset} 个限额窗口`,
          windowsReset: result.windowsReset,
          quota: result.quota,
          resetCredits: result.resetCredits,
        }
      } catch (err) {
        if (err instanceof OpenAIQuotaError) {
          return reply.code(err.statusCode).send({ success: false, error: err.message })
        }
        request.log.warn(`openai quota reset failed for ${request.params.id}`)
        return reply.code(500).send({ success: false, error: '重置限额失败' })
      }
    },
  )

  // ── Claude native limit resets (OAuth accounts only) ─────
  app.get<{ Params: { id: string } }>(
    '/api/admin/accounts/:id/claude/reset-credits',
    { preHandler: requireAdmin },
    async (request, reply) => {
      try {
        return { success: true, credits: await queryClaudeResetCredits(request.params.id) }
      } catch (err) {
        if (err instanceof ClaudeResetError) {
          return reply.code(err.statusCode).send({ success: false, error: err.message })
        }
        request.log.warn(`claude reset credit query failed for ${request.params.id}`)
        return reply.code(500).send({ success: false, error: '查询重置额度失败' })
      }
    },
  )

  app.post<{ Params: { id: string } }>(
    '/api/admin/accounts/:id/claude/reset-credits/redeem',
    { preHandler: requireAdmin },
    async (request, reply) => {
      const header = request.headers['idempotency-key']
      const idempotencyKey = typeof header === 'string' ? header : undefined
      try {
        const result = await redeemClaudeResetCredit(request.params.id, idempotencyKey)
        return { success: result.outcome === 'reset', message: claudeResetOutcomeMessage(result.outcome), ...result }
      } catch (err) {
        if (err instanceof ClaudeResetError) {
          return reply.code(err.statusCode).send({ success: false, error: err.message })
        }
        request.log.warn(`claude reset credit redeem failed for ${request.params.id}`)
        return reply.code(500).send({ success: false, error: '兑换重置额度失败' })
      }
    },
  )

  // ── Dashboard overview ───────────────────────────────────
  app.get('/api/admin/overview', { preHandler: requireAdmin }, async () => {
    return await dashboardOverview()
  })

  // Dashboard recent calls
  app.get<{ Querystring: { page?: string; pageSize?: string; provider?: string; model?: string; key?: string; status?: string; modelMismatch?: string } }>(
    '/api/admin/overview/recent-logs',
    { preHandler: requireAdmin },
    async (request, reply) => {
      const query = recentLogsQuerySchema.safeParse(request.query)
      if (!query.success) {
        return reply.code(400).send({ error: 'invalid recent logs query' })
      }
      return await dashboardRecentLogs(query.data.page, query.data.pageSize, {
        provider: query.data.provider,
        model: query.data.model,
        key: query.data.key,
        status: query.data.status,
        modelMismatch: query.data.modelMismatch,
      })
    },
  )

  // Usage statistics
  app.get<{ Querystring: { days?: string; startDate?: string; endDate?: string; orderBy?: string } }>(
    '/api/admin/stats/summary',
    { preHandler: requireAdmin },
    async (request, reply) => {
      const query = z.object({ days: z.coerce.number().int().min(1).max(365).default(30),
        startDate: z.string().optional(), endDate: z.string().optional(),
        orderBy: z.enum(['tokens', 'requests', 'cost']).optional() }).safeParse(request.query)
      if (!query.success) return reply.code(400).send({ error: '统计筛选参数无效' })
      try { return await statsSummary(query.data.days, query.data) }
      catch (error) { if (error instanceof RangeError) return reply.code(400).send({ error: error.message }); throw error }
    },
  )
}
