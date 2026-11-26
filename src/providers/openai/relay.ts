import { randomUUID } from 'node:crypto'
import type { IncomingHttpHeaders } from 'node:http'
import { sanitizeToolSchemas } from '../toolSchema'
import { withoutRelayReasoningItems } from '../chatResponsesStream'
import { chatCompletionsToResponses } from './chat'
import { CODEX_ORIGINATOR, CODEX_USER_AGENT } from './constants'
import { isGpt61SolModel, isGpt62Model } from './models'
import { ProviderRequestError } from '../requestError'
import { fetchWithConnectTimeout } from '../../http/upstream'
import { normalizeCodexPageContext } from './pageContext'

const CODEX_RESPONSES_URL = 'https://chatgpt.com/backend-api/codex/responses'

// The Codex backend at /backend-api/codex/responses has known quirks:
//   - requires `stream: true`, `store: false`, and `instructions`
//   - 400s on `max_output_tokens` and `parallel_tool_calls`
// Reverse-engineered; update here if OpenAI changes the requirements.
const DEFAULT_INSTRUCTIONS = 'You are Codex, a helpful AI coding assistant.'
const DEFAULT_OPENAI_BETA = 'responses=experimental'
const FORBIDDEN_FIELDS = ['max_output_tokens', 'parallel_tool_calls', 'stop'] as const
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

/** Normalises an incoming Responses-API body to what the Codex backend accepts. */
export function normalizeOpenaiResponsesBody(
  body: Record<string, unknown>,
  options: { allowImageGeneration?: boolean } = {},
): Record<string, unknown> {
  const out: Record<string, unknown> = {
    ...sanitizeToolSchemas(normalizeCodexPageContext(body), { dropUnsupportedOpenAIPatterns: true }),
  }
  for (const field of FORBIDDEN_FIELDS) delete out[field]
  normalizeResponseTools(out)
  normalizeResponseInputItemIds(out)
  if (!options.allowImageGeneration) stripImageGenerationTools(out)
  if (typeof out.input === 'string') {
    out.input = [{ role: 'user', content: [{ type: 'input_text', text: out.input }] }]
  }
  if (out.input !== undefined) out.input = withoutRelayReasoningItems(out.input)
  declareWebSearchForHistory(out)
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
  if (out.instructions == null || out.instructions === '') {
    out.instructions = DEFAULT_INSTRUCTIONS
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

/** Relays a /v1/responses request to the Codex backend with a ChatGPT OAuth token. */
export function relayOpenaiResponses(
  accessToken: string,
  body: Record<string, unknown>,
  options: { allowImageGeneration?: boolean; clientHeaders?: IncomingHttpHeaders } = {},
): Promise<Response> {
  return fetchWithConnectTimeout(CODEX_RESPONSES_URL, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${accessToken}`,
      'content-type': 'application/json',
      accept: 'text/event-stream',
      'user-agent': CODEX_USER_AGENT,
      'openai-beta': codexBetaHeader(options.clientHeaders),
      originator: CODEX_ORIGINATOR,
      session_id: randomUUID(),
    },
    body: JSON.stringify(normalizeOpenaiResponsesBody(body, options)),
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
