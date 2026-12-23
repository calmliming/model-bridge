import { createHash, randomUUID } from 'node:crypto'
import type { IncomingHttpHeaders } from 'node:http'
import { sanitizeToolSchemas } from '../toolSchema'
import { withoutRelayReasoningItems } from '../chatResponsesStream'
import { chatCompletionsToResponses } from './chat'
import { CODEX_BASE_INSTRUCTIONS, CODEX_ORIGINATOR, CODEX_USER_AGENT } from './constants'
import { isGpt61SolModel, isGpt62Model, usesCacheableCodexDeveloperPrefix } from './models'
import { ProviderRequestError } from '../requestError'
import { fetchWithConnectTimeout } from '../../http/upstream'
import { normalizeCodexPageContext } from './pageContext'
import { removePlaceholderTools } from './responseFields'

const CODEX_RESPONSES_URL = 'https://chatgpt.com/backend-api/codex/responses'

// The Codex backend at /backend-api/codex/responses has known quirks:
//   - requires `stream: true`, `store: false`, and `instructions`
//   - supports `max_output_tokens`, but rejects `parallel_tool_calls`, `stop`, and `prompt_cache_breakpoint`
// Reverse-engineered; update here if OpenAI changes the requirements.
const DEFAULT_OPENAI_BETA = 'responses=experimental'
const FORBIDDEN_FIELDS = ['parallel_tool_calls', 'stop', 'prompt_cache_breakpoint', 'max_tool_calls'] as const
const INPUT_FORBIDDEN_FIELDS = ['internal_chat_message_metadata_passthrough', 'prompt_cache_breakpoint'] as const
const EXPLICIT_SESSION_HEADERS = [
  'session-id', 'session_id', 'conversation_id', 'x-session-id', 'x-conversation-id', 'x-claude-code-session-id',
] as const
const IMAGE_GENERATION_TOOL_TYPE = 'image_generation'
// Declared only so replayed web_search_call history validates; cached-only so
// it cannot reach the live web on the caller's behalf.
const WEB_SEARCH_HISTORY_TOOL = { type: 'web_search', external_web_access: false } as const
const EMPTY_TOOL_PARAMETERS = { type: 'object', properties: {} }
const RESPONSES_ITEM_ID_PREFIXES = ['fc_', 'ctc_', 'ctco_', 'tsc_', 'tso_'] as const

const RESPONSES_ITEM_PREFIX_BY_TYPE: Record<string, string> = {
  function_call: 'fc_',
  custom_tool_call: 'ctc_',
  custom_tool_call_output: 'ctco_',
  tool_search_call: 'tsc_',
  tool_search_output: 'tso_',
}

function stringValue(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function toolChoiceSelectsImageGeneration(choice: unknown): boolean {
  if (stringValue(choice) === IMAGE_GENERATION_TOOL_TYPE) return true
  if (!choice || typeof choice !== 'object' || Array.isArray(choice)) return false
  const row = choice as Record<string, unknown>
  const type = stringValue(row.type)
  if (type === IMAGE_GENERATION_TOOL_TYPE) return true
  if (type !== 'function') return false
  const name = stringValue(row.name)
  if (name === IMAGE_GENERATION_TOOL_TYPE) return true
  const fn = row.function
  return !!fn && typeof fn === 'object' && stringValue((fn as Record<string, unknown>).name) === IMAGE_GENERATION_TOOL_TYPE
}

function stripImageGenerationTools(body: Record<string, unknown>): void {
  const tools = body.tools
  if (Array.isArray(tools)) {
    const filtered = tools.filter((tool) => {
      if (!tool || typeof tool !== 'object' || Array.isArray(tool)) return true
      return stringValue((tool as Record<string, unknown>).type) !== IMAGE_GENERATION_TOOL_TYPE
    })
    if (filtered.length !== tools.length) {
      if (filtered.length) body.tools = filtered
      else delete body.tools
    }
  }
  if (toolChoiceSelectsImageGeneration(body.tool_choice)) delete body.tool_choice
}

function isWebSearchTool(tool: unknown): boolean {
  return !!tool && typeof tool === 'object' && stringValue((tool as Record<string, unknown>).type).startsWith('web_search')
}

/**
 * The Codex backend fails a request whose input replays a hosted
 * web_search_call unless web_search is declared too ("response protection is
 * unavailable"). Codex's local compaction resends the full history with
 * `tools: []`, so every compaction after a web search failed. Declare the
 * cached-only tool, and keep a tool-less request tool-less via tool_choice.
 */
function declareWebSearchForHistory(body: Record<string, unknown>): void {
  if (!Array.isArray(body.input)) return
  const items = body.input.filter((item): item is Record<string, unknown> => !!item && typeof item === 'object')
  if (!items.some(item => item.type === 'web_search_call')) return
  const tools: unknown[] = Array.isArray(body.tools) ? body.tools : []
  // Responses Lite clients declare hosted tools in an input item instead.
  const inputTools = items.flatMap(item => item.type === 'additional_tools' && Array.isArray(item.tools) ? item.tools : [])
  if (tools.some(isWebSearchTool) || inputTools.some(isWebSearchTool)) return
  body.tools = [...tools, { ...WEB_SEARCH_HISTORY_TOOL }]
  const choice = body.tool_choice
  const choiceAllowsNone = choice == null || (typeof choice === 'string' && ['', 'auto', 'none'].includes(choice.trim().toLowerCase()))
  if (!tools.length && !inputTools.length && choiceAllowsNone) body.tool_choice = 'none'
}

function normalizeResponseTools(body: Record<string, unknown>): void {
  if (!Array.isArray(body.tools)) return
  body.tools = body.tools.map((tool) => {
    if (!tool || typeof tool !== 'object' || Array.isArray(tool)) return tool
    const row = tool as Record<string, unknown>
    if (row.type !== 'function') return tool
    if (!row.parameters || typeof row.parameters !== 'object' || Array.isArray(row.parameters)) {
      return { ...row, parameters: EMPTY_TOOL_PARAMETERS }
    }

    // Some clients serialise an omitted JSON-schema type as `null`. The
    // Codex Responses endpoint rejects that shape with HTTP 400, so repair
    // only the missing/null type while preserving all other explicit schema
    // details and valid custom types.
    const parameters = row.parameters as Record<string, unknown>
    if (parameters.type == null) {
      return {
        ...row,
        parameters: { ...parameters, type: 'object' },
      }
    }
    return tool
  })
}

const ADDITIONAL_TOOLS_UUID_ID = /^at_([0-9a-f]{8})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{12})$/i

/** Compacts UUID-shaped `additional_tools` declaration IDs; other provider IDs stay opaque. */
export function normalizeCodexAdditionalToolsId(id: string): string {
  const match = ADDITIONAL_TOOLS_UUID_ID.exec(id)
  if (!match) return id
  return `at_${match[1]}${match[2]}${match[3]}${match[4]}${match[5]}`
}

/**
 * Reconciles Responses item IDs after a client has round-tripped custom/tool
 * search calls through a function-compatible adapter, and compacts UUID-shaped
 * `additional_tools` declaration IDs so Codex native tool discovery matches them.
 */
function normalizeResponseInputItemIds(body: Record<string, unknown>): void {
  if (!Array.isArray(body.input)) return
  const additionalToolsRemap = new Map<string, string>()
  for (const rawItem of body.input) {
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) continue
    const item = rawItem as Record<string, unknown>
    if (item.type === 'additional_tools' && typeof item.id === 'string') {
      const normalized = normalizeCodexAdditionalToolsId(item.id)
      if (normalized !== item.id) additionalToolsRemap.set(item.id, normalized)
    }
  }
  let changed = false
  const nextInput = body.input.map((rawItem) => {
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) return rawItem
    const item = rawItem as Record<string, unknown>
    let updated: Record<string, unknown> | null = null
    const ensureUpdated = () => (updated ??= { ...item })

    if (item.type === 'additional_tools' && typeof item.id === 'string') {
      const normalized = additionalToolsRemap.get(item.id)
      if (normalized) ensureUpdated().id = normalized
    } else if (additionalToolsRemap.size > 0) {
      for (const refKey of ['additional_tools_id', 'declaration_id'] as const) {
        const refVal = item[refKey]
        if (typeof refVal === 'string') {
          const normalized = additionalToolsRemap.get(refVal)
          if (normalized) ensureUpdated()[refKey] = normalized
        }
      }
    }

    const id = typeof item.id === 'string' ? item.id.trim() : ''
    const expected = RESPONSES_ITEM_PREFIX_BY_TYPE[String(item.type ?? '')]
    if (id && expected && !id.startsWith(expected)) {
      const known = RESPONSES_ITEM_ID_PREFIXES.find((prefix) => id.startsWith(prefix))
      if (known) ensureUpdated().id = `${expected}${id.slice(known.length)}`
    }

    if (updated) {
      changed = true
      return updated
    }
    return rawItem
  })
  if (changed) body.input = nextInput
}

function stripInputCompatibilityFields(body: Record<string, unknown>): void {
  if (!Array.isArray(body.input)) return
  let changed = false
  const nextInput = body.input.map((rawItem) => {
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) return rawItem
    const item = rawItem as Record<string, unknown>
    let updated: Record<string, unknown> | null = null
    const ensureUpdated = () => (updated ??= { ...item })
    for (const key of INPUT_FORBIDDEN_FIELDS) {
      if (Object.prototype.hasOwnProperty.call(item, key)) {
        delete ensureUpdated()[key]
      }
    }
    if (Array.isArray(item.content)) {
      let contentChanged = false
      const nextContent = item.content.map((rawPart) => {
        if (!rawPart || typeof rawPart !== 'object' || Array.isArray(rawPart)) return rawPart
        const part = rawPart as Record<string, unknown>
        if (!Object.prototype.hasOwnProperty.call(part, 'prompt_cache_breakpoint')) return rawPart
        contentChanged = true
        const copy = { ...part }
        delete copy.prompt_cache_breakpoint
        return copy
      })
      if (contentChanged) ensureUpdated().content = nextContent
    }
    if (updated) {
      changed = true
      return updated
    }
    return rawItem
  })
  if (changed) body.input = nextInput
}

function rewriteSystemMessagesToDeveloper(body: Record<string, unknown>): void {
  if (!Array.isArray(body.input)) return
  let changed = false
  const nextInput = body.input.map((rawItem) => {
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) return rawItem
    const item = rawItem as Record<string, unknown>
    if (item.role !== 'system') return rawItem
    changed = true
    return { ...item, role: 'developer' }
  })
  if (changed) body.input = nextInput
}

/**
 * On GPT-6.2/6.3 Codex OAuth requests, keep top-level instructions empty when
 * missing and insert the default prompt as a cacheable developer input prefix
 * right after any leading tool declarations / configuration updates.
 */
function applyCacheableCodexDefault(body: Record<string, unknown>): void {
  body.instructions = ''
  if (stringValue(body.previous_response_id)) return
  if (!Array.isArray(body.input) || body.input.length === 0) return
  let pos = 0
  while (pos < body.input.length) {
    const item = body.input[pos]
    const type = item && typeof item === 'object' && !Array.isArray(item)
      ? (item as Record<string, unknown>).type
      : undefined
    if (type !== 'additional_tools' && type !== 'configuration_update') break
    pos++
  }
  if (pos >= body.input.length) return
  const first = body.input[pos]
  const role = first && typeof first === 'object' && !Array.isArray(first)
    ? (first as Record<string, unknown>).role
    : undefined
  if (role !== 'user') return
  const prefix = {
    type: 'message',
    role: 'developer',
    content: [{ type: 'input_text', text: CODEX_BASE_INSTRUCTIONS }],
  }
  body.input = [...body.input.slice(0, pos), prefix, ...body.input.slice(pos)]
}

function explicitHeaderSessionId(headers: IncomingHttpHeaders | undefined): string {
  if (!headers) return ''
  for (const name of EXPLICIT_SESSION_HEADERS) {
    const raw = headers[name]
    const val = Array.isArray(raw) ? raw[0] : raw
    if (typeof val === 'string' && val.trim()) return val.trim()
  }
  return ''
}

function deriveStableSessionUuid(seed: string): string {
  const bytes = createHash('sha256').update(seed).digest().subarray(0, 16)
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

/** Header-only /v1/responses clients can derive a stable prompt_cache_key from explicit session headers. */
export function deriveResponsesHeaderPromptCacheKey(
  apiKeyId: string | undefined,
  headers: IncomingHttpHeaders | undefined,
): string | null {
  const keyId = typeof apiKeyId === 'string' ? apiKeyId.trim() : ''
  if (!keyId) return null
  const session = explicitHeaderSessionId(headers)
  if (!session) return null
  return deriveStableSessionUuid(`mb:responses-cache:v1:${keyId}:${session}`)
}

/** Normalises an incoming Responses-API body to what the Codex backend accepts. */
export function normalizeOpenaiResponsesBody(
  body: Record<string, unknown>,
  options: { allowImageGeneration?: boolean; apiKeyId?: string; clientHeaders?: IncomingHttpHeaders } = {},
): Record<string, unknown> {
  const out: Record<string, unknown> = {
    ...sanitizeToolSchemas(normalizeCodexPageContext(body), { dropUnsupportedOpenAIPatterns: true }),
  }
  for (const field of FORBIDDEN_FIELDS) delete out[field]
  if (out.max_output_tokens === null) delete out.max_output_tokens
  removePlaceholderTools(out)
  normalizeResponseTools(out)
  normalizeResponseInputItemIds(out)
  stripInputCompatibilityFields(out)
  if (!options.allowImageGeneration) stripImageGenerationTools(out)
  if (typeof out.input === 'string') {
    out.input = [{ role: 'user', content: [{ type: 'input_text', text: out.input }] }]
  }
  if (out.input !== undefined) out.input = withoutRelayReasoningItems(out.input)
  declareWebSearchForHistory(out)
  if (!Object.prototype.hasOwnProperty.call(out, 'prompt_cache_key')) {
    const derivedKey = deriveResponsesHeaderPromptCacheKey(options.apiKeyId, options.clientHeaders)
    if (derivedKey) out.prompt_cache_key = derivedKey
  }
  out.stream = true
  out.store = false
  const isGpt6Astra = typeof out.model === 'string' && /^gpt-6-astra(?:$|-)/i.test(out.model)
  const isGpt62 = isGpt62Model(out.model)
  if (isGpt6Astra || isGpt62) {
    for (const field of ['temperature', 'top_p', 'top_logprobs', 'logprobs']) delete out[field]
    if (Array.isArray(out.include)) out.include = out.include.filter(value => value !== 'message.output_text.logprobs')
    if (isGpt6Astra) {
      const reasoning = out.reasoning
      if (reasoning && typeof reasoning === 'object' && !Array.isArray(reasoning)) {
        const effort = (reasoning as Record<string, unknown>).effort
        if (effort === 'none' || effort === 'minimal') out.reasoning = { ...reasoning, effort: 'low' }
      }
    }
  }
  if (isGpt61SolModel(out.model) || isGpt62) {
    // Reject rather than silently raising the effort: a higher effort costs
    // the caller more than the request asked for.
    const reasoning = out.reasoning
    const effort = reasoning && typeof reasoning === 'object' && !Array.isArray(reasoning)
      ? (reasoning as Record<string, unknown>).effort : undefined
    if (effort === 'none' || effort === 'minimal') {
      const label = isGpt62 ? String(out.model).trim() : 'gpt-6.1-sol'
      throw new ProviderRequestError('unsupported_reasoning_effort',
        `${label} does not support reasoning effort "${effort}"; use low, medium, high, xhigh or max`)
    }
  }
  const cacheableDeveloperPrefix = usesCacheableCodexDeveloperPrefix(out.model)
  if (cacheableDeveloperPrefix) rewriteSystemMessagesToDeveloper(out)
  if (out.instructions == null || out.instructions === '') {
    if (cacheableDeveloperPrefix) applyCacheableCodexDefault(out)
    else out.instructions = CODEX_BASE_INSTRUCTIONS
  }
  return out
}

/**
 * Codex declares Responses features such as `responses_multi_agent=v1` through
 * OpenAI-Beta. Forward the caller's tokens as sent (deduplicated) so those
 * features reach the backend; callers without the header keep the default.
 */
export function codexBetaHeader(headers: IncomingHttpHeaders = {}): string {
  const raw = headers['openai-beta']
  const values = Array.isArray(raw) ? raw : raw ? [raw] : []
  const tokens = [...new Set(values.flatMap(value => value.split(',')).map(token => token.trim()).filter(Boolean))]
  return tokens.length ? tokens.join(', ') : DEFAULT_OPENAI_BETA
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Relays a /v1/responses request to the Codex backend with a ChatGPT OAuth token. */
export function relayOpenaiResponses(
  accessToken: string,
  body: Record<string, unknown>,
  options: { allowImageGeneration?: boolean; apiKeyId?: string; clientHeaders?: IncomingHttpHeaders } = {},
): Promise<Response> {
  const normalized = normalizeOpenaiResponsesBody(body, options)
  const promptCacheKey = stringValue(normalized.prompt_cache_key)
  const sessionId = promptCacheKey
    ? (UUID_RE.test(promptCacheKey) ? promptCacheKey : deriveStableSessionUuid(`mb:codex-session:${promptCacheKey}`))
    : randomUUID()
  return fetchWithConnectTimeout(CODEX_RESPONSES_URL, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${accessToken}`,
      'content-type': 'application/json',
      accept: 'text/event-stream',
      'user-agent': CODEX_USER_AGENT,
      'openai-beta': codexBetaHeader(options.clientHeaders),
      originator: CODEX_ORIGINATOR,
      session_id: sessionId,
    },
    body: JSON.stringify(normalized),
  })
}

/** Relays a Responses request that intentionally uses the image_generation tool. */
export function relayOpenaiImageResponses(
  accessToken: string,
  body: Record<string, unknown>,
): Promise<Response> {
  return fetchWithConnectTimeout(CODEX_RESPONSES_URL, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${accessToken}`,
      'content-type': 'application/json',
      accept: 'text/event-stream',
      'user-agent': CODEX_USER_AGENT,
      'openai-beta': DEFAULT_OPENAI_BETA,
      originator: CODEX_ORIGINATOR,
      session_id: randomUUID(),
    },
    body: JSON.stringify(normalizeOpenaiResponsesBody(body, { allowImageGeneration: true })),
  })
}

/** Relays a Chat Completions request through the same Responses-only backend. */
export function relayOpenaiChatCompletions(
  accessToken: string,
  body: Record<string, unknown>,
): Promise<Response> {
  return relayOpenaiResponses(accessToken, chatCompletionsToResponses(body))
}
