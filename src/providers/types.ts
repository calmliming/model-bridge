export const PROVIDER_IDS = [
  'claude', 'openai', 'gemini', 'antigravity', 'deepseek', 'xiaomi', 'zhipu',
  'qwen', 'kimi', 'minimax', 'grok', 'sub2api', 'grsai',
] as const
export type ProviderId = typeof PROVIDER_IDS[number]

/** OAuth credentials for one upstream subscription account. */
export interface TokenSet {
  accessToken: string
  refreshToken: string
  expiresAt: number // epoch ms
  /**
   * Non-secret provider metadata derived during the token exchange/refresh
   * (e.g. OpenAI's ChatGPT account identity from the id_token). Merged into
   * `accounts.metadata` on create and refresh. Never carries secrets.
   */
  metadata?: Record<string, unknown>
}

export type UsageSource = 'upstream' | 'partial' | 'missing' | 'unknown'

/** Token counts extracted from one relayed request. */
export interface UsageData {
  /** Native Gemini Google Search. Only aggregate counts enter billing logs. */
  geminiSearch?: { count: number; pricePer1k: number }
  /** An image generated within a separately priced text response. */
  imageTool?: boolean
  imageBillingMode?: 'tokens' | 'per_image' | 'both'
  usageSource?: UsageSource
  /** Actual processing tier reported upstream; not the requested tier. */
  serviceTier?: string
  reasoningEffort?: string
  inputTokens: number
  outputTokens: number
  /**
   * Reasoning/thinking tokens, tracked separately for reporting only — never
   * added on top when computing cost. For OpenAI-style providers it is a subset
   * of outputTokens. Gemini's adapter adds thoughtsTokenCount to
   * candidatesTokenCount to normalize to the same inclusive output count.
   * 0 when the provider does not report it.
   */
  reasoningTokens: number
  cacheCreateTokens: number
  /** 1h subset of a verified 5m/1h cache write split. */
  cacheCreate1hTokens?: number
  /** OpenAI 12h subset of a verified 30m/12h split. The remainder is 30m. */
  cacheCreate12hTokens?: number
  cacheReadTokens: number
  /** Image input tokens billed by a GPT Image tool/model, when reported. */
  imageInputTokens?: number
  /** Cached image inputs, separate from text cache reads and uncached images. */
  imageCacheReadTokens?: number
  /** Image output tokens billed by a GPT Image tool/model, when reported. */
  imageOutputTokens?: number
  /** Number of final images produced by the request. */
  imageCount?: number
  /** Requested or upstream-reported image dimensions. */
  imageSize?: string
  /** GPT Image model that produced the output. */
  imageModel?: string
  /** SVG author usage is separate from the image used as its reference. */
  svgUsage?: { model: string; inputTokens: number; outputTokens: number; reasoningTokens: number }
  /** Successfully generated video duration, billed per second. */
  videoSeconds?: number
  videoResolution?: '480p' | '768p' | '1080p'
}

export function emptyUsage(): UsageData {
  return { inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheCreateTokens: 0, cacheReadTokens: 0 }
}

export interface EphemeralCacheCreation {
  ephemeral_5m_input_tokens?: number
  ephemeral_1h_input_tokens?: number
}

export function parseCacheWrite1hTokens(total: number, split?: EphemeralCacheCreation | null): number | undefined {
  const short = split?.ephemeral_5m_input_tokens
  const long = split?.ephemeral_1h_input_tokens
  if (total > 0 && typeof short === 'number' && typeof long === 'number' &&
      Number.isSafeInteger(short) && Number.isSafeInteger(long) &&
      short >= 0 && long >= 0 && short === total - long) return long
}

/**
 * Builds UsageData for providers whose total input token count already includes
 * cache hits (and, for some models, cache writes). `cachedInputTokens` is the
 * cache-read portion and `cacheWriteTokens` the cache-creation portion; both are
 * carved out of the total input into their own mutually-exclusive buckets so a
 * token is never billed as plain input and as a cache read/write at once.
 * Providers that don't report cache writes omit the last argument (it stays 0),
 * which keeps their result identical to the read-only behaviour.
 */
export function usageWithCachedInput(
  inputTokens: number | undefined,
  outputTokens: number | undefined,
  cachedInputTokens: number | undefined,
  reasoningTokens?: number | undefined,
  cacheWriteTokens?: number | undefined,
): UsageData {
  const input = Math.max(0, inputTokens ?? 0)
  const cached = Math.max(0, cachedInputTokens ?? 0)
  const cacheRead = input > 0 ? Math.min(cached, input) : cached
  const afterRead = Math.max(0, input - cacheRead)
  const cacheCreate = Math.min(Math.max(0, cacheWriteTokens ?? 0), afterRead)
  const output = Math.max(0, outputTokens ?? 0)
  return {
    inputTokens: Math.max(0, afterRead - cacheCreate),
    outputTokens: output,
    reasoningTokens: Math.max(0, reasoningTokens ?? 0),
    cacheCreateTokens: cacheCreate,
    cacheReadTokens: cacheRead,
  }
}
