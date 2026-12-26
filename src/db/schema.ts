import { bigint, boolean, doublePrecision, index, integer, jsonb, pgTable, primaryKey, text, uniqueIndex } from 'drizzle-orm/pg-core'
import { sql } from 'drizzle-orm'

const epochMs = (name: string) =>
  bigint(name, { mode: 'number' })
    .notNull()
    .$defaultFn(() => Date.now())

/** One upstream subscription account (e.g. one Claude Max account). */
export const accounts = pgTable('accounts', {
  id: text('id').primaryKey(),
  provider: text('provider').notNull(), // claude | openai | gemini
  name: text('name').notNull(),
  oauthAccessToken: text('oauth_access_token'), // encrypted
  oauthRefreshToken: text('oauth_refresh_token'), // encrypted
  tokenExpiresAt: bigint('token_expires_at', { mode: 'number' }), // epoch ms
  status: text('status').notNull().default('active'), // active | rate_limited | error | disabled
  cooldownUntil: bigint('cooldown_until', { mode: 'number' }), // epoch ms; skip account until then
  proxyUrl: text('proxy_url'),
  weight: bigint('weight', { mode: 'number' }).notNull().default(1),
  concurrencyLimit: bigint('concurrency_limit', { mode: 'number' }), // max simultaneous in-flight requests; null = unlimited
  lastUsedAt: bigint('last_used_at', { mode: 'number' }),
  groupId: text('group_id'), // null = 默认池（未分组）；非空时仅绑定该组的 Key 可调度
  notes: text('notes'),
  metadata: jsonb('metadata'),
  createdAt: epochMs('created_at'),
})

/** A named pool of upstream accounts. Keys bound to a group only schedule within it. */
export const accountGroups = pgTable('account_groups', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  description: text('description'),
  allowedModels: jsonb('allowed_models').$type<string[]>(),
  // Billing markup applied to usage charged through this group. 1.0 = list
  // price; <1 discounts, >1 marks up. Keys bound to the group bill at this rate.
  rateMultiplier: doublePrecision('rate_multiplier').notNull().default(1),
  geminiSearchPricePer1k: doublePrecision('gemini_search_price_per_1k').notNull().default(0),
  imageBillingMode: text('image_billing_mode').notNull().default('both'),
  createdAt: epochMs('created_at'),
})

/**
 * Many-to-many membership: which accounts serve which groups. An account may
 * belong to several groups; `weight` overrides accounts.weight within this
 * group (null = inherit). The default pool is the set of accounts with no
 * membership row at all.
 */
export const accountGroupMembers = pgTable(
  'account_group_members',
  {
    accountId: text('account_id').notNull(),
    groupId: text('group_id').notNull(),
    weight: bigint('weight', { mode: 'number' }), // null = inherit accounts.weight
    createdAt: epochMs('created_at'),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.accountId, t.groupId] }),
  }),
)

/**
 * A purchasable subscription plan. Bound to one account group; grants rolling
 * daily/weekly/monthly USD spend windows (null = that window is unlimited).
 */
export const subscriptionPlans = pgTable('subscription_plans', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  description: text('description'),
  groupId: text('group_id').notNull(), // the account group this subscription grants
  price: doublePrecision('price').notNull().default(0), // wallet purchase price (USD)
  dailyLimitUsd: doublePrecision('daily_limit_usd'), // null = unlimited
  weeklyLimitUsd: doublePrecision('weekly_limit_usd'),
  monthlyLimitUsd: doublePrecision('monthly_limit_usd'),
  validityDays: bigint('validity_days', { mode: 'number' }).notNull().default(30),
  forSale: boolean('for_sale').notNull().default(false), // listed in the user-facing store
  sortOrder: bigint('sort_order', { mode: 'number' }).notNull().default(0),
  paymentProvider: text('payment_provider').notNull().default('wallet'),
  waffoProductId: text('waffo_product_id'),
  quotaMode: text('quota_mode').notNull().default('spend'),
  usageProfile: text('usage_profile').notNull().default('base'),
  fiveHourLimitPoints: doublePrecision('five_hour_limit_points'),
  weeklyLimitPoints: doublePrecision('weekly_limit_points'),
  monthlyLimitPoints: doublePrecision('monthly_limit_points'),
  createdAt: epochMs('created_at'),
})

/**
 * One user's active (or expired) subscription to a plan. Tracks rolling usage
 * windows charged at sale price. At most one active row per (user, group).
 */
export const userSubscriptions = pgTable('user_subscriptions', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull(),
  planId: text('plan_id').notNull(),
  groupId: text('group_id').notNull(), // denormalized from the plan for fast scheduling lookups
  status: text('status').notNull().default('active'), // active | expired
  startsAt: bigint('starts_at', { mode: 'number' }).notNull(),
  expiresAt: bigint('expires_at', { mode: 'number' }).notNull(),
  dailyWindowStart: bigint('daily_window_start', { mode: 'number' }).notNull(),
  weeklyWindowStart: bigint('weekly_window_start', { mode: 'number' }).notNull(),
  monthlyWindowStart: bigint('monthly_window_start', { mode: 'number' }).notNull(),
  dailyUsageUsd: doublePrecision('daily_usage_usd').notNull().default(0),
  weeklyUsageUsd: doublePrecision('weekly_usage_usd').notNull().default(0),
  monthlyUsageUsd: doublePrecision('monthly_usage_usd').notNull().default(0),
  fiveHourWindowStart: bigint('five_hour_window_start', { mode: 'number' }),
  fiveHourUsagePoints: doublePrecision('five_hour_usage_points').notNull().default(0),
  weeklyPointsStart: bigint('weekly_points_start', { mode: 'number' }),
  weeklyUsagePoints: doublePrecision('weekly_usage_points').notNull().default(0),
  monthlyPointsStart: bigint('monthly_points_start', { mode: 'number' }),
  monthlyUsagePoints: doublePrecision('monthly_usage_points').notNull().default(0),
  billingPeriodStart: bigint('billing_period_start', { mode: 'number' }),
  billingPeriodEnd: bigint('billing_period_end', { mode: 'number' }),
  assignedBy: text('assigned_by'), // admin username or 'purchase'
  note: text('note'),
  createdAt: epochMs('created_at'),
})

/** A server-created Waffo checkout, retained across renewals. Never credits the wallet. */
export const subscriptionCheckouts = pgTable('subscription_checkouts', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull(),
  planId: text('plan_id').notNull(),
  groupId: text('group_id').notNull(),
  productId: text('product_id').notNull(),
  storeId: text('store_id').notNull(),
  mode: text('mode').notNull(),
  price: doublePrecision('price').notNull(),
  status: text('status').notNull().default('creating'),
  sessionId: text('session_id'),
  checkoutUrl: text('checkout_url'),
  providerOrderId: text('provider_order_id').unique(),
  subscriptionId: text('subscription_id').unique(),
  expiresAt: bigint('expires_at', { mode: 'number' }).notNull(),
  eventAt: bigint('event_at', { mode: 'number' }).notNull().default(0),
  createdAt: epochMs('created_at'),
})

/** Replay protection is committed in the same transaction as subscription changes. */
export const subscriptionEvents = pgTable('subscription_events', {
  id: text('id').primaryKey(),
  checkoutId: text('checkout_id'),
  eventType: text('event_type').notNull(),
  payload: jsonb('payload').notNull(),
  createdAt: epochMs('created_at'),
})

/**
 * A prepaid redeem code. Admins generate codes in batches; a user redeems one
 * to credit their wallet. The plaintext `code` is kept for admin export/reveal;
 * `codeHash` is what redemption looks up by, mirroring api_keys.
 */
export const redeemCodes = pgTable('redeem_codes', {
  id: text('id').primaryKey(),
  code: text('code').notNull().unique(), // plaintext shown to admins / exported to customers
  codeHash: text('code_hash').notNull().unique(), // sha-256 of the code; redemption queries by this
  type: text('type').notNull().default('balance'), // balance (subscription added in a later phase)
  valueMicros: bigint('value_micros', { mode: 'number' }).notNull(), // face value in micro-USD
  status: text('status').notNull().default('unused'), // unused | used | disabled
  batchId: text('batch_id'), // groups codes minted together
  note: text('note'),
  redeemedBy: text('redeemed_by'), // user id that redeemed it
  redeemedAt: bigint('redeemed_at', { mode: 'number' }),
  walletTxnId: text('wallet_txn_id'), // the credit ledger entry, for traceability
  expiresAt: bigint('expires_at', { mode: 'number' }), // null = never expires
  createdBy: text('created_by'),
  createdAt: epochMs('created_at'),
})

/** A customer user who owns API keys and a prepaid USD wallet. */
export const users = pgTable('users', {
  id: text('id').primaryKey(),
  email: text('email').notNull().unique(),
  name: text('name').notNull(),
  passwordHash: text('password_hash'),
  googleSub: text('google_sub'), // Google's stable identity; never use email as the identity key.
  status: text('status').notNull().default('active'), // active | disabled
  concurrencyLimit: bigint('concurrency_limit', { mode: 'number' }), // max simultaneous in-flight requests across all the user's keys; null = unlimited
  balanceMicros: bigint('balance_micros', { mode: 'number' }).notNull().default(0),
  acceptedAt: bigint('accepted_at', { mode: 'number' }),
  lastLoginAt: bigint('last_login_at', { mode: 'number' }),
  createdAt: epochMs('created_at'),
}, (table) => ({ googleSubUnique: uniqueIndex('users_google_sub_unique').on(table.googleSub) }))

/** One-time invitation token for customer signup. */
export const userInvites = pgTable('user_invites', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull(),
  tokenHash: text('token_hash').notNull().unique(),
  expiresAt: bigint('expires_at', { mode: 'number' }).notNull(),
  acceptedAt: bigint('accepted_at', { mode: 'number' }),
  createdBy: text('created_by'),
  createdAt: epochMs('created_at'),
})

/** Registration details held only until the recipient confirms their email. */
export const pendingUserRegistrations = pgTable('pending_user_registrations', {
  email: text('email').primaryKey(),
  id: text('id').notNull(),
  name: text('name').notNull(),
  passwordHash: text('password_hash').notNull(),
  codeHash: text('code_hash').notNull(),
  expiresAt: bigint('expires_at', { mode: 'number' }).notNull(),
  sentAt: bigint('sent_at', { mode: 'number' }).notNull(),
  attempts: bigint('attempts', { mode: 'number' }).notNull().default(0),
  createdAt: epochMs('created_at'),
}, (table) => ({ expiresAtIndex: index('idx_pending_user_registrations_expires_at').on(table.expiresAt) }))

/** Immutable wallet ledger. Amounts are signed micro-USD values. */
export const walletTransactions = pgTable('wallet_transactions', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull(),
  type: text('type').notNull(), // credit | debit | usage | adjustment
  amountMicros: bigint('amount_micros', { mode: 'number' }).notNull(),
  balanceAfterMicros: bigint('balance_after_micros', { mode: 'number' }).notNull(),
  usageLogId: text('usage_log_id'),
  note: text('note'),
  createdBy: text('created_by'),
  createdAt: epochMs('created_at'),
})

/** Recharge orders. Provider webhooks or admin confirmation settle these into wallet credits. */
export const paymentOrders = pgTable('payment_orders', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull(),
  provider: text('provider').notNull().default('manual'),
  status: text('status').notNull().default('pending'), // pending | paid | canceled | expired
  amountMicros: bigint('amount_micros', { mode: 'number' }).notNull(),
  providerOrderId: text('provider_order_id'),
  paymentUrl: text('payment_url'),
  paymentHtml: text('payment_html'),
  providerAmount: text('provider_amount'),
  providerCurrency: text('provider_currency'),
  tradeStatus: text('trade_status'),
  refundedAmountMicros: bigint('refunded_amount_micros', { mode: 'number' }).notNull().default(0),
  walletTransactionId: text('wallet_transaction_id'),
  note: text('note'),
  expiresAt: bigint('expires_at', { mode: 'number' }).notNull(),
  paidAt: bigint('paid_at', { mode: 'number' }),
  canceledAt: bigint('canceled_at', { mode: 'number' }),
  createdAt: epochMs('created_at'),
  updatedAt: epochMs('updated_at'),
})

/** Verified payment notifications, persisted for replay-safe processing. */
export const paymentNotificationEvents = pgTable('payment_notification_events', {
  id: text('id').primaryKey(),
  provider: text('provider').notNull(),
  notifyId: text('notify_id').notNull().unique(),
  outTradeNo: text('out_trade_no').notNull(),
  providerOrderId: text('provider_order_id'),
  tradeStatus: text('trade_status'),
  rawData: jsonb('raw_data').$type<Record<string, unknown>>().notNull(),
  createdAt: epochMs('created_at'),
})

/** One idempotent refund request against a paid recharge order. */
export const paymentRefunds = pgTable('payment_refunds', {
  id: text('id').primaryKey(),
  paymentOrderId: text('payment_order_id').notNull(),
  status: text('status').notNull().default('pending'), // pending | succeeded | unknown | failed
  amountMicros: bigint('amount_micros', { mode: 'number' }).notNull(),
  providerAmount: text('provider_amount').notNull(),
  providerCurrency: text('provider_currency').notNull().default('CNY'),
  reason: text('reason'),
  walletTransactionId: text('wallet_transaction_id'),
  walletHoldTransactionId: text('wallet_hold_transaction_id'),
  providerResponse: jsonb('provider_response').$type<Record<string, unknown>>(),
  createdAt: epochMs('created_at'),
  updatedAt: epochMs('updated_at'),
})

/** A platform API key issued to a user (yourself, a customer, or a friend). */
export const apiKeys = pgTable('api_keys', {
  id: text('id').primaryKey(),
  userId: text('user_id'),
  name: text('name').notNull(),
  ownerLabel: text('owner_label'), // friendly name of who holds the key
  keyHash: text('key_hash').notNull().unique(), // sha-256 of the secret
  keySecretEncrypted: text('key_secret_encrypted'), // encrypted plaintext secret for admin reveal/copy
  keyPrefix: text('key_prefix').notNull(), // first chars, shown in the UI
  enabled: boolean('enabled').notNull().default(true),
  allowedProviders: jsonb('allowed_providers').$type<string[]>(),
  allowedModels: jsonb('allowed_models').$type<string[]>(),
  modelMappings: jsonb('model_mappings').$type<Record<string, string>>(),
  accountGroupId: text('account_group_id'), // null = 未绑定 → 默认池；非空时仅调度该组账号
  rateLimit: bigint('rate_limit', { mode: 'number' }), // requests per minute; null = unlimited
  concurrencyLimit: bigint('concurrency_limit', { mode: 'number' }), // max simultaneous in-flight requests; null = unlimited
  quotaLimit: doublePrecision('quota_limit'), // cost cap in USD; null = unlimited
  quotaUsed: doublePrecision('quota_used').notNull().default(0),
  expiresAt: bigint('expires_at', { mode: 'number' }),
  lastUsedAt: bigint('last_used_at', { mode: 'number' }),
  createdAt: epochMs('created_at'),
})

/** One relayed request — the basis for usage and cost statistics. */
export const usageLogs = pgTable('usage_logs', {
  usageSource: text('usage_source').notNull().default('unknown'),
  id: text('id').primaryKey(),
  apiKeyId: text('api_key_id'),
  userId: text('user_id'),
  accountId: text('account_id'),
  provider: text('provider').notNull(),
  model: text('model'),
  requestInput: text('request_input'),
  sessionKeyHash: text('session_key_hash'),
  sessionSource: text('session_source'),
  ts: epochMs('ts'),
  inputTokens: bigint('input_tokens', { mode: 'number' }).notNull().default(0),
  outputTokens: bigint('output_tokens', { mode: 'number' }).notNull().default(0),
  reasoningTokens: bigint('reasoning_tokens', { mode: 'number' }).notNull().default(0), // thinking/reasoning tokens, a subset of output_tokens
  cacheCreateTokens: bigint('cache_create_tokens', { mode: 'number' }).notNull().default(0),
  cacheReadTokens: bigint('cache_read_tokens', { mode: 'number' }).notNull().default(0),
  imageInputTokens: bigint('image_input_tokens', { mode: 'number' }).notNull().default(0),
  imageCacheReadTokens: bigint('image_cache_read_tokens', { mode: 'number' }).notNull().default(0),
  imageOutputTokens: bigint('image_output_tokens', { mode: 'number' }).notNull().default(0),
  imageCount: bigint('image_count', { mode: 'number' }).notNull().default(0),
  imageSize: text('image_size'),
  imageModel: text('image_model'),
  videoSeconds: doublePrecision('video_seconds').notNull().default(0),
  videoResolution: text('video_resolution'),
  cost: doublePrecision('cost').notNull().default(0), // amount charged to the user (base_cost × group multiplier)
  baseCost: doublePrecision('base_cost').notNull().default(0), // list-price cost before markup
  billTo: text('bill_to').notNull().default('balance'), // subscription | balance — which budget paid
  subscriptionId: text('subscription_id'),
  subscriptionPoints: doublePrecision('subscription_points'), // null = legacy monetary metering
  status: text('status').notNull().default('success'),
  errorCode: text('error_code'),
  errorMessage: text('error_message'),
  upstreamStatus: bigint('upstream_status', { mode: 'number' }),
  attemptCount: bigint('attempt_count', { mode: 'number' }).notNull().default(1),
  upstreamModel: text('upstream_model'),
  upstreamRequestId: text('upstream_request_id'),
  serviceTier: text('service_tier'),
  reasoningEffort: text('reasoning_effort'),
  billingPrice: jsonb('billing_price'),
  modelMismatch: boolean('model_mismatch').notNull().default(false),
  latencyMs: bigint('latency_ms', { mode: 'number' }),
  firstTokenMs: bigint('first_token_ms', { mode: 'number' }),
})

/** Per-model pricing used to turn token counts into cost. */
export const modelPricing = pgTable('model_pricing', {
  id: text('id').primaryKey(),
  provider: text('provider').notNull(),
  model: text('model').notNull(),
  inputPrice: doublePrecision('input_price').notNull().default(0), // USD per 1M tokens
  outputPrice: doublePrecision('output_price').notNull().default(0),
  cacheWritePrice: doublePrecision('cache_write_price').notNull().default(0),
  cacheReadPrice: doublePrecision('cache_read_price').notNull().default(0),
  imageInputPrice: doublePrecision('image_input_price').notNull().default(0),
  imageCacheReadPrice: doublePrecision('image_cache_read_price'),
  imageOutputPrice: doublePrecision('image_output_price').notNull().default(0),
  imageRequestPrice: doublePrecision('image_request_price'),
  videoSecond480Price: doublePrecision('video_second_480_price'),
  videoSecond768Price: doublePrecision('video_second_768_price'),
  videoSecond1080Price: doublePrecision('video_second_1080_price'),
})

/** Supplier tasks survive restarts; ownership and billing stay on our server. */
export const mediaTasks = pgTable('media_tasks', {
  id: text('id').primaryKey(), upstreamId: text('upstream_id'),
  apiKeyId: text('api_key_id').notNull(), userId: text('user_id').notNull(), accountId: text('account_id').notNull(),
  baseUrl: text('base_url').notNull(), model: text('model').notNull(), requestedModel: text('requested_model').notNull(),
  kind: text('kind').notNull(), status: text('status').notNull(), progress: doublePrecision('progress').notNull().default(0),
  results: jsonb('results').notNull().default([]), error: text('error'), requestInput: text('request_input'),
  requestParams: jsonb('request_params').notNull(), billing: jsonb('billing').notNull(),
  estimatedMicros: bigint('estimated_micros', { mode: 'number' }).notNull(),
  settled: boolean('settled').notNull().default(false), nextPollAt: bigint('next_poll_at', { mode: 'number' }).notNull(),
  pollingUntil: bigint('polling_until', { mode: 'number' }).notNull().default(0),
  createdAt: epochMs('created_at'), updatedAt: epochMs('updated_at'),
}, table => ({
  pending: index('media_tasks_pending').on(table.nextPollAt).where(sql`${table.settled} = FALSE`),
  owner: index('media_tasks_owner').on(table.userId, table.apiKeyId),
  account: index('media_tasks_account').on(table.accountId).where(sql`${table.settled} = FALSE`),
}))

/** Leased synchronous requests share admission budgets with durable media tasks. */
export const relayReservations = pgTable('relay_reservations', {
  id: text('id').primaryKey(), apiKeyId: text('api_key_id').notNull(), userId: text('user_id').notNull(), accountId: text('account_id'),
  estimatedMicros: bigint('estimated_micros', { mode: 'number' }).notNull(),
  balanceReservedMicros: bigint('balance_reserved_micros', { mode: 'number' }).notNull(),
  leaseExpiresAt: bigint('lease_expires_at', { mode: 'number' }).notNull(),
}, table => ({
  owner: index('relay_reservations_owner').on(table.userId, table.apiKeyId),
  account: index('relay_reservations_account').on(table.accountId),
  expiry: index('relay_reservations_expiry').on(table.leaseExpiresAt),
}))

/** Synchronous image request lifecycle; usage remains in the existing ledger. */
export const liveRequests = pgTable('live_requests', {
  id: text('id').primaryKey(), apiKeyId: text('api_key_id').notNull(), userId: text('user_id'),
  provider: text('provider').notNull(), model: text('model').notNull(), requestedModel: text('requested_model').notNull(),
  requestInput: text('request_input'), status: text('status').notNull().default('running'),
  usageLogId: text('usage_log_id'), errorCode: text('error_code'), errorMessage: text('error_message'),
  httpStatus: integer('http_status'), createdAt: epochMs('created_at'), finishedAt: bigint('finished_at', { mode: 'number' }),
  leaseExpiresAt: bigint('lease_expires_at', { mode: 'number' }).notNull(),
}, table => ({
  owner: index('live_requests_owner').on(table.userId, table.createdAt),
  usage: index('live_requests_usage').on(table.usageLogId),
}))

/** Transient state for an in-progress OAuth authorization. */
export const oauthSessions = pgTable('oauth_sessions', {
  state: text('state').primaryKey(),
  provider: text('provider').notNull(),
  codeVerifier: text('code_verifier').notNull(),
  // Account name supplied at /oauth/start; the callback / finish step reads it
  // back to label the new account (OpenAI uses a browser redirect, not paste).
  accountName: text('account_name'),
  createdAt: epochMs('created_at'),
})

/** Generic key/value store (admin credentials, etc.). */
export const settings = pgTable('settings', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
})
