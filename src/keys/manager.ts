import { createHash, randomBytes } from 'node:crypto'
import { and, desc, eq, sql } from 'drizzle-orm'
import { db } from '../db/index'
import { apiKeys, accountGroups, users } from '../db/schema'
import { decrypt, encrypt } from '../crypto'
import { normalizeModelMappings, type ModelMappings } from './modelMapping'

const KEY_PREFIX = 'mb-'

function generateId(): string {
  return randomBytes(12).toString('hex')
}

/** API keys are high-entropy random strings, so a fast SHA-256 hash is enough. */
function hashKey(key: string): string {
  return createHash('sha256').update(key).digest('hex')
}

export interface CreateApiKeyInput {
  userId?: string | null
  name: string
  ownerLabel?: string | null
  allowedProviders?: string[] | null
  allowedModels?: string[] | null
  modelMappings?: ModelMappings | null
  accountGroupId?: string | null
  rateLimit?: number | null
  concurrencyLimit?: number | null
  quotaLimit?: number | null
  expiresAt?: number | null
}

export interface CreatedApiKey {
  id: string
  /** Plaintext secret — returned to the admin and stored encrypted for later admin copy/reveal. */
  key: string
}

export interface ApiKeyCreationLimits {
  maxActive: number
  maxPerHour: number
}

export class ApiKeyLimitError extends Error {}

type KeyDb = Pick<typeof db, 'select' | 'insert' | 'update' | 'execute'>

async function withUserKeyLock<T>(userId: string, operation: (tx: KeyDb) => Promise<T>): Promise<T> {
  return db.transaction(async tx => {
    // The same per-owner lock protects creation and inactive -> active changes,
    // including separate server processes. Counts are read after acquiring it.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`api-keys:${userId}`}, 0))`)
    return operation(tx)
  }, { isolationLevel: 'read committed' })
}

/**
 * Returns why a user may not create another key, or null when allowed.
 * Mutations must call this within withUserKeyLock; a zero limit is disabled.
 */
export async function apiKeyCreationLimitError(
  userId: string,
  limits: ApiKeyCreationLimits,
  now = Date.now(),
  connection: KeyDb = db,
): Promise<string | null> {
  if (limits.maxActive <= 0 && limits.maxPerHour <= 0) return null
  const [row] = await connection
    .select({
      active: sql<number>`count(*) filter (where ${apiKeys.enabled} and (${apiKeys.expiresAt} is null or ${apiKeys.expiresAt} > ${now}))`,
      recent: sql<number>`count(*) filter (where ${apiKeys.createdAt} >= ${now - 3_600_000})`,
    })
    .from(apiKeys)
    .where(eq(apiKeys.userId, userId))
  if (limits.maxActive > 0 && Number(row?.active ?? 0) >= limits.maxActive) {
    return `有效 API Key 已达上限（${limits.maxActive} 个），请先停用或删除不用的 Key`
  }
  if (limits.maxPerHour > 0 && Number(row?.recent ?? 0) >= limits.maxPerHour) {
    return `API Key 创建过于频繁（每小时最多 ${limits.maxPerHour} 个），请稍后再试`
  }
  return null
}

/** Creates a new API key and returns its plaintext secret once. */
export async function createApiKey(input: CreateApiKeyInput, limits?: ApiKeyCreationLimits): Promise<CreatedApiKey> {
  if (limits && input.userId) {
    return withUserKeyLock(input.userId, async tx => {
      const error = await apiKeyCreationLimitError(input.userId!, limits, Date.now(), tx)
      if (error) throw new ApiKeyLimitError(error)
      return insertApiKey(input, tx)
    })
  }
  return insertApiKey(input, db)
}

async function insertApiKey(input: CreateApiKeyInput, connection: KeyDb): Promise<CreatedApiKey> {
  const secret = KEY_PREFIX + randomBytes(24).toString('hex')
  const id = generateId()
  await connection.insert(apiKeys)
    .values({
      id,
      userId: input.userId ?? null,
      name: input.name,
      ownerLabel: input.ownerLabel ?? null,
      keyHash: hashKey(secret),
      keySecretEncrypted: encrypt(secret),
      keyPrefix: secret.slice(0, 11),
      allowedProviders: input.allowedProviders ?? null,
      allowedModels: input.allowedModels ?? null,
      modelMappings: normalizeModelMappings(input.modelMappings),
      accountGroupId: input.accountGroupId ?? null,
      rateLimit: input.rateLimit ?? null,
      concurrencyLimit: input.concurrencyLimit ?? null,
      quotaLimit: input.quotaLimit ?? null,
      expiresAt: input.expiresAt ?? null,
    })
  return { id, key: secret }
}

/** Lists every API key, newest first. The key hash and encrypted secret are never exposed. */
export async function listApiKeys() {
  const rows = await db
    .select({
      id: apiKeys.id,
      userId: apiKeys.userId,
      userEmail: users.email,
      userName: users.name,
      name: apiKeys.name,
      ownerLabel: apiKeys.ownerLabel,
      keyPrefix: apiKeys.keyPrefix,
      keySecretEncrypted: apiKeys.keySecretEncrypted,
      enabled: apiKeys.enabled,
      allowedProviders: apiKeys.allowedProviders,
      allowedModels: apiKeys.allowedModels,
      modelMappings: apiKeys.modelMappings,
      accountGroupId: apiKeys.accountGroupId,
      rateLimit: apiKeys.rateLimit,
      concurrencyLimit: apiKeys.concurrencyLimit,
      quotaLimit: apiKeys.quotaLimit,
      quotaUsed: apiKeys.quotaUsed,
      expiresAt: apiKeys.expiresAt,
      lastUsedAt: apiKeys.lastUsedAt,
      createdAt: apiKeys.createdAt,
    })
    .from(apiKeys)
    .leftJoin(users, eq(apiKeys.userId, users.id))
    .orderBy(desc(apiKeys.createdAt))
  return rows.map(({ keySecretEncrypted, ...key }) => ({
    ...key,
    canReveal: !!keySecretEncrypted,
  }))
}

/** Looks up a key record by its plaintext secret. */
export async function findApiKeyBySecret(secret: string) {
  const [row] = await db
    .select({
      id: apiKeys.id,
      userId: apiKeys.userId,
      name: apiKeys.name,
      ownerLabel: apiKeys.ownerLabel,
      keyHash: apiKeys.keyHash,
      keySecretEncrypted: apiKeys.keySecretEncrypted,
      keyPrefix: apiKeys.keyPrefix,
      enabled: apiKeys.enabled,
      allowedProviders: apiKeys.allowedProviders,
      allowedModels: apiKeys.allowedModels,
      modelMappings: apiKeys.modelMappings,
      accountGroupId: apiKeys.accountGroupId,
      rateLimit: apiKeys.rateLimit,
      concurrencyLimit: apiKeys.concurrencyLimit,
      quotaLimit: apiKeys.quotaLimit,
      quotaUsed: apiKeys.quotaUsed,
      expiresAt: apiKeys.expiresAt,
      lastUsedAt: apiKeys.lastUsedAt,
      createdAt: apiKeys.createdAt,
      userStatus: users.status,
      userBalanceMicros: users.balanceMicros,
      userConcurrencyLimit: users.concurrencyLimit,
      userEmail: users.email,
      groupMultiplier: accountGroups.rateMultiplier,
      geminiSearchPricePer1k: accountGroups.geminiSearchPricePer1k,
      imageBillingMode: accountGroups.imageBillingMode,
      groupAllowedModels: accountGroups.allowedModels,
    })
    .from(apiKeys)
    .leftJoin(users, eq(apiKeys.userId, users.id))
    .leftJoin(accountGroups, eq(apiKeys.accountGroupId, accountGroups.id))
    .where(eq(apiKeys.keyHash, hashKey(secret)))
  return row
}

/** Returns a full API key for admin copy/reveal when it was created after encrypted storage existed. */
export async function getApiKeySecret(id: string, userId?: string): Promise<string | null> {
  const where = userId
    ? and(eq(apiKeys.id, id), eq(apiKeys.userId, userId))
    : eq(apiKeys.id, id)
  const [row] = await db
    .select({ keySecretEncrypted: apiKeys.keySecretEncrypted })
    .from(apiKeys)
    .where(where)
  if (!row?.keySecretEncrypted) return null
  return decrypt(row.keySecretEncrypted)
}

export async function setApiKeyEnabled(id: string, enabled: boolean): Promise<void> {
  await db.update(apiKeys).set({ enabled }).where(eq(apiKeys.id, id))
}

export interface UpdateApiKeyPatch {
  userId?: string | null
  enabled?: boolean
  name?: string
  ownerLabel?: string | null
  allowedProviders?: string[] | null
  allowedModels?: string[] | null
  modelMappings?: ModelMappings | null
  accountGroupId?: string | null
  rateLimit?: number | null
  concurrencyLimit?: number | null
  quotaLimit?: number | null
  expiresAt?: number | null
}

/** Updates an API key's metadata and limits. Only provided fields change. */
export async function updateApiKey(
  id: string,
  patch: UpdateApiKeyPatch,
  userId?: string,
  limits?: ApiKeyCreationLimits,
): Promise<void> {
  // Undefined fields mean "leave unchanged"; explicit null clears a value.
  // Panel routes can include undefined properties even for a name-only PATCH.
  const changes = Object.fromEntries(
    Object.entries(patch).filter(([, value]) => value !== undefined),
  ) as UpdateApiKeyPatch
  if (Object.keys(changes).length === 0) return
  if ('modelMappings' in changes) {
    changes.modelMappings = normalizeModelMappings(changes.modelMappings)
  }
  const where = userId
    ? and(eq(apiKeys.id, id), eq(apiKeys.userId, userId))
    : eq(apiKeys.id, id)
  if (limits && userId) {
    await withUserKeyLock(userId, async tx => {
      const [current] = await tx.select({ enabled: apiKeys.enabled, expiresAt: apiKeys.expiresAt })
        .from(apiKeys).where(where).for('update')
      if (!current) return
      const now = Date.now()
      const wasActive = current.enabled && (current.expiresAt == null || current.expiresAt > now)
      const expiresAt = changes.expiresAt === undefined ? current.expiresAt : changes.expiresAt
      const becomesActive = (changes.enabled ?? current.enabled) && (expiresAt == null || expiresAt > now)
      if (!wasActive && becomesActive) {
        const error = await apiKeyCreationLimitError(userId, { ...limits, maxPerHour: 0 }, now, tx)
        if (error) throw new ApiKeyLimitError(error)
      }
      await tx.update(apiKeys).set(changes).where(where)
    })
    return
  }
  await db.update(apiKeys).set(changes).where(where)
}

/**
 * Deletes an API key, returning how many rows were removed.
 *
 * Callers need the count to tell "deleted" from "was never there": a batch
 * delete that treats every 200 as success over-reports when another admin has
 * already removed a key, hiding the real failures next to it.
 */
export async function deleteApiKey(id: string, userId?: string): Promise<number> {
  const where = userId
    ? and(eq(apiKeys.id, id), eq(apiKeys.userId, userId))
    : eq(apiKeys.id, id)
  const deleted = await db.delete(apiKeys).where(where).returning({ id: apiKeys.id })
  return deleted.length
}

export async function listApiKeysForUser(userId: string) {
  const rows = await db
    .select({
      id: apiKeys.id,
      userId: apiKeys.userId,
      name: apiKeys.name,
      ownerLabel: apiKeys.ownerLabel,
      keyPrefix: apiKeys.keyPrefix,
      keySecretEncrypted: apiKeys.keySecretEncrypted,
      enabled: apiKeys.enabled,
      allowedProviders: apiKeys.allowedProviders,
      allowedModels: apiKeys.allowedModels,
      modelMappings: apiKeys.modelMappings,
      accountGroupId: apiKeys.accountGroupId,
      rateLimit: apiKeys.rateLimit,
      concurrencyLimit: apiKeys.concurrencyLimit,
      quotaLimit: apiKeys.quotaLimit,
      quotaUsed: apiKeys.quotaUsed,
      expiresAt: apiKeys.expiresAt,
      lastUsedAt: apiKeys.lastUsedAt,
      createdAt: apiKeys.createdAt,
    })
    .from(apiKeys)
    .where(eq(apiKeys.userId, userId))
    .orderBy(desc(apiKeys.createdAt))
  return rows.map(({ keySecretEncrypted, ...key }) => ({
    ...key,
    canReveal: !!keySecretEncrypted,
  }))
}
