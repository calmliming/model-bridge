import { emptyUsage, parseCacheWrite1hTokens, type EphemeralCacheCreation, type UsageData } from '../types'

export interface ClaudeOutputTokensDetails {
  thinking_tokens?: number
}

export interface ClaudeUsage {
  input_tokens?: number
  output_tokens?: number
  cache_creation_input_tokens?: number
  cache_read_input_tokens?: number
  cache_creation?: EphemeralCacheCreation | null
  output_tokens_details?: ClaudeOutputTokensDetails | null
  speed?: 'fast' | 'standard'
}

function parseThinkingTokens(details: ClaudeOutputTokensDetails | null | undefined): number | undefined {
  if (!details || typeof details !== 'object') return undefined
  const raw = details.thinking_tokens
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return undefined
  return Math.trunc(raw)
}

function clampReasoningTokens(thinkingTokens: number | undefined, outputTokens: number): number {
  if (thinkingTokens === undefined) return 0
  return Math.min(Math.max(0, thinkingTokens), Math.max(0, outputTokens))
}

function cacheCreationBreakdownSum(split?: EphemeralCacheCreation | null): number {
  if (!split) return 0
  const short = typeof split.ephemeral_5m_input_tokens === 'number' && Number.isSafeInteger(split.ephemeral_5m_input_tokens) && split.ephemeral_5m_input_tokens > 0
    ? split.ephemeral_5m_input_tokens : 0
  const long = typeof split.ephemeral_1h_input_tokens === 'number' && Number.isSafeInteger(split.ephemeral_1h_input_tokens) && split.ephemeral_1h_input_tokens > 0
    ? split.ephemeral_1h_input_tokens : 0
  return short + long
}

export function parseClaudeUsage(u: ClaudeUsage | undefined): UsageData {
  const reportedTotal = typeof u?.cache_creation_input_tokens === 'number' && Number.isFinite(u.cache_creation_input_tokens) && u.cache_creation_input_tokens > 0
    ? u.cache_creation_input_tokens : 0
  const cacheCreateTokens = reportedTotal > 0 ? reportedTotal : cacheCreationBreakdownSum(u?.cache_creation)
  const cacheCreate1hTokens = parseCacheWrite1hTokens(cacheCreateTokens, u?.cache_creation)
  const outputTokens = u?.output_tokens ?? 0
  // thinking_tokens is a subset of output_tokens (billed once inside output_tokens),
  // preserved as reasoningTokens for diagnostics and OpenAI Chat/Responses reporting.
  const reasoningTokens = clampReasoningTokens(parseThinkingTokens(u?.output_tokens_details), outputTokens)
  return {
    inputTokens: u?.input_tokens ?? 0,
    outputTokens,
    reasoningTokens,
    cacheCreateTokens,
    ...(cacheCreate1hTokens !== undefined ? { cacheCreate1hTokens } : {}),
    cacheReadTokens: u?.cache_read_input_tokens ?? 0,
    ...(u?.speed === 'fast' ? { serviceTier: 'fast' } : {}),
  }
}

/** Extracts usage from a non-streaming /v1/messages JSON response. */
export function parseJsonUsage(body: unknown): UsageData {
  const usage = (body as { usage?: ClaudeUsage } | null | undefined)?.usage
  return parseClaudeUsage(usage)
}

interface ClaudeStreamEvent {
  type?: string
  message?: { usage?: ClaudeUsage }
  usage?: ClaudeUsage
}

const DELTA_COUNT_FIELDS = [
  ['input_tokens', 'inputTokens'],
  ['output_tokens', 'outputTokens'],
  ['cache_creation_input_tokens', 'cacheCreateTokens'],
  ['cache_read_input_tokens', 'cacheReadTokens'],
] as const

/**
 * Accumulates usage from a streamed SSE response. `message_start` carries the
 * initial counts and every `message_delta` carries cumulative counts (the last
 * one is final). Converted streams, e.g. Sub2API serving a GPT account over
 * Messages, report input 0 at start and the real input/cache only in the delta.
 */
export function createStreamParser() {
  let usage = emptyUsage()
  let reportedThinkingTokens: number | undefined
  return {
    /** Feed one parsed SSE `data:` JSON object. */
    feed(event: unknown): void {
      const e = event as ClaudeStreamEvent
      if (e?.type === 'message_start' && e.message?.usage) {
        usage = parseClaudeUsage(e.message.usage)
        reportedThinkingTokens = parseThinkingTokens(e.message.usage.output_tokens_details)
      } else if (e?.type === 'message_delta' && e.usage) {
        const previousCacheTotal = usage.cacheCreateTokens
        for (const [field, key] of DELTA_COUNT_FIELDS) {
          const value = e.usage[field]
          if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) continue
          // Cumulative counts never shrink: a 0 after a positive count is a
          // placeholder. Cache buckets are not subtracted from input either;
          // providers disagree on whether input_tokens already includes them.
          if (value === 0 && usage[key] > 0) continue
          usage[key] = value
        }
        const thinking = parseThinkingTokens(e.usage.output_tokens_details)
        if (thinking !== undefined) reportedThinkingTokens = thinking
        usage.reasoningTokens = clampReasoningTokens(reportedThinkingTokens, usage.outputTokens)
        if (usage.cacheCreateTokens === 0 && e.usage.cache_creation) {
          const derived = cacheCreationBreakdownSum(e.usage.cache_creation)
          if (derived > 0) usage.cacheCreateTokens = derived
        }
        if (e.usage.cache_creation !== undefined || usage.cacheCreateTokens !== previousCacheTotal) {
          const tokens = parseCacheWrite1hTokens(usage.cacheCreateTokens, e.usage.cache_creation)
          if (tokens === undefined) delete usage.cacheCreate1hTokens
          else usage.cacheCreate1hTokens = tokens
        }
        if (e.usage.speed === 'fast') usage.serviceTier = 'fast'
        else if (e.usage.speed === 'standard') delete usage.serviceTier
      }
    },
    result(): UsageData {
      return { ...usage }
    },
  }
}
