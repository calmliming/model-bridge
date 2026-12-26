import { createHash } from 'node:crypto'
import { usageWithCachedInput, type UsageData } from '../types'
import { createGeminiResponseTracker } from './responseSignal'

interface GeminiModalityDetail {
  modality?: string
  tokenCount?: number
  token_count?: number
  tokens?: number
}

interface GeminiUsageMetadata {
  serviceTier?: string
  trafficType?: string
  promptTokenCount?: number
  candidatesTokenCount?: number
  cachedContentTokenCount?: number
  thoughtsTokenCount?: number
  promptTokensDetails?: GeminiModalityDetail[]
  candidatesTokensDetails?: GeminiModalityDetail[]
  cacheTokensDetails?: GeminiModalityDetail[]
  totalTokenCount?: number
}

type RawRecord = Record<string, unknown>

function recordOf(value: unknown): RawRecord | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as RawRecord) : null
}

function nonNegativeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

/** Canonical camelCase counter wins (even when 0); falls back to snake_case / Interactions aliases. */
function firstCount(obj: RawRecord, ...keys: string[]): number | undefined {
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(obj, key) && obj[key] != null) {
      const n = nonNegativeNumber(obj[key])
      if (n !== undefined) return n
    }
  }
  return undefined
}

function firstDetails(obj: RawRecord, ...keys: string[]): GeminiModalityDetail[] | undefined {
  for (const key of keys) {
    const val = obj[key]
    if (Array.isArray(val)) return val as GeminiModalityDetail[]
  }
  return undefined
}

export function geminiServiceTier(value: unknown): 'priority' | 'default' | 'flex' | undefined {
  switch (typeof value === 'string' && value.trim().toLowerCase()) {
    case 'priority': case 'on_demand_priority': return 'priority'
    case 'standard': case 'default': case 'on_demand': case 'provisioned_throughput': return 'default'
    case 'flex': case 'on_demand_flex': return 'flex'
    default: return undefined
  }
}

/** Snapshots may omit unchanged fields; only explicit valid counts replace them. */
function mergeReportedUsage(reported: GeminiUsageMetadata, body: unknown): void {
  const response = recordOf(body)
  if (!response) return
  const interaction = recordOf(response.interaction)
  const update =
    recordOf(response.usageMetadata) ??
    recordOf(response.usage_metadata) ??
    recordOf(interaction?.usageMetadata) ??
    recordOf(interaction?.usage_metadata) ??
    recordOf(interaction?.usage) ??
    recordOf(response.usage)
  const tier =
    geminiServiceTier(update?.serviceTier ?? update?.service_tier) ??
    geminiServiceTier(response.serviceTier ?? response.service_tier) ??
    geminiServiceTier(update?.trafficType ?? update?.traffic_type)
  if (tier) reported.serviceTier = tier
  if (!update) return

  const promptDetails = firstDetails(
    update,
    'promptTokensDetails',
    'prompt_tokens_details',
    'inputTokensByModality',
    'input_tokens_by_modality',
  )
  if (promptDetails) reported.promptTokensDetails = promptDetails
  const candidateDetails = firstDetails(
    update,
    'candidatesTokensDetails',
    'candidates_tokens_details',
    'outputTokensByModality',
    'output_tokens_by_modality',
  )
  if (candidateDetails) reported.candidatesTokensDetails = candidateDetails
  const cacheDetails = firstDetails(update, 'cacheTokensDetails', 'cache_tokens_details')
  if (cacheDetails) reported.cacheTokensDetails = cacheDetails

  const prompt = firstCount(update, 'promptTokenCount', 'prompt_token_count', 'totalInputTokens', 'total_input_tokens')
  if (prompt !== undefined) reported.promptTokenCount = prompt
  const candidates = firstCount(update, 'candidatesTokenCount', 'candidates_token_count', 'totalOutputTokens', 'total_output_tokens')
  if (candidates !== undefined) reported.candidatesTokenCount = candidates
  const cached = firstCount(update, 'cachedContentTokenCount', 'cached_content_token_count', 'totalCachedTokens', 'total_cached_tokens')
  if (cached !== undefined) reported.cachedContentTokenCount = cached
  const thoughts = firstCount(update, 'thoughtsTokenCount', 'thoughts_token_count', 'totalThoughtTokens', 'total_thought_tokens')
  if (thoughts !== undefined) reported.thoughtsTokenCount = thoughts
  const total = firstCount(update, 'totalTokenCount', 'total_token_count', 'totalTokens', 'total_tokens')
  if (total !== undefined) reported.totalTokenCount = total
}

function modalityImageTokens(details: GeminiModalityDetail[] | undefined): number {
  return (details ?? []).reduce((sum, detail) => {
    const modality = typeof detail?.modality === 'string' ? detail.modality.trim().toUpperCase() : ''
    if (modality !== 'IMAGE') return sum
    const count = nonNegativeNumber(detail.tokenCount ?? detail.token_count ?? detail.tokens)
    return sum + (count ?? 0)
  }, 0)
}

function mapUsage(u: GeminiUsageMetadata | undefined): UsageData {
  const usage = usageWithCachedInput(
    u?.promptTokenCount,
    Math.max(0, u?.candidatesTokenCount ?? 0) + Math.max(0, u?.thoughtsTokenCount ?? 0),
    u?.cachedContentTokenCount,
    u?.thoughtsTokenCount,
  )
  if (u?.serviceTier) usage.serviceTier = u.serviceTier
  const imageInput = Math.min(usage.inputTokens, modalityImageTokens(u?.promptTokensDetails))
  const imageOutput = Math.min(usage.outputTokens, modalityImageTokens(u?.candidatesTokensDetails))
  const imageCache = Math.min(usage.cacheReadTokens, modalityImageTokens(u?.cacheTokensDetails))
  if (imageInput) { usage.inputTokens -= imageInput; usage.imageInputTokens = imageInput }
  if (imageOutput) { usage.outputTokens -= imageOutput; usage.imageOutputTokens = imageOutput }
  if (imageCache) { usage.cacheReadTokens -= imageCache; usage.imageCacheReadTokens = imageCache }
  return usage
}

type ImageBucket = { raster: Set<string>; svg: Set<string> }

function imageKindForMime(rawMime: unknown, itemType = ''): 'raster' | 'svg' | null {
  const mime = typeof rawMime === 'string' ? rawMime.trim().toLowerCase() : ''
  if (mime === 'image/svg+xml') return 'svg'
  if (mime.startsWith('image/')) return 'raster'
  if (itemType === 'image') return 'raster'
  return null
}

function addImageBucket(buckets: Map<string, ImageBucket>, scope: string, kind: 'raster' | 'svg', key: string): void {
  let bucket = buckets.get(scope)
  if (!bucket) {
    bucket = { raster: new Set(), svg: new Set() }
    buckets.set(scope, bucket)
  }
  bucket[kind].add(key)
}

function observeInteractionOutputs(buckets: Map<string, ImageBucket>, scope: string, items: unknown[]): void {
  for (const [idx, rawItem] of items.entries()) {
    const item = recordOf(rawItem)
    if (!item || item.thought === true) continue
    const itemType = typeof item.type === 'string' ? item.type.trim().toLowerCase() : ''
    if (itemType === 'thought') continue
    const kind = imageKindForMime(item.mime_type ?? item.mimeType, itemType)
    if (!kind) continue
    const source = [item.data, item.uri, item.url, item.file_uri, item.fileUri].find(
      (v): v is string => typeof v === 'string' && v.trim().length > 0,
    )
    if (!source) continue
    addImageBucket(buckets, scope, kind, `${idx}:${createHash('sha256').update(source).digest('hex')}`)
  }
}

/**
 * Counts billable images across Gemini `candidates` and Interactions `outputs`/`steps`.
 * Skips `thought: true` intermediate parts and deduplicates SVG + flattened raster
 * preview pairs within the same candidate via max(raster, svg).
 */
function observeImages(buckets: Map<string, ImageBucket>, raw: unknown): void {
  const root = recordOf(raw)
  if (!root) return
  const interaction = recordOf(root.interaction) ?? root
  if (Array.isArray(interaction.outputs) && interaction.outputs.length > 0) {
    observeInteractionOutputs(buckets, 'interaction:outputs', interaction.outputs)
    return
  }
  if (Array.isArray(interaction.steps) && interaction.steps.length > 0) {
    for (const [si, rawStep] of interaction.steps.entries()) {
      const step = recordOf(rawStep)
      if (!step) continue
      const stepType = typeof step.type === 'string' ? step.type.trim().toLowerCase() : ''
      if (stepType === 'thought') continue
      if (Array.isArray(step.outputs) && step.outputs.length > 0) {
        observeInteractionOutputs(buckets, `interaction:step:${si}`, step.outputs)
      } else if (Array.isArray(step.content) && step.content.length > 0) {
        observeInteractionOutputs(buckets, `interaction:step:${si}`, step.content)
      }
    }
    return
  }

  const candidates = Array.isArray(root.candidates) ? root.candidates : []
  for (const [ci, rawCandidate] of candidates.entries()) {
    const candidate = recordOf(rawCandidate)
    if (!candidate) continue
    const scope = `cand:${String(candidate.index ?? ci)}`
    const content = recordOf(candidate.content)
    const parts = Array.isArray(content?.parts) ? content.parts : []
    for (const [pi, rawPart] of parts.entries()) {
      const part = recordOf(rawPart)
      if (!part || part.thought === true) continue
      const media =
        recordOf(part.inlineData) ??
        recordOf(part.inline_data) ??
        recordOf(part.fileData) ??
        recordOf(part.file_data)
      if (!media) continue
      const kind = imageKindForMime(media.mimeType ?? media.mime_type)
      if (!kind) continue
      const source = [media.data, media.fileUri, media.file_uri].find(
        (v): v is string => typeof v === 'string' && v.trim().length > 0,
      )
      if (!source) continue
      addImageBucket(buckets, scope, kind, `${pi}:${createHash('sha256').update(source).digest('hex')}`)
    }
  }
}

function totalObservedImages(buckets: Map<string, ImageBucket>): number {
  let count = 0
  for (const bucket of buckets.values()) {
    count += Math.max(bucket.raster.size, bucket.svg.size)
  }
  return count
}

interface SearchBilling { model: string; pricePer1k: number }

/** One meter per attempt. Do not retain the query text or count stream repeats. */
function searchMeter(config?: SearchBilling) {
  if (!config || !Number.isFinite(config.pricePer1k) || config.pricePer1k <= 0) return
  const queries = new Set<string>()
  let reportedModel = ''
  let conflict = false
  return {
    observe(raw: unknown) {
      const root = recordOf(raw)
      if (!root) return
      for (const name of [root.modelVersion, root.model_version, root.model]) {
        if (typeof name !== 'string' || !name.trim()) continue
        const model = name.trim().toLowerCase().replace(/^models\//, '')
        if (reportedModel && model !== reportedModel) conflict = true
        reportedModel = model
      }
      if (conflict || !Array.isArray(root.candidates)) return
      for (const candidate of root.candidates) {
        const row = recordOf(candidate)
        const metadata = recordOf(row?.groundingMetadata ?? row?.grounding_metadata)
        const values = metadata?.webSearchQueries ?? metadata?.web_search_queries
        if (!Array.isArray(values)) continue
        for (const query of values) {
          if (typeof query === 'string' && query.trim()) queries.add(createHash('sha256').update(query.trim()).digest('base64'))
        }
      }
    },
    apply(usage: UsageData) {
      if (!queries.size || conflict || usage.imageCount) return
      const model = reportedModel || config.model
      const major = /(?:^|\/)gemini-(\d+)[.-]/i.exec(model)?.[1]
      if (major && Number(major) >= 3) usage.geminiSearch = { count: queries.size, pricePer1k: config.pricePer1k }
    },
  }
}

/** Extracts usage from an already-unwrapped Gemini response body. */
export function parseJsonUsage(body: unknown, search?: SearchBilling): UsageData {
  const reported: GeminiUsageMetadata = {}
  mergeReportedUsage(reported, body)
  const usage = mapUsage(reported)
  const buckets = new Map<string, ImageBucket>()
  observeImages(buckets, body)
  const imageCount = totalObservedImages(buckets)
  if (imageCount > 0) usage.imageCount = imageCount
  const meter = searchMeter(search)
  meter?.observe(body)
  meter?.apply(usage)
  return usage
}

/**
 * Accumulates usage from a Gemini streaming response. Each chunk may carry
 * `usageMetadata`; merge raw counters before splitting cache and thought usage.
 */
export function createStreamParser(search?: SearchBilling) {
  const meter = searchMeter(search)
  const reported: GeminiUsageMetadata = {}
  const tracker = createGeminiResponseTracker()
  const buckets = new Map<string, ImageBucket>()
  return {
    feed(event: unknown): void {
      tracker.feed(event)
      meter?.observe(event)
      observeImages(buckets, event)
      mergeReportedUsage(reported, event)
    },
    result(): UsageData {
      const usage = mapUsage(reported)
      const imageCount = totalObservedImages(buckets)
      if (imageCount > 0) usage.imageCount = imageCount
      meter?.apply(usage)
      return usage
    },
    failure: tracker.failure,
  }
}
