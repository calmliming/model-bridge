import { hasReportedUsage } from '../usageSource'
import { splitToolMedia } from '../toolMedia'
import { randomUUID } from 'node:crypto'
import { normalizeUpstreamError, type UpstreamErrorDetails } from '../../http/upstreamDiagnostics'
import { emptyUsage, parseCacheWrite1hTokens, usageWithCachedInput, type EphemeralCacheCreation, type UsageData } from '../types'
import { createFunctionCallTracker } from './toolCalls'
import { withResponsesFrameType } from './responseFields'
import { acceptsOpenAISamplingParams, parseGpt63Astra, usesCacheableCodexDeveloperPrefix } from './models'
import { ProviderRequestError } from '../requestError'
import type { PeekVerdict } from '../streamPeek'
import { upgradeLegacyFunctionCalling } from '../legacyFunctions'
import { applyCacheWriteDetails, reportedCacheWrites, type CacheWriteDetails, type CacheWriteUsage } from './usage'

interface ChatMessage {
  role?: string
  content?: unknown
  tool_call_id?: string
  tool_calls?: ChatToolCall[]
}

interface ChatTool {
  type?: string
  function?: {
    name?: string
    description?: string
    parameters?: unknown
  }
}

interface ChatToolCall {
  id?: string
  type?: string
  function?: {
    name?: string
    arguments?: string
  }
}

interface ResponsesUsage extends CacheWriteUsage {
  prompt_cache_hit_tokens?: number
  input_tokens?: number
  output_tokens?: number
  input_tokens_details?: CacheWriteDetails & {
    cached_tokens?: number
  }
  cached_tokens?: number
}

interface ResponsesStreamEvent {
  type?: string
  error?: Record<string, unknown>
  status?: unknown
  status_code?: unknown
  delta?: string
  item_id?: string
  output_index?: number
  item?: ResponsesOutputItem
  arguments?: string
  response?: {
    service_tier?: string
    id?: string
    model?: string
    created_at?: number
    usage?: ResponsesUsage
    output?: ResponsesOutputItem[]
    error?: Record<string, unknown>
    incomplete_details?: { reason?: unknown }
  }
}

export interface ResponsesSseTerminalFailure {
  terminalType: 'response.failed' | 'error'
  code: string
  message: string
  /** The original error object, retained for reset/status classification. */
  error: Record<string, unknown>
  /** True when semantic output was already emitted before the failure. */
  hasOutput: boolean
  httpStatus?: number
}

/** Compatible upstreams use either status_code or status, sometimes as a string. */
function explicitErrorStatus(...sources: Array<object | undefined>): number | undefined {
  for (const source of sources) {
    for (const key of ['status_code', 'status']) {
      const value = (source as Record<string, unknown> | undefined)?.[key]
      const status = typeof value === 'string' && /^\d{3}$/.test(value) ? Number(value) : value
      if (typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599) return status
    }
  }
  return undefined
}

interface ResponsesOutputItem {
  id?: string
  type?: string
  role?: string
  content?: unknown[]
  call_id?: string
  name?: string
  arguments?: string
}

interface ChatUsage extends CacheWriteUsage {
  cached_tokens?: number
  prompt_cache_hit_tokens?: number
  prompt_tokens: number
  completion_tokens: number
  total_tokens: number
  prompt_tokens_details?: CacheWriteDetails & {
    cached_tokens?: number
    cache_creation?: EphemeralCacheCreation | null
  }
  completion_tokens_details?: { reasoning_tokens?: number }
}

function contentToText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (!part || typeof part !== 'object') return ''
        const p = part as Record<string, unknown>
        if (typeof p.text === 'string') return p.text
        if (typeof p.content === 'string') return p.content
        return ''
      })
      .join('')
  }
  if (content && typeof content === 'object') {
    const obj = content as { text?: unknown; content?: unknown }
    if (typeof obj.text === 'string') return obj.text
    if (typeof obj.content === 'string') return obj.content
  }
  return ''
}

/** Converts OpenAI Chat content blocks into Responses input content parts. */
function contentToResponsesParts(
  content: unknown,
  contentType: 'input_text' | 'output_text',
  allowAudio: boolean,
): Array<Record<string, unknown>> {
  if (typeof content === 'string') return [{ type: contentType, text: content }]
  if (!Array.isArray(content)) return []

  const parts: Array<Record<string, unknown>> = []
  for (const rawPart of content) {
    if (!rawPart || typeof rawPart !== 'object') continue
    const part = rawPart as Record<string, unknown>
    const type = typeof part.type === 'string' ? part.type : ''

    if (type === 'text' || type === contentType) {
      if (typeof part.text === 'string') parts.push({ type: contentType, text: part.text })
      continue
    }

    if (contentType !== 'input_text') continue

    if (type === 'input_audio' && allowAudio) {
      const audio = part.input_audio as { data?: unknown; format?: unknown } | undefined
      const mime = audio?.format === 'mp3' ? 'audio/mpeg' : audio?.format === 'wav' ? 'audio/wav' : null
      if (!mime || typeof audio?.data !== 'string' || audio.data.length % 4 !== 0 ||
          !/^[A-Za-z0-9+/]+={0,2}$/.test(audio.data)) {
        throw new ProviderRequestError('invalid_audio', 'Chat input_audio requires base64 data and format mp3 or wav.')
      }
      parts.push({ type: 'input_audio', audio_url: `data:${mime};base64,${audio.data}` })
      continue
    }

    if (type === 'image_url') {
      const image = part.image_url
      const imageUrl =
        typeof image === 'string'
          ? image
          : image && typeof image === 'object' && typeof (image as Record<string, unknown>).url === 'string'
            ? (image as Record<string, unknown>).url
            : null
      if (!imageUrl) continue
      const detail = image && typeof image === 'object' ? (image as Record<string, unknown>).detail : undefined
      parts.push({ type: 'input_image', image_url: imageUrl, ...(typeof detail === 'string' ? { detail } : {}) })
      continue
    }

    if (type === 'input_image') {
      const imageUrl = typeof part.image_url === 'string' ? part.image_url : undefined
      const fileId = typeof part.file_id === 'string' ? part.file_id : undefined
      if (imageUrl || fileId) {
        parts.push({
          type: 'input_image',
          ...(imageUrl ? { image_url: imageUrl } : {}),
          ...(fileId ? { file_id: fileId } : {}),
          ...(typeof part.detail === 'string' ? { detail: part.detail } : {}),
        })
      }
      continue
    }

    if (type === 'file') {
      const fileId = typeof part.file_id === 'string' ? part.file_id : undefined
      const fileData = typeof part.file_data === 'string' ? part.file_data : undefined
      if (fileId || fileData) {
        parts.push({ type: 'input_image', ...(fileId ? { file_id: fileId } : { image_url: fileData }) })
      }
    }
  }
  return parts
}

function convertChatToolCall(toolCall: ChatToolCall): Record<string, unknown> | null {
  if (toolCall.type !== 'function' || !toolCall.function?.name) return null
  return {
    type: 'function_call',
    call_id: toolCall.id ?? randomUUID(),
    name: toolCall.function.name,
    arguments: toolCall.function.arguments ?? '',
  }
}

/** Chat nests a forced function as `{type, function: {name}}`; Responses expects `{type, name}`. */
function convertToolChoice(choice: unknown): unknown {
  if (!choice || typeof choice !== 'object' || Array.isArray(choice)) return choice
  const named = choice as { type?: unknown; name?: unknown; function?: { name?: unknown } }
  if (named.type !== 'function' || typeof named.name === 'string') return choice
  const name = named.function?.name
  return typeof name === 'string' && name ? { type: 'function', name } : choice
}

function convertTool(tool: ChatTool): Record<string, unknown> | null {
  if (tool.type !== 'function' || !tool.function?.name) return null
  const parameters =
    tool.function.parameters && typeof tool.function.parameters === 'object'
      ? tool.function.parameters
      : { type: 'object', properties: {} }
  return {
    type: 'function',
    name: tool.function.name,
    description: tool.function.description,
    parameters,
  }
}

/**
 * Converts a standard OpenAI Chat Completions request into the Responses shape
 * accepted by the ChatGPT/Codex backend used by this relay.
 */
export function chatCompletionsToResponses(request: Record<string, unknown>): Record<string, unknown> {
  const body = upgradeLegacyFunctionCalling(request)
  const messages = Array.isArray(body.messages) ? (body.messages as ChatMessage[]) : []
  const allowAudio = !!parseGpt63Astra(body.model)
  const keepSystemInInput = usesCacheableCodexDeveloperPrefix(body.model)
  const instructions: string[] = []
  const input: Array<Record<string, unknown>> = []

  const pendingImages: Array<Record<string, unknown>> = []
  const flushImages = () => { if (pendingImages.length) input.push({ type: 'message', role: 'user', content: pendingImages.splice(0) }) }
  for (const message of messages) {
    if (message.role !== 'tool') flushImages()
    const role = typeof message.role === 'string' ? message.role : 'user'
    const content = Array.isArray(message.content) ? message.content : [message.content]
    for (const part of content) {
      if (!part || typeof part !== 'object' || (part.type !== 'input_audio' && !Object.hasOwn(part, 'input_audio'))) continue
      if (!allowAudio || role !== 'user') {
        throw new ProviderRequestError('unsupported_audio', 'This model or message role does not support Chat input_audio.')
      }
      if (!Array.isArray(message.content) || part.type !== 'input_audio') {
        throw new ProviderRequestError('invalid_audio', 'Chat input_audio must be a typed content part.')
      }
    }
    const text = contentToText(message.content)

    if (role === 'system' || role === 'developer') {
      if (!text) continue
      // GPT-6.2/6.3 bill top-level instructions uncached, so keep even leading
      // system/developer prompts in input as cacheable developer messages.
      // Earlier models promote leading system/developer turns into top-level
      // instructions while keeping mid-conversation turns in place.
      if (input.length === 0 && !keepSystemInInput) {
        instructions.push(text)
      } else {
        input.push({
          type: 'message',
          role: 'developer',
          content: [{ type: 'input_text', text }],
        })
      }
      continue
    }

    if (role === 'tool') {
      if (!message.tool_call_id) continue
      const media = splitToolMedia(message.content)
      pendingImages.push(...media.images.map(image => ({ type: 'input_image', image_url: image.image_url.url,
        ...(image.image_url.detail ? { detail: image.image_url.detail } : {}) })))
      input.push({
        type: 'function_call_output',
        call_id: message.tool_call_id,
        output: media.text,
      })
      continue
    }

    const responseRole = role === 'assistant' ? 'assistant' : 'user'
    const contentType = responseRole === 'assistant' ? 'output_text' : 'input_text'
    const contentParts = contentToResponsesParts(message.content, contentType, allowAudio)
    if (contentParts.length) {
      // Strict Responses upstreams require the explicit item type on role messages.
      input.push({
        type: 'message',
        role: responseRole,
        content: contentParts,
      })
    }

    if (role === 'assistant' && Array.isArray(message.tool_calls)) {
      for (const toolCall of message.tool_calls) {
        const converted = convertChatToolCall(toolCall)
        if (converted) input.push(converted)
      }
    }
  }

  flushImages()

  const out: Record<string, unknown> = {
    model: typeof body.model === 'string' ? body.model : '',
    input,
    stream: true,
    store: false,
  }

  if (instructions.length) out.instructions = instructions.join('\n\n')
  if (acceptsOpenAISamplingParams(body.model, body.reasoning_effort)) {
    if (typeof body.temperature === 'number') out.temperature = body.temperature
    if (typeof body.top_p === 'number') out.top_p = body.top_p
  }
  if (typeof body.max_completion_tokens === 'number') {
    out.max_output_tokens = body.max_completion_tokens
  } else if (typeof body.max_tokens === 'number') {
    out.max_output_tokens = body.max_tokens
  }
  if (body.tool_choice != null) out.tool_choice = convertToolChoice(body.tool_choice)
  if (typeof body.reasoning_effort === 'string') out.reasoning = { effort: body.reasoning_effort }
  for (const field of ['service_tier', 'prompt_cache_key', 'prompt_cache_options', 'safety_identifier']) {
    if (body[field] !== undefined) out[field] = body[field]
  }
  if (typeof body.user === 'string' && body.user) out.user = body.user
  if (typeof body.user_id === 'string' && body.user_id) out.user = body.user_id
  if (body.response_format && typeof body.response_format === 'object' && !Array.isArray(body.response_format)) {
    const rf = body.response_format as Record<string, unknown>
    let format: Record<string, unknown> | null = null
    if (rf.type === 'text' || rf.type === 'json_object') {
      format = { type: rf.type }
    } else if (rf.type === 'json_schema' && rf.json_schema && typeof rf.json_schema === 'object' && !Array.isArray(rf.json_schema)) {
      const schema = rf.json_schema as Record<string, unknown>
      // Chat Completions defaults strict to false while Responses defaults to true;
      // make the default explicit so schemas without strict aren't rejected upstream.
      format = {
        ...schema,
        type: 'json_schema',
        strict: typeof schema.strict === 'boolean' ? schema.strict : false,
      }
    }
    if (format) {
      const existingText = out.text && typeof out.text === 'object' && !Array.isArray(out.text)
        ? out.text as Record<string, unknown>
        : {}
      out.text = { ...existingText, format }
    }
  }
  if (Array.isArray(body.tools)) {
    const tools = (body.tools as ChatTool[]).map(convertTool).filter((tool) => tool !== null)
    if (tools.length) out.tools = tools
  }

  return out
}

function usageDataFromResponses(usage: ResponsesUsage | undefined): UsageData {
  const d = usage?.input_tokens_details
  const cacheWrites = reportedCacheWrites(usage, d)
  const parsed = usageWithCachedInput(
    usage?.input_tokens,
    usage?.output_tokens,
    d?.cached_tokens ?? usage?.cached_tokens ?? usage?.prompt_cache_hit_tokens,
    undefined,
    cacheWrites,
  )
  const cacheCreation = d?.cache_creation ?? usage?.cache_creation
  if (cacheCreation !== undefined && parsed.cacheCreateTokens === cacheWrites) {
    const tokens1h = parseCacheWrite1hTokens(parsed.cacheCreateTokens, cacheCreation)
    if (tokens1h !== undefined) parsed.cacheCreate1hTokens = tokens1h
  }
  return applyCacheWriteDetails(parsed, cacheWrites, d)
}

function chatUsageFromResponses(usage: ResponsesUsage | undefined): ChatUsage | undefined {
  if (!usage) return undefined
  const prompt = usage.input_tokens ?? 0
  const completion = usage.output_tokens ?? 0
  const d = usage.input_tokens_details
  const cached = d?.cached_tokens ?? usage.cached_tokens ?? usage.prompt_cache_hit_tokens ?? 0
  const cacheWrites = reportedCacheWrites(usage, d)
  const details: ChatUsage['prompt_tokens_details'] = {}
  if (cached > 0) details.cached_tokens = cached
  if (typeof cacheWrites === 'number' && cacheWrites > 0) details.cache_write_tokens = cacheWrites
  if (d?.cache_write_tokens_details) details.cache_write_tokens_details = d.cache_write_tokens_details
  const cacheCreation = d?.cache_creation ?? usage.cache_creation
  if (cacheCreation) details.cache_creation = cacheCreation
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
    ...(Object.keys(details).length ? { prompt_tokens_details: details } : {}),
  }
}

export function parseChatCompletionUsage(body: unknown): UsageData {
  const usage = (body as { usage?: ChatUsage } | null)?.usage
  if (!usage) return emptyUsage()
  const d = usage.prompt_tokens_details
  const cacheWrites = reportedCacheWrites(usage, d)
  const parsed = usageWithCachedInput(
    usage.prompt_tokens,
    usage.completion_tokens,
    d?.cached_tokens ?? usage.cached_tokens ?? usage.prompt_cache_hit_tokens,
    usage.completion_tokens_details?.reasoning_tokens,
    cacheWrites,
  )
  const tier = (body as { service_tier?: unknown })?.service_tier
  if (typeof tier === 'string') parsed.serviceTier = tier
  if (parsed.cacheCreateTokens === cacheWrites) {
    const tokens = parseCacheWrite1hTokens(parsed.cacheCreateTokens, d?.cache_creation)
    if (tokens !== undefined) parsed.cacheCreate1hTokens = tokens
  }
  return applyCacheWriteDetails(parsed, cacheWrites, d)
}

export function createChatCompletionStreamParser() {
  const usage = emptyUsage()
  return {
    feed(event: unknown): void {
      const tier = (event as { service_tier?: unknown } | null)?.service_tier
      if (typeof tier === 'string') usage.serviceTier = tier
      const parsed = parseChatCompletionUsage(event)
      if (event && typeof event === 'object' && hasReportedUsage((event as { usage?: unknown }).usage)) {
        delete usage.cacheCreate1hTokens
        delete usage.cacheCreate12hTokens
        Object.assign(usage, parsed)
      }
    },
    result(): UsageData {
      return { ...usage }
    },
  }
}

/**
 * Builds a minimal but valid OpenAI Responses-API error event sequence
 * (`response.created` → `response.in_progress` → `response.failed`). The Codex
 * CLI requires every SSE stream to end with a terminal event; when the upstream
 * errored or dropped before sending one, the relay emits this so Codex surfaces
 * the real failure instead of reconnecting forever.
 */
export function buildResponsesErrorEvents(message: string, code: string, options: {
  createdAt?: number; sequenceNumber?: number; response?: Record<string, unknown>; started?: boolean
  errorFields?: Pick<UpstreamErrorDetails, 'type' | 'param'>
} = {}): unknown[] {
  const id = typeof options.response?.id === 'string' && options.response.id ? options.response.id : `resp_${randomUUID().replace(/-/g, '')}`
  const created = options.createdAt ?? Math.floor(Date.now() / 1000)
  const sequence = options.sequenceNumber ?? 0
  const error: UpstreamErrorDetails = { code, message }
  if (options.errorFields?.type !== undefined) error.type = options.errorFields.type
  if (options.errorFields?.param !== undefined) error.param = options.errorFields.param
  const base = {
    object: 'response',
    model: '',
    output: [] as unknown[],
    parallel_tool_calls: false,
    tool_choice: 'auto',
    tools: [] as unknown[],
    ...options.response,
    id,
    created_at: created,
  }
  const events = [
    { type: 'response.created', sequence_number: sequence, response: { ...base, status: 'in_progress' } },
    { type: 'response.in_progress', sequence_number: sequence + 1, response: { ...base, status: 'in_progress' } },
    {
      type: 'response.failed',
      sequence_number: sequence + 2,
      response: { ...base, status: 'failed', error },
    },
  ]
  return options.started ? events.slice(2).map(event => ({ ...event, sequence_number: sequence })) : events
}

export function parseResponsesSseEvents(text: string, preserveMalformed = false): unknown[] {
  const events: unknown[] = []
  for (const block of text.split(/\r?\n\r?\n/)) {
    const payload = block
      .split(/\r?\n/)
      .map((line) => line.trimStart())
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .join('\n')
    if (!payload || payload === '[DONE]') continue
    try {
      events.push(withResponsesFrameType(JSON.parse(payload), block))
    } catch {
      // Retry inspection must retain an unknown-data replay boundary.
      if (preserveMalformed) events.push(null)
    }
  }
  return events
}

/**
 * Finds a retry-relevant terminal failure in a Responses SSE transcript.
 * `response.incomplete` is intentionally excluded: it represents a usable
 * truncation in the Chat conversion path and should not trigger failover.
 * Once visible output has started, failover would splice two responses, so the
 * caller must treat that failure as non-retryable.
 */
export function inspectResponsesSseTerminalFailure(text: string): ResponsesSseTerminalFailure | null {
  let hasOutput = false
  for (const raw of parseResponsesSseEvents(text, true)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { hasOutput = true; continue }
    const event = raw as ResponsesStreamEvent & { error?: Record<string, unknown> }
    const type = event.type
    if (responsesEventStartsClientOutput(raw)) hasOutput = true
    if (type === 'response.failed') {
      const rawError = event.response?.error ?? event.error
      const error = rawError && typeof rawError === 'object'
        ? { ...rawError } as Record<string, unknown>
        : {}
      if (Array.isArray(event.response?.output) && event.response.output.length > 0) hasOutput = true
      const rawCode = error.code ?? error.type
      const code = typeof rawCode === 'string' && rawCode.trim() ? rawCode.trim() : 'response.failed'
      const rawMessage = error.message
      const message = typeof rawMessage === 'string' && rawMessage.trim()
        ? rawMessage
        : 'Upstream response failed.'
      return { terminalType: 'response.failed', code, message, error, hasOutput, httpStatus: explicitErrorStatus(error, event) }
    }
    if (type === 'error') {
      const error: Record<string, unknown> = event.error && typeof event.error === 'object' ? { ...event.error } : { ...event }
      const rawCode = error.code ?? error.type
      const code = typeof rawCode === 'string' && rawCode.trim() ? rawCode.trim() : 'error'
      const rawMessage = error.message
      const message = typeof rawMessage === 'string' && rawMessage.trim()
        ? rawMessage
        : 'Upstream response failed.'
      return { terminalType: 'error', code, message, error, hasOutput, httpStatus: explicitErrorStatus(error, event) }
    }
  }
  return null
}

const RESPONSES_PREAMBLE_EVENTS = new Set([
  'response.created',
  'response.in_progress',
  'response.queued',
  'response.metadata',
  'codex.rate_limits',
  'codex.response.metadata',
  'keepalive',
  'ping',
])

function responseRecord(raw: unknown): Record<string, unknown> | null {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : null
}

/** Only recognized empty structures are safe to replay; unknown shapes aren't. */
function responsesPartHasOutput(raw: unknown): boolean {
  const part = responseRecord(raw)
  if (!part) return true
  if (part.type === 'output_text' || part.type === 'summary_text') return part.text !== ''
  if (part.type === 'refusal') return part.refusal !== ''
  return true
}

function responsesItemHasOutput(raw: unknown): boolean {
  const item = responseRecord(raw)
  if (!item) return true
  switch (item.type) {
    case 'message':
      return !Array.isArray(item.content) || item.content.some(responsesPartHasOutput)
    case 'reasoning':
      return (item.encrypted_content != null && item.encrypted_content !== '') ||
        (item.summary != null && (!Array.isArray(item.summary) || item.summary.some(responsesPartHasOutput)))
    case 'function_call': return item.arguments !== ''
    case 'custom_tool_call': return item.input !== ''
    case 'compaction': return item.encrypted_content !== ''
    default: return true
  }
}

/** Shared by streaming and buffered retry checks. Whitespace is real output. */
export function responsesEventStartsClientOutput(raw: unknown): boolean {
  const event = responseRecord(raw)
  if (!event) return true
  const type = event.type
  if (typeof type !== 'string') return true
  if (RESPONSES_PREAMBLE_EVENTS.has(type) || type === 'error' || type === 'response.failed') return false
  switch (type) {
    case 'response.output_item.added': return responsesItemHasOutput(event.item)
    case 'response.content_part.added':
    case 'response.content_part.done':
    case 'response.reasoning_summary_part.added':
    case 'response.reasoning_summary_part.done': return responsesPartHasOutput(event.part)
    case 'response.output_text.delta':
    case 'response.reasoning_summary_text.delta':
    case 'response.reasoning_text.delta':
    case 'response.function_call_arguments.delta':
    case 'response.custom_tool_call_input.delta':
    case 'response.refusal.delta': return event.delta !== ''
    case 'response.output_text.done':
    case 'response.reasoning_summary_text.done':
    case 'response.reasoning_text.done': return event.text !== ''
    case 'response.refusal.done': return event.refusal !== ''
    // Tool completion, encrypted reasoning, and unknown events are replay
    // boundaries even if they carry no text or empty tool arguments.
    default: return true
  }
}

/**
 * OpenAI and Grok sometimes refuse silently: the stream ends with a
 * response.completed that carries no output, no usage and no error. Relayed
 * as-is, SDK clients accept it as an empty successful turn and never retry.
 */
function isEmptyResponsesCompletion(event: ResponsesStreamEvent): boolean {
  const response = event.response
  if (event.error || response?.error || response?.usage != null) return false
  return !Array.isArray(response?.output) || response.output.length === 0
}

/**
 * Classifies Responses events before any byte reaches the client (see
 * streamPeek). Known empty events wait; terminals retain their error payload
 * for the relay's provider-aware policy before it decides whether to retry.
 */
export function responsesStreamStartVerdict(raw: unknown): PeekVerdict {
  const event = (raw && typeof raw === 'object' ? raw : {}) as ResponsesStreamEvent
  const type = typeof event.type === 'string' ? event.type : ''
  if (type === 'response.completed' || type === 'response.done') {
    return isEmptyResponsesCompletion(event) ? { retry: 'empty_completed' } : 'pass'
  }
  if (type === 'error' || type === 'response.failed') return { retry: type, failureEvent: raw }
  return responsesEventStartsClientOutput(raw) ? 'pass' : 'continue'
}

function isReasoningOnlyCompletion(event: ResponsesStreamEvent): boolean {
  const output = event.response?.output
  if (event.error || event.response?.error || !Array.isArray(output)) return false
  return output.some(item => item?.type === 'reasoning') && output.every(item => item?.type === 'reasoning' ||
    (item?.type === 'message' && Array.isArray(item.content) && !item.content.some(responsesPartHasOutput)))
}

export const OPENAI_EMPTY_RESPONSE_ERROR: UpstreamErrorDetails = {
  type: 'upstream_error', code: 'empty_upstream_response', message: 'Upstream returned reasoning without a final answer.',
}

/** Wait for a usable product while the OpenAI response can still be replayed. */
export function openAIResponsesStreamStartVerdict(raw: unknown): PeekVerdict {
  const event = raw as ResponsesStreamEvent | null
  const type = event?.type
  if (event && (type === 'response.completed' || type === 'response.done') && isReasoningOnlyCompletion(event)) {
    return { retry: 'reasoning_only' }
  }
  if (typeof type === 'string' && type.startsWith('response.reasoning_')) {
    return responsesEventStartsClientOutput(raw) ? 'reasoning' : 'continue'
  }
  if (type === 'response.output_item.added' || type === 'response.output_item.done') {
    const item = event?.item
    if (item?.type === 'reasoning') return responsesItemHasOutput(item) ? 'reasoning' : 'continue'
    if (item?.type === 'message' && !responsesItemHasOutput(item)) return 'continue'
  }
  return responsesStreamStartVerdict(raw)
}

/** After streaming starts, end a reasoning-only turn with a terminal error and retain reported usage. */
export function createOpenAIResponsesCompletionCheck(): (event: unknown) => unknown {
  let hasProduct = false
  return raw => {
    const verdict = openAIResponsesStreamStartVerdict(raw)
    if (verdict === 'pass') hasProduct = true
    if (hasProduct || typeof verdict !== 'object' || verdict.retry !== 'reasoning_only') return raw
    const event = raw as ResponsesStreamEvent
    return { ...event, type: 'response.failed', response: {
      ...event.response, status: 'failed', error: OPENAI_EMPTY_RESPONSE_ERROR,
    } }
  }
}

/** Applies the stream-start verdict to a buffered transcript; null = keep it. */
export function responsesSseEmptyCompletionReason(text: string, verdictFor = responsesStreamStartVerdict): string | null {
  for (const event of parseResponsesSseEvents(text, true)) {
    const verdict = verdictFor(event)
    if (verdict === 'pass') return null
    if (typeof verdict === 'object') return verdict.failureEvent !== undefined ? null : verdict.retry
  }
  return null
}

function textFromOutputItems(output: ResponsesOutputItem[] | undefined): string {
  const chunks: string[] = []
  for (const item of output ?? []) {
    const content = item.content
    if (!Array.isArray(content)) continue
    for (const part of content) {
      if (!part || typeof part !== 'object') continue
      const p = part as { text?: unknown }
      if (typeof p.text === 'string') chunks.push(p.text)
    }
  }
  return chunks.join('')
}

/** Refusals arrive as `{type: 'refusal', refusal}` content parts, not output_text. */
function refusalFromOutputItems(output: ResponsesOutputItem[] | undefined): string {
  const chunks: string[] = []
  for (const item of output ?? []) {
    if (!Array.isArray(item.content)) continue
    for (const part of item.content) {
      const p = part as { type?: unknown; refusal?: unknown } | null
      if (p?.type === 'refusal' && typeof p.refusal === 'string') chunks.push(p.refusal)
    }
  }
  return chunks.join('')
}

function toolCallsFromOutputItems(output: ResponsesOutputItem[] | undefined): ChatToolCall[] {
  const calls: ChatToolCall[] = []
  for (const item of output ?? []) {
    if (item?.type !== 'function_call' || !item.name) continue
    calls.push({
      id: item.call_id ?? item.id ?? randomUUID(),
      type: 'function',
      function: {
        name: item.name,
        arguments: item.arguments ?? '',
      },
    })
  }
  return calls
}

/**
 * Maps a Responses `incomplete_details.reason` to an OpenAI finish_reason, or
 * null when the reason has no Chat Completions equivalent.
 */
function finishReasonFromIncomplete(reason: unknown): 'length' | 'content_filter' | null {
  if (reason === 'max_output_tokens' || reason === 'max_tokens') return 'length'
  if (reason === 'content_filter') return 'content_filter'
  return null
}

function chatErrorFromEvent(event: ResponsesStreamEvent, fallbackMessage: string) {
  // A flat error event uses its top-level type as the event discriminator.
  const raw = event.response?.error ?? event.error ?? { ...event, type: undefined }
  const error = normalizeUpstreamError(raw, event.type ?? 'response.failed', fallbackMessage)
  return { ...error, type: error.type ?? error.code }
}

function isContextWindowOverflowMessage(message: string): boolean {
  return /\b(?:maximum|max) context length\b/i.test(message) ||
    (/\bcontext (?:window|length)\b/i.test(message) && /\b(?:exceed(?:s|ed)?|too (?:large|long))\b/i.test(message))
}

/** These errors require different input; switching accounts cannot recover the request. */
export function isResponsesInputError(error: { code?: unknown; type?: unknown; message?: unknown } | null): boolean {
  if (!error) return false
  const code = typeof error.code === 'string' ? error.code.trim().toLowerCase() : ''
  const type = typeof error.type === 'string' ? error.type.trim().toLowerCase() : ''
  if (['invalid_encrypted_content', 'context_length_exceeded', 'context_too_large'].includes(code || type)) return true
  if (code && code !== 'invalid_request_error') return false
  if ((type !== 'invalid_request_error' && code !== 'invalid_request_error') || typeof error.message !== 'string') return false
  return isContextWindowOverflowMessage(error.message)
}

const DETERMINISTIC_CLIENT_ERROR_CODES = new Set([
  'invalid_request',
  'invalid_request_error',
  'bad_request_error',
  'invalid_argument',
  'invalid_value',
  'invalid_type',
  'invalid_prompt',
  'invalid_json_schema',
  'invalid_encrypted_content',
  'invalid_image',
  'invalid_image_format',
  'invalid_image_url',
  'invalid_base64_image',
  'invalid_file',
  'missing_required_parameter',
  'unknown_parameter',
  'unsupported_value',
  'unsupported_parameter',
  'context_length_exceeded',
  'context_too_large',
  'string_above_max_length',
  'integer_below_min_value',
  'array_above_max_length',
  'previous_response_not_found',
  'thinking_signature_invalid',
  'cyber_policy',
  'content_policy_violation',
])

const NON_CLIENT_PROVIDER_ERROR_CODES = new Set([
  'insufficient_quota',
  'billing_hard_limit_reached',
  'usage_limit_reached',
  'quota_exceeded',
  'rate_limit_exceeded',
  'rate_limit_error',
  'model_not_found',
  'model_not_available',
  'unsupported_model',
  'model_not_supported',
  'authentication_error',
  'permission_error',
  'permission_denied',
  'invalid_api_key',
  'token_expired',
  'token_revoked',
])

const GENERIC_SERVER_ERROR_CODES = new Set([
  'server_error',
  'internal_server_error',
  'internal_error',
  'upstream_error',
  'service_unavailable',
  'overloaded_error',
  'api_error',
])

const PROVIDER_OR_AUTH_MARKERS = [
  'insufficient_quota',
  'billing_hard_limit',
  'usage_limit',
  'quota_exceeded',
  'rate_limit',
  'model_not_found',
  'model not found',
  'model is not supported',
  'unknown model',
  'unknown provider for model',
  'unauthorized',
  'authentication',
  'invalid_api_key',
  'token_expired',
  'token expired',
  'token_revoked',
  'access denied',
  'forbidden',
  'permission_error',
  'permission_denied',
] as const

/**
 * Reports whether an SSE error / response.failed payload is a deterministic
 * HTTP 400 client request error (never an account, quota, auth or transient fault).
 */
export function isOpenAIStreamDeterministicClientError(
  error: Record<string, unknown> | null | undefined,
  fallbackMessage = '',
): boolean {
  if (!error) return false
  const explicitStatus = explicitErrorStatus(error)
  if (explicitStatus !== undefined && explicitStatus !== 400) return false
  const code = typeof error.code === 'string' ? error.code.trim().toLowerCase() : ''
  const type = typeof error.type === 'string' ? error.type.trim().toLowerCase() : ''
  const message = typeof error.message === 'string' && error.message.trim() ? error.message.trim() : fallbackMessage
  if (NON_CLIENT_PROVIDER_ERROR_CODES.has(code) || NON_CLIENT_PROVIDER_ERROR_CODES.has(type)) return false
  const combined = `${message} ${code} ${type}`.toLowerCase()
  if (PROVIDER_OR_AUTH_MARKERS.some(marker => combined.includes(marker))) return false
  if (isResponsesInputError({ code, type, message }) || isContextWindowOverflowMessage(message)) return true
  if (code === 'cyber_policy' || type === 'cyber_policy' || combined.includes('cyber_policy')) return true
  if (combined.includes('temporary') || combined.includes('try again') || combined.includes('please retry') ||
      combined.includes('overloaded') || combined.includes('capacity')) {
    return false
  }
  if (GENERIC_SERVER_ERROR_CODES.has(code) || GENERIC_SERVER_ERROR_CODES.has(type)) return false
  if (type.includes('invalid_request') || type === 'bad_request_error' || type === 'content_policy_violation') return true
  if (DETERMINISTIC_CLIENT_ERROR_CODES.has(code)) return true
  return explicitStatus === 400 && !code && !type
}

function responseFailureHttpStatus(error: UpstreamErrorDetails): number {
  const { code, message } = error
  if (isOpenAIStreamDeterministicClientError(error as unknown as Record<string, unknown>, message)) return 400
  const normalized = `${code} ${message}`.toLowerCase()
  if (
    normalized.includes('rate_limit') ||
    normalized.includes('usage_limit') ||
    normalized.includes('gousagelimit') ||
    normalized.includes('quota') ||
    normalized.includes('overload') ||
    normalized.includes('capacity') ||
    normalized.includes('too many requests')
  ) return 429
  if (normalized.includes('cyber_policy') || normalized.includes('policy') || normalized.includes('invalid_request')) return 400
  if (normalized.includes('unauthorized') || normalized.includes('authentication')) return 401
  return 502
}

export function responsesSseToChatCompletion(
  text: string,
  fallbackModel: string,
): { body: Record<string, unknown>; usage: UsageData; status?: 'error'; httpStatus?: number } {
  const id = `chatcmpl-${randomUUID()}`
  let upstreamId = id
  let model = fallbackModel
  let created = Math.floor(Date.now() / 1000)
  let content = ''
  let refusal = ''
  let output: ResponsesOutputItem[] | undefined
  const doneItems = new Map<number, ResponsesOutputItem>()
  let nextDoneFallbackIndex = 0
  let rawUsage: ResponsesUsage | undefined
  let failure: { error: UpstreamErrorDetails; httpStatus?: number } | undefined
  let incompleteFinish: 'length' | 'content_filter' | null = null
  let serviceTier: string | undefined
  const calls = createFunctionCallTracker()

  const rebuiltDoneOutput = (): ResponsesOutputItem[] =>
    [...doneItems.entries()].sort(([a], [b]) => a - b).map(([, item]) => item)

  for (const event of parseResponsesSseEvents(text)) {
    calls.feed(event)
    const e = event as ResponsesStreamEvent
    if (e.response?.service_tier) serviceTier = e.response.service_tier
    if (e.response?.id) upstreamId = e.response.id
    if (e.response?.model) model = e.response.model
    if (typeof e.response?.created_at === 'number') created = e.response.created_at
    if (e.type === 'response.output_text.delta' && typeof e.delta === 'string') {
      content += e.delta
    }
    if (e.type === 'response.refusal.delta' && typeof e.delta === 'string') {
      refusal += e.delta
    }
    if (e.type === 'response.output_item.done' && e.item) {
      const idx = typeof e.output_index === 'number' && Number.isInteger(e.output_index)
        ? e.output_index
        : nextDoneFallbackIndex++
      doneItems.set(idx, e.item)
    }
    if (e.type === 'response.completed' && e.response) {
      rawUsage = e.response.usage
      const effectiveOutput = Array.isArray(e.response.output) && e.response.output.length > 0
        ? e.response.output
        : rebuiltDoneOutput()
      output = effectiveOutput
      if (!content) content = textFromOutputItems(effectiveOutput)
      if (!refusal) refusal = refusalFromOutputItems(effectiveOutput)
    }
    // A mid-stream terminal failure (upstream sent 200 then failed/incomplete).
    // Capture it so we don't return an empty, successful-looking completion.
    if (e.type === 'response.failed' || e.type === 'response.incomplete' || e.type === 'error') {
      if (e.response?.usage) rawUsage = e.response.usage
      if (e.type === 'response.incomplete') {
        // Truncation with usable content isn't an error: it becomes a normal
        // completion whose finish_reason says why it stopped (length / filter).
        const effectiveOutput = Array.isArray(e.response?.output) && e.response.output.length > 0
          ? e.response.output
          : rebuiltDoneOutput()
        if (!output && effectiveOutput.length > 0) output = effectiveOutput
        if (!content) content = textFromOutputItems(effectiveOutput)
        if (!refusal) refusal = refusalFromOutputItems(effectiveOutput)
        incompleteFinish = finishReasonFromIncomplete(e.response?.incomplete_details?.reason)
      }
      failure = {
        error: chatErrorFromEvent(e, e.type === 'response.incomplete' ? 'Upstream response incomplete.' : 'Upstream response failed.'),
        httpStatus: explicitErrorStatus(e.response?.error ?? e.error, e),
      }
    }
  }

  const chatUsage = chatUsageFromResponses(rawUsage)
  const parsedUsage = usageDataFromResponses(rawUsage)
  if (serviceTier) parsedUsage.serviceTier = serviceTier
  const toolCalls = toolCallsFromOutputItems(calls.output())
  const hasToolCalls = toolCalls.length > 0

  // Failure with no usable content/tool output: surface an OpenAI-style error
  // body instead of a hollow success, and flag the usage record as an error.
  if (failure && !incompleteFinish) {
    const httpStatus = failure.httpStatus ?? responseFailureHttpStatus(failure.error)
    const deterministic = isOpenAIStreamDeterministicClientError(failure.error as unknown as Record<string, unknown>, failure.error.message)
    const normalizedCode = isContextWindowOverflowMessage(failure.error.message) &&
      (failure.error.code === 'server_error' || failure.error.code === 'upstream_error')
      ? 'context_length_exceeded'
      : failure.error.code
    const errorBody = deterministic && (failure.error.type !== 'invalid_request_error' || normalizedCode !== failure.error.code)
      ? { ...failure.error, type: 'invalid_request_error', code: normalizedCode }
      : failure.error
    return {
      body: { error: errorBody },
      usage: parsedUsage,
      status: 'error',
      httpStatus,
    }
  }

  return {
    body: {
      id: upstreamId,
      object: 'chat.completion',
      created,
      model,
      ...(serviceTier ? { service_tier: serviceTier } : {}),
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: (hasToolCalls || refusal) && !content ? null : content,
            ...(refusal ? { refusal } : {}),
            ...(hasToolCalls ? { tool_calls: toolCalls } : {}),
          },
          finish_reason: hasToolCalls ? 'tool_calls' : (incompleteFinish ?? 'stop'),
        },
      ],
      ...(chatUsage ? { usage: chatUsage } : {}),
    },
    usage: parsedUsage,
  }
}

function chatChunk(
  id: string,
  created: number,
  model: string,
  delta: Record<string, unknown>,
  finishReason: string | null,
): Record<string, unknown> {
  return {
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  }
}

export function createOpenaiChatCompletionsStreamTransform(): {
  transform(data: unknown): unknown[]
  flush(): unknown[]
  status(): 'success' | 'error'
} {
  const calls = createFunctionCallTracker()
  let failed = false
  const state = {
    id: `chatcmpl-${randomUUID()}`,
    created: Math.floor(Date.now() / 1000),
    model: '',
    sentRole: false,
    completed: false,
    hasToolCalls: false,
    sawText: false,
    sawRefusal: false,
  }

  function roleDelta(delta: Record<string, unknown>): Record<string, unknown> {
    if (!state.sentRole) {
      delta.role = 'assistant'
      state.sentRole = true
    }
    return delta
  }

  return {
    transform(data: unknown): unknown[] {
      if (state.completed) return []
      const event = data as ResponsesStreamEvent
      if (event.response?.id) state.id = event.response.id
      if (event.response?.model) state.model = event.response.model
      if (typeof event.response?.created_at === 'number') state.created = event.response.created_at
      const toolDeltas = calls.feed(event)
      const toolChunks = toolDeltas.map(delta =>
        chatChunk(state.id, state.created, state.model, roleDelta({ tool_calls: [delta] }), null),
      )
      if (calls.output().length) state.hasToolCalls = true

      if (event.type === 'response.output_text.delta' && typeof event.delta === 'string') {
        state.sawText ||= event.delta.length > 0
        return [chatChunk(state.id, state.created, state.model, roleDelta({ content: event.delta }), null)]
      }
      if (event.type === 'response.refusal.delta' && typeof event.delta === 'string') {
        state.sawRefusal ||= event.delta.length > 0
        return [chatChunk(state.id, state.created, state.model, roleDelta({ refusal: event.delta }), null)]
      }

      if (event.type === 'response.completed' || event.type === 'response.incomplete') {
        state.completed = true
        const output = event.response?.output ?? []
        // A buffered upstream result can deliver the full text only at the terminal.
        const content = state.sawText ? '' : textFromOutputItems(output)
        const refusal = state.sawRefusal ? '' : refusalFromOutputItems(output)
        if (content || refusal) toolChunks.push(chatChunk(state.id, state.created, state.model, roleDelta({
          ...(content ? { content } : {}), ...(refusal ? { refusal } : {}),
        }), null))
        const hasToolCalls = state.hasToolCalls || toolCallsFromOutputItems(output).length > 0
        const finish = event.type === 'response.incomplete'
          ? finishReasonFromIncomplete(event.response?.incomplete_details?.reason) ?? 'stop'
          : hasToolCalls ? 'tool_calls' : 'stop'
        const delta = state.sentRole ? {} : { role: 'assistant' }
        return [...toolChunks, chatChunk(state.id, state.created, state.model, delta, finish), '[DONE]']
      }

      // Mid-stream terminal failure (upstream sent 200 then failed). Surface it
      // as an OpenAI-style error chunk and terminate, instead of silently
      // ending with an empty, successful-looking finish.
      if (event.type === 'response.failed' || event.type === 'error') {
        failed = true
        state.completed = true
        return [{ error: chatErrorFromEvent(event, 'Upstream response failed.') }, '[DONE]']
      }

      return toolChunks
    },
    flush(): unknown[] {
      if (state.completed) return []
      state.completed = true
      failed = true
      return [{ error: { code: 'upstream_stream_closed', type: 'upstream_error', message: 'Upstream stream closed before completion.' } }, '[DONE]']
    },
    status: () => failed ? 'error' : 'success',
  }
}
