import { finalImageResult, imageOutputKey } from './imageOutput'
import { hasReportedUsage } from '../usageSource'
import { emptyUsage, parseCacheWrite1hTokens, usageWithCachedInput, type EphemeralCacheCreation, type UsageData } from '../types'

export interface CacheWriteUsage {
  cache_write_tokens?: number
  cache_creation_input_tokens?: number
  cache_write_input_tokens?: number
  cache_creation_tokens?: number
  cache_creation?: EphemeralCacheCreation | null
}

export interface CacheWriteDetails {
  cache_write_tokens?: number
  cache_creation_tokens?: number
  cache_creation_input_tokens?: number
  cache_creation?: EphemeralCacheCreation | null
  cache_write_tokens_details?: {
    ttl_30m_tokens?: number
    ttl_12h_tokens?: number
  } | null
}

interface OpenAIUsage extends CacheWriteUsage {
  prompt_cache_hit_tokens?: number
  input_tokens?: number
  output_tokens?: number
  input_tokens_details?: CacheWriteDetails & {
    cached_tokens?: number
    image_tokens?: number
  }
  output_tokens_details?: { reasoning_tokens?: number; image_tokens?: number }
  cached_tokens?: number
}

export function reportedCacheWrites(usage: CacheWriteUsage | undefined, details: CacheWriteDetails | undefined): number | undefined {
  return details?.cache_write_tokens ?? details?.cache_creation_tokens ?? details?.cache_creation_input_tokens ?? usage?.cache_write_tokens ??
    usage?.cache_creation_input_tokens ?? usage?.cache_write_input_tokens ?? usage?.cache_creation_tokens
}

export function applyCacheWriteDetails(usage: UsageData, reported: number | undefined, details: CacheWriteDetails | undefined): UsageData {
  const split = details?.cache_write_tokens_details
  const short = split?.ttl_30m_tokens
  const long = split?.ttl_12h_tokens
  // If input normalization capped the aggregate, the split is no longer usable.
  if (usage.cacheCreateTokens > 0 && usage.cacheCreateTokens === reported && typeof short === 'number' && typeof long === 'number' &&
      Number.isSafeInteger(short) && Number.isSafeInteger(long) && short >= 0 && long >= 0 &&
      short === usage.cacheCreateTokens - long) {
    usage.cacheCreate12hTokens = long
  }
  return usage
}

interface OpenAIResponsePayload {
  service_tier?: string
  usage?: OpenAIUsage
  tools?: unknown[]
  output?: unknown[]
}

export function parseOpenAIUsagePayload(u: OpenAIUsage | undefined): UsageData {
  const cacheWrites = reportedCacheWrites(u, u?.input_tokens_details)
  const usage = usageWithCachedInput(
    u?.input_tokens,
    u?.output_tokens,
    u?.input_tokens_details?.cached_tokens ?? u?.cached_tokens ?? u?.prompt_cache_hit_tokens,
    u?.output_tokens_details?.reasoning_tokens,
    cacheWrites,
  )
  const imageInput = Math.min(Math.max(0, u?.input_tokens_details?.image_tokens ?? 0), usage.inputTokens)
  const imageOutput = Math.min(Math.max(0, u?.output_tokens_details?.image_tokens ?? 0), usage.outputTokens)
  if (imageInput > 0) {
    usage.inputTokens -= imageInput
    usage.imageInputTokens = imageInput
  }
  if (imageOutput > 0) {
    usage.outputTokens -= imageOutput
    usage.imageOutputTokens = imageOutput
  }
  const cacheCreation = u?.input_tokens_details?.cache_creation ?? u?.cache_creation
  if (cacheCreation !== undefined && usage.cacheCreateTokens === cacheWrites) {
    const tokens1h = parseCacheWrite1hTokens(usage.cacheCreateTokens, cacheCreation)
    if (tokens1h !== undefined) usage.cacheCreate1hTokens = tokens1h
  }
  return applyCacheWriteDetails(usage, cacheWrites, u?.input_tokens_details)
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function observeImage(usage: UsageData, seen: Set<string>, raw: unknown): void {
  const item = recordOf(raw)
  const result = finalImageResult(item, true)
  if (!item || !result) return
  seen.add(imageOutputKey(result))
  usage.imageCount = seen.size
  if (!usage.imageSize && typeof item.size === 'string' && item.size) usage.imageSize = item.size
  if (!usage.imageModel && typeof item.model === 'string' && item.model) usage.imageModel = item.model
}

function applyImageMetadata(usage: UsageData, response: OpenAIResponsePayload | undefined, seen: Set<string>): UsageData {
  if (!response) return usage
  if (typeof response.service_tier === 'string') usage.serviceTier = response.service_tier
  const imageTool = Array.isArray(response.tools)
    ? response.tools.map(recordOf).find(tool => tool?.type === 'image_generation') : null
  if (imageTool) {
    if (typeof imageTool.model === 'string' && imageTool.model) usage.imageModel = imageTool.model
    if (typeof imageTool.size === 'string' && imageTool.size) usage.imageSize = imageTool.size
  }
  if (Array.isArray(response.output)) {
    for (const item of response.output) observeImage(usage, seen, item)
  }
  return usage
}

/** Extracts usage from a non-streaming Responses API JSON body. */
export function parseJsonUsage(body: unknown): UsageData {
  const root = body as (OpenAIResponsePayload & { response?: OpenAIResponsePayload }) | null
  const response = root?.response ?? root ?? undefined
  return applyImageMetadata(parseOpenAIUsagePayload(response?.usage), response, new Set())
}

interface OpenAIStreamEvent {
  item?: unknown
  type?: string
  response?: OpenAIResponsePayload
}

function definedEntries<T extends object>(obj: T | undefined): Partial<T> {
  if (!obj) return {}
  return Object.fromEntries(Object.entries(obj).filter(([, value]) => value !== undefined)) as Partial<T>
}

/**
 * Accumulates usage from a Responses API SSE stream. The `response.completed`
 * event carries the final `response.usage`.
 */
export function createStreamParser() {
  const usage = emptyUsage()
  const seen = new Set<string>()
  let reported: OpenAIUsage = {}
  return {
    feed(event: unknown): void {
      const e = event as OpenAIStreamEvent
      if (e?.type === 'response.output_item.done') observeImage(usage, seen, e.item)
      if (e?.response) {
        const final = e.type === 'response.completed' || e.type === 'response.done'
        applyImageMetadata(usage, final ? e.response : { service_tier: e.response.service_tier, tools: e.response.tools }, seen)
      }
      if (e?.response?.usage && hasReportedUsage(e.response.usage)) {
        const nextUsage = definedEntries(e.response.usage)
        reported = {
          ...reported,
          ...nextUsage,
          input_tokens_details: {
            ...reported.input_tokens_details,
            ...definedEntries(e.response.usage.input_tokens_details),
          },
          output_tokens_details: {
            ...reported.output_tokens_details,
            ...definedEntries(e.response.usage.output_tokens_details),
          },
        }
        delete usage.cacheCreate1hTokens
        delete usage.cacheCreate12hTokens
        Object.assign(usage, parseOpenAIUsagePayload(reported))
      }
    },
    result(): UsageData {
      return { ...usage }
    },
  }
}
