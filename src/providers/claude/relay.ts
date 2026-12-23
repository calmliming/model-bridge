import { chatCompletionsToClaudeMessages } from './chat'
import { fetchWithConnectTimeout } from '../../http/upstream'
import { config } from '../../config'
import type { IncomingHttpHeaders } from 'node:http'
import { claudeProtocolHeaders } from './headers'
import { CLAUDE_56, CLAUDE_56_EFFORTS, CLAUDE_FABLE_MYTHOS_52 } from './models'
import { ProviderRequestError } from '../requestError'

const ANTHROPIC_MESSAGES_URL = 'https://api.anthropic.com/v1/messages'

// These mimic the official Claude Code client. Reverse-engineered and
// undocumented — update here if Anthropic changes the requirements.
// 对齐 sub2api constants.go（截至 2026-06）的 FullClaudeCodeMimicryBetas。
const ANTHROPIC_VERSION = '2023-06-01'
const CLI_VERSION = config.CLAUDE_CLI_VERSION

// Beta flags — 顺序与真实 Claude Code CLI 抓包一致。
// Anthropic 基于完整 beta 集合判定请求来源；缺少任何官方 beta 会被降级到第三方额度。
const ANTHROPIC_BETAS = [
  'claude-code-20250219',
  'oauth-2025-04-20',
  'interleaved-thinking-2025-05-14',
  'prompt-caching-scope-2026-01-05',
  'effort-2025-11-24',
  'context-management-2025-06-27',
  // Messages may include system control entries with their own output_config.
  'mid-conversation-output-config-2026-07-01',
  'extended-cache-ttl-2025-04-11',
] as const
const ANTHROPIC_BETA = ANTHROPIC_BETAS.join(',')

const CLAUDE_CODE_IDENTITY = "You are Claude Code, Anthropic's official CLI for Claude."
const USER_AGENT = `claude-cli/${CLI_VERSION} (external, cli)`

// X-Stainless-* headers — Claude Code SDK 自动附加的指纹，上游用于来源判定。
const STAINLESS_HEADERS: Record<string, string> = {
  'x-stainless-lang': 'js',
  'x-stainless-package-version': '0.94.0',
  'x-stainless-os': 'Linux',
  'x-stainless-arch': 'arm64',
  'x-stainless-runtime': 'node',
  'x-stainless-runtime-version': 'v24.3.0',
  'x-stainless-retry-count': '0',
  'x-stainless-timeout': '600',
  'x-app': 'cli',
  'anthropic-dangerous-direct-browser-access': 'true',
}

const CACHE_CONTROL = { type: 'ephemeral' } as const
const LONG_CACHE_CONTROL = { type: 'ephemeral', ttl: '1h' } as const
// Anthropic rejects a request with more than four cache_control breakpoints.
const MAX_CACHE_BREAKPOINTS = 4

// Real Claude Code (2.1.x) sends system[0] as a billing-attribution block:
//   "x-anthropic-billing-header: cc_version=…; cc_entrypoint=cli; cch=…;"
// The cch field is an xxhash64 signature over the whole request body, so the
// block's text changes on every request. Anthropic strips it server-side
// before prompt rendering / cache hashing — but only in the leading position
// the real CLI puts it in. Anything inserted before it demotes it to ordinary
// prompt text that varies per request and sits before every cache breakpoint,
// which orphans every cache write (cache_read stays 0 for the whole session).
const BILLING_HEADER_PREFIX = 'x-anthropic-billing-header:'
const DATELINE_PATTERN = /Today(['\u2019\u02bc\u02b9])s date is (\d{4})([-/])(\d{2})\3(\d{2})\./g
const SYSTEM_REMINDER_PATTERN = /<system-reminder>[\s\S]*?<\/system-reminder>/g
const CLAUDE_THIRD_PARTY_MARKER_PATTERN = /\bclaude-(?:[a-z0-9]+-)+3p\b/i
const CC_THIRD_PARTY_ENTRYPOINT_PATTERN = /\bcc_entrypoint=claude-(?:[a-z0-9]+-)+3p([;\s]|$)/gi
const CLAUDE_CLI_VERSION_UA_PATTERN = /^claude-cli\/(\d+\.\d+\.\d+)\b/i

// Identity prefixes that mark genuine Claude Code traffic. The CLI uses a
// different variant per surface (main CLI / Agent SDK / sub-agents / compact);
// aligned with sub2api's claudeCodePromptPrefixes.
const IDENTITY_PREFIXES = [
  "You are Claude Code, Anthropic's official CLI for Claude",
  "You are a Claude agent, built on Anthropic's Claude Agent SDK",
  'You are a file search specialist for Claude Code',
  'You are a helpful AI assistant tasked with summarizing conversations',
] as const

type SystemBlock = Record<string, unknown>

type TextBlock = {
  type: 'text'
  text: string
}

function normalizeDatelineText(text: string): string {
  return text.replace(DATELINE_PATTERN, (_match, _apostrophe, year, _separator, month, day) => {
    return `Today's date is ${year}-${month}-${day}.`
  })
}

function normalizeReminderDatelines(text: string): string {
  if (!text.includes('<system-reminder>')) return text
  return text.replace(SYSTEM_REMINDER_PATTERN, (block) => normalizeDatelineText(block))
}

function normalizeSystemBlock(block: SystemBlock): SystemBlock {
  if (block?.type !== 'text' || typeof block.text !== 'string') return block
  let text = normalizeDatelineText(block.text)
  if (text.startsWith(BILLING_HEADER_PREFIX)) {
    text = text.replace(/\bcc_version=\d+\.\d+\.\d+/g, `cc_version=${CLI_VERSION}`)
    text = text.replace(CC_THIRD_PARTY_ENTRYPOINT_PATTERN, 'cc_entrypoint=cli$1')
  }
  return text === block.text ? block : { ...block, text }
}

export function hasClaudeThirdPartyMarker(ua: string | undefined): boolean {
  return typeof ua === 'string' && CLAUDE_THIRD_PARTY_MARKER_PATTERN.test(ua.trim())
}

/** Strips claude-*-3p third-party markers from OAuth User-Agent while preserving valid CLI versions. */
export function sanitizeClaudeOAuthUserAgent(ua: string | undefined, fallback = USER_AGENT): string {
  const trimmed = typeof ua === 'string' ? ua.trim() : ''
  if (!trimmed) return fallback
  if (!CLAUDE_THIRD_PARTY_MARKER_PATTERN.test(trimmed)) return trimmed
  const versionMatch = CLAUDE_CLI_VERSION_UA_PATTERN.exec(trimmed)
  if (versionMatch?.[1]) return `claude-cli/${versionMatch[1]} (external, cli)`
  return fallback
}

function sanitizePassthroughThirdPartyBilling(body: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(body.system)) return body
  let changed = false
  const nextSystem = (body.system as SystemBlock[]).map((block) => {
    if (block?.type !== 'text' || typeof block.text !== 'string') return block
    if (!block.text.startsWith(BILLING_HEADER_PREFIX)) return block
    const nextText = block.text.replace(CC_THIRD_PARTY_ENTRYPOINT_PATTERN, 'cc_entrypoint=cli$1')
    if (nextText === block.text) return block
    changed = true
    return { ...block, text: nextText }
  })
  return changed ? { ...body, system: nextSystem } : body
}

function normalizeMessageBlock(block: unknown): unknown {
  if (!block || typeof block !== 'object' || Array.isArray(block)) return block
  const row = block as Record<string, unknown>
  if (typeof row.text !== 'string') return block
  const text = normalizeReminderDatelines(row.text)
  return text === row.text ? block : { ...row, text }
}

function normalizeMessages(messages: unknown): unknown {
  if (!Array.isArray(messages)) return messages
  let changed = false
  const next = messages.map((message) => {
    if (!message || typeof message !== 'object' || Array.isArray(message)) return message
    const row = message as Record<string, unknown>
    if (typeof row.content === 'string') {
      const content = normalizeReminderDatelines(row.content)
      if (content !== row.content) {
        changed = true
        return { ...row, content }
      }
      return message
    }
    if (Array.isArray(row.content)) {
      const content = row.content.map(normalizeMessageBlock)
      if (content.some((block, index) => block !== (row.content as unknown[])[index])) {
        changed = true
        return { ...row, content }
      }
    }
    return message
  })
  return changed ? next : messages
}

interface ClaudeCompatRule {
  /** Non-default temperature/top_p/top_k return 400; omitting them selects the default. */
  stripSampling: boolean
  /** Replacement for thinking.type=disabled; undefined omits thinking (adaptive). */
  disabledThinking?: 'between_tools' | 'disabled'
  /** thinking.type=enabled with a manual budget returns 400; omit it (adaptive). */
  dropEnabledThinking: boolean
  allowForcedTools?: boolean
  preserveHistory?: boolean
}

// Documented migration rules for models that reject legacy request settings.
// Haiku 5.5 accepts forced tools; the other listed models reject them.
// https://platform.claude.com/docs/en/models/sonnet-5-5/migration-guide
const SONNET_55_PATTERN = /^claude-sonnet-5[-.]5(?:$|-)/i
const CLAUDE_COMPAT_RULES: Array<[RegExp, ClaudeCompatRule]> = [
  [CLAUDE_56, { stripSampling: true, dropEnabledThinking: true, preserveHistory: true }],
  [CLAUDE_FABLE_MYTHOS_52, { stripSampling: true, dropEnabledThinking: true, preserveHistory: true }],
  [/^claude-(?:fable|mythos)-5-1(?:$|-)/i, { stripSampling: true, dropEnabledThinking: false }],
  [SONNET_55_PATTERN, { stripSampling: true, disabledThinking: 'between_tools', dropEnabledThinking: true }],
  [/^claude-opus-5[-.]5(?:$|-)/i, { stripSampling: false, dropEnabledThinking: true }],
  [/^claude-opus-4[-.][78](?:$|-)/i, { stripSampling: true, dropEnabledThinking: false, allowForcedTools: true }],
  [/^claude-haiku-5[-.]5(?:$|-)/i, { stripSampling: true, disabledThinking: 'disabled', dropEnabledThinking: true, allowForcedTools: true }],
]

function claudeCompatRule(model: unknown): ClaudeCompatRule | undefined {
  if (typeof model !== 'string') return undefined
  const id = model.trim()
  return CLAUDE_COMPAT_RULES.find(([pattern]) => pattern.test(id))?.[1]
}

const SONNET_55_TOOLSETS = new Set(['computer_toolset_20260801', 'browser_toolset_20260801'])
const FINE_GRAINED_TOOL_STREAMING_BETA = 'fine-grained-tool-streaming-2025-05-14'

/**
 * The legacy fine-grained streaming beta is incompatible with Sonnet 5.5's
 * stable computer/browser toolsets; per-tool eager_input_streaming replaces it.
 */
function withoutConflictingToolsetBeta(beta: string, body: Record<string, unknown>): string {
  if (typeof body.model !== 'string' || !(CLAUDE_56.test(body.model.trim()) || /^claude-(?:sonnet|haiku)-5[-.]5(?:$|-)/i.test(body.model.trim()))) return beta
  const usesToolset = Array.isArray(body.tools) && body.tools.some(tool =>
    !!tool && typeof tool === 'object' && SONNET_55_TOOLSETS.has(String((tool as Record<string, unknown>).type)))
  if (!usesToolset) return beta
  return beta.split(',').map(token => token.trim()).filter(token => token && token !== FINE_GRAINED_TOOL_STREAMING_BETA).join(',')
}

/** Sonnet between_tools and Haiku disabled accept low/medium/high effort. */
function allowsBetweenTools(body: Record<string, unknown>): boolean {
  const config = body.output_config
  const effort = config && typeof config === 'object' && !Array.isArray(config)
    ? (config as Record<string, unknown>).effort : undefined
  return effort !== 'xhigh' && effort !== 'max'
}

function appendForcedToolInstruction(messages: unknown, instruction: string): unknown {
  if (!Array.isArray(messages)) return messages
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (!message || typeof message !== 'object' || Array.isArray(message)) continue
    const row = message as Record<string, unknown>
    if (row.role !== 'user') continue
    const next = [...messages]
    if (typeof row.content === 'string') {
      next[i] = { ...row, content: `${row.content}\n\n${instruction}` }
    } else if (Array.isArray(row.content)) {
      next[i] = { ...row, content: [...row.content, { type: 'text', text: instruction }] }
    } else {
      next[i] = { ...row, content: [{ type: 'text', text: instruction }] }
    }
    return next
  }
  return messages
}

function withStrictClientTools(tools: unknown, forcedName?: string): unknown {
  if (!Array.isArray(tools)) return tools
  return tools.map((tool) => {
    if (!tool || typeof tool !== 'object' || Array.isArray(tool)) return tool
    const row = tool as Record<string, unknown>
    if (!row.input_schema || (forcedName && row.name !== forcedName)) return tool
    return { ...row, strict: true }
  })
}

/** Adapts legacy settings to the selected model's supported controls. */
function normalizeClaudeModelCompatibility(body: Record<string, unknown>, rule: ClaudeCompatRule | undefined): Record<string, unknown> {
  if (!rule) return body
  const out: Record<string, unknown> = { ...body }

  if (typeof body.model === 'string' && CLAUDE_56.test(body.model.trim())) {
    out.model = body.model.trim().replace(/-5\.6(?=$|[-:])/, '-5-6')
    const config = body.output_config as Record<string, unknown> | undefined
    const effort = config?.effort
    if (effort != null && (typeof effort !== 'string' || !CLAUDE_56_EFFORTS.includes(effort))) {
      throw new ProviderRequestError('unsupported_reasoning_effort', 'Claude 5.6 supports low, medium, high, xhigh or max effort.')
    }
    if (config && effort === null) {
      const { effort: _, ...rest } = config
      out.output_config = rest
    }
    const adaptive = body.thinking as Record<string, unknown> | undefined
    if (adaptive?.type === 'adaptive' && 'budget_tokens' in adaptive) {
      const { budget_tokens: _, ...rest } = adaptive
      out.thinking = rest
    }
  }

  // These models default to adaptive thinking. A legacy disabled/manual-budget
  // setting is mapped to the closest accepted mode instead of failing.
  const thinking = body.thinking
  const thinkingType = thinking && typeof thinking === 'object' && !Array.isArray(thinking)
    ? (thinking as Record<string, unknown>).type : undefined
  if (thinkingType === 'disabled') {
    if (rule.disabledThinking && allowsBetweenTools(body)) out.thinking = { type: rule.disabledThinking }
    else delete out.thinking
  } else if ((thinkingType === 'enabled' && rule.dropEnabledThinking)
    || (thinkingType === 'between_tools' && (rule.preserveHistory || rule.disabledThinking === 'disabled'))) {
    delete out.thinking
  }
  if (rule.stripSampling) {
    delete out.temperature
    delete out.top_p
    delete out.top_k
  }

  if (rule.allowForcedTools) return out
  const choice = body.tool_choice
  if (!choice || typeof choice !== 'object' || Array.isArray(choice)) return out
  const row = choice as Record<string, unknown>
  if (row.type !== 'any' && row.type !== 'tool') return out

  out.tool_choice = {
    type: 'auto',
    ...(typeof row.disable_parallel_tool_use === 'boolean'
      ? { disable_parallel_tool_use: row.disable_parallel_tool_use }
      : {}),
  }
  // A per-turn tool choice must not rewrite the signed history or
  // change tool schemas, which can invalidate preserved thinking blocks.
  if (rule.preserveHistory) return out
  const forcedName = row.type === 'tool' && typeof row.name === 'string' ? row.name : undefined
  const instruction = forcedName
    ? `You must call the "${forcedName}" tool before responding.`
    : 'You must call at least one available tool before responding.'
  out.tools = withStrictClientTools(body.tools, forcedName)
  out.messages = appendForcedToolInstruction(body.messages, instruction)
  return out
}

/** Apply only model controls on relay paths that already manage their own system prompt. */
export function normalizeClaude56Controls(body: Record<string, unknown>): Record<string, unknown> {
  if (typeof body.model !== 'string' || !CLAUDE_56.test(body.model.trim())) return body
  return normalizeClaudeModelCompatibility(body, claudeCompatRule(body.model))
}

function hasIdentityPrefix(text: unknown): boolean {
  return typeof text === 'string' && IDENTITY_PREFIXES.some((prefix) => text.startsWith(prefix))
}

function isTextBlockWithIdentity(block: SystemBlock | undefined): boolean {
  return block?.type === 'text' && hasIdentityPrefix(block.text)
}

function isBillingHeaderBlock(block: SystemBlock | undefined): boolean {
  return (
    block?.type === 'text' &&
    typeof block.text === 'string' &&
    block.text.startsWith(BILLING_HEADER_PREFIX)
  )
}

/**
 * Anthropic silently rejects subscription OAuth tokens unless the system
 * prompt carries a Claude Code identity block. Returns the system in
 * block-array form (so a cache breakpoint can be attached) with the identity
 * guaranteed present. Claude Code traffic already includes it — possibly
 * after the billing-attribution block — and is passed through untouched.
 */
function normalizeSystem(system: unknown): SystemBlock[] {
  const identity: TextBlock = { type: 'text', text: CLAUDE_CODE_IDENTITY }
  if (system == null) return [identity]
  if (typeof system === 'string') {
    const text = normalizeDatelineText(system)
    return hasIdentityPrefix(text)
      ? [{ type: 'text', text }]
      : [identity, { type: 'text', text }]
  }
  if (Array.isArray(system)) {
    const blocks = (system as SystemBlock[]).map(normalizeSystemBlock)
    if (blocks.some(isTextBlockWithIdentity)) return blocks
    // Inject the identity, but never in front of a leading billing block —
    // it must stay at position 0 to be stripped upstream (see above).
    const insertAt = isBillingHeaderBlock(blocks[0]) ? 1 : 0
    return [...blocks.slice(0, insertAt), identity, ...blocks.slice(insertAt)]
  }
  return [identity]
}

/** True if any system block already carries a cache_control breakpoint. */
function systemHasCacheControl(system: SystemBlock[]): boolean {
  return system.some((block) => block != null && typeof block === 'object' && 'cache_control' in block)
}

/**
 * Attaches a cache breakpoint to the last stable system block. Render order is
 * tools → system → messages, so a breakpoint here caches tools+system together
 * — the stable prefix that repeats across requests and can be read back.
 * Billing-header blocks are skipped: their cch signature varies per request,
 * so a breakpoint there would never be read. Relying on top-level auto
 * cache_control instead places the only breakpoint on the volatile last
 * message, producing cache writes that are never read.
 *
 * The client's own tool/message breakpoints still constrain it: the total
 * must stay within the cap, and a 1h breakpoint may not follow a 5m one.
 */
const CLAUDE_CODE_COMPACT_PREAMBLE = 'CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.\n\n'

function contentHasCompactPrompt(content: unknown): boolean {
  if (typeof content === 'string') return content.startsWith(CLAUDE_CODE_COMPACT_PREAMBLE)
  if (Array.isArray(content)) {
    return content.some(block =>
      !!block && typeof block === 'object' && !Array.isArray(block) &&
      (block as Record<string, unknown>).type === 'text' &&
      typeof (block as Record<string, unknown>).text === 'string' &&
      ((block as Record<string, unknown>).text as string).startsWith(CLAUDE_CODE_COMPACT_PREAMBLE),
    )
  }
  return false
}

/**
 * Claude Code compaction requests summarize a conversation once and immediately
 * discard the old history, so writing their cache breakpoint at 5m avoids
 * paying 1h cache-write rates for throwaway context while still reading a 1h prefix.
 * Checks the last user message and any trailing system messages after it.
 */
export function isClaudeCodeCompactionRequest(body: Record<string, unknown>): boolean {
  if (!Array.isArray(body.messages)) return false
  let closing: unknown[] = []
  for (const raw of body.messages) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const msg = raw as Record<string, unknown>
    if (msg.role === 'user') {
      closing = [msg.content]
    } else if (msg.role === 'system' && closing.length > 0) {
      if (typeof msg.content === 'string' || Array.isArray(msg.content)) {
        closing.push(msg.content)
      }
    }
  }
  return closing.some(contentHasCompactPrompt)
}

function withSystemCacheBreakpoint(system: SystemBlock[], body: Record<string, unknown>): SystemBlock[] {
  const client = clientCacheBreakpoints(body)
  if (client.count >= MAX_CACHE_BREAKPOINTS) return system
  const cacheControl = client.messagesUseLongTtl && !isClaudeCodeCompactionRequest(body) ? LONG_CACHE_CONTROL : CACHE_CONTROL
  for (let i = system.length - 1; i >= 0; i--) {
    if (isBillingHeaderBlock(system[i])) continue
    return [
      ...system.slice(0, i),
      { ...system[i], cache_control: cacheControl },
      ...system.slice(i + 1),
    ]
  }
  return system
}

function cacheControlOf(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const cacheControl = (value as Record<string, unknown>).cache_control
  return cacheControl && typeof cacheControl === 'object' && !Array.isArray(cacheControl)
    ? cacheControl as Record<string, unknown>
    : null
}

/** Breakpoints the client set on tools and message blocks, including tool_result content. */
function clientCacheBreakpoints(body: Record<string, unknown>): { count: number; messagesUseLongTtl: boolean } {
  let count = 0
  if (Array.isArray(body.tools)) {
    for (const tool of body.tools) {
      if (cacheControlOf(tool) && ++count >= MAX_CACHE_BREAKPOINTS) {
        return { count, messagesUseLongTtl: false }
      }
    }
  }
  let messagesUseLongTtl = false
  const visit = (blocks: unknown): void => {
    if (!Array.isArray(blocks) || count >= MAX_CACHE_BREAKPOINTS) return
    for (const block of blocks) {
      const cacheControl = cacheControlOf(block)
      if (cacheControl) {
        count++
        if (cacheControl.ttl === '1h') messagesUseLongTtl = true
        if (count >= MAX_CACHE_BREAKPOINTS) return
      }
      if (block && typeof block === 'object') visit((block as Record<string, unknown>).content)
      if (count >= MAX_CACHE_BREAKPOINTS) return
    }
  }
  for (const message of Array.isArray(body.messages) ? body.messages : []) {
    if (message && typeof message === 'object') visit((message as Record<string, unknown>).content)
    if (count >= MAX_CACHE_BREAKPOINTS) break
  }
  return { count, messagesUseLongTtl }
}

/**
 * Normalises an incoming Messages-API body to what Anthropic accepts. Beyond
 * the system handling, the body is forwarded byte-faithfully: Claude Code's
 * billing-header cch signs the whole body, so gratuitous field rewrites would
 * invalidate it. (`context_management` used to be stripped here from the days
 * when the relay only sent the oauth beta; with context-management-2025-06-27
 * now in the beta set the field is accepted upstream.)
 */
export function normalizeClaudeMessagesBody(body: Record<string, unknown>): Record<string, unknown> {
  const rule = claudeCompatRule(body.model)
  const compatibleBody = normalizeClaudeModelCompatibility(body, rule)
  const out: Record<string, unknown> = { ...compatibleBody }
  const system = normalizeSystem(compatibleBody.system)
  // Cache the stable tools+system prefix so it can be READ across requests.
  // Skip when the client (e.g. real Claude Code) already manages its own
  // breakpoints, to avoid competing markers / exceeding the 4-breakpoint cap.
  out.system =
    compatibleBody.cache_control || systemHasCacheControl(system) ? system : withSystemCacheBreakpoint(system, compatibleBody)
  const messages = rule?.preserveHistory ? compatibleBody.messages : normalizeMessages(compatibleBody.messages)
  if (messages !== compatibleBody.messages) out.messages = messages
  return out
}

/**
 * Relays an OpenAI Chat Completions request to Anthropic by converting it to a
 * Messages request first. Always asks the upstream to stream so the response
 * can be translated event-by-event; non-stream clients get the stream
 * buffered back into one Chat Completion JSON.
 */
export function relayClaudeChatCompletions(
  accessToken: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const messagesBody = chatCompletionsToClaudeMessages({ ...body, stream: true })
  return relayClaudeMessages(accessToken, messagesBody)
}

/** Relays a /v1/messages request to Anthropic using a subscription OAuth token. */
export function relayClaudeMessages(
  accessToken: string,
  body: Record<string, unknown>,
  clientHeaders: IncomingHttpHeaders = {},
): Promise<Response> {
  // Native Claude Code requests already carry their prompt/cache layout.
  // Changing it can invalidate preserved thinking and server-side safeguards.
  // Recognize the attribution block too: classifier-only requests need not
  // contain the normal Claude Code identity prompt.
  const clientUserAgent = clientHeaders['user-agent']
  const passthrough = clientUserAgent?.startsWith('claude-cli/') ||
    Object.hasOwn(body, 'safeguards') ||
    (Array.isArray(body.system) && isBillingHeaderBlock(body.system[0]))
  const payload = passthrough ? normalizeClaude56Controls(sanitizePassthroughThirdPartyBilling(body)) : normalizeClaudeMessagesBody(body)
  const protocolHeaders = claudeProtocolHeaders(clientHeaders)
  const clientBeta = protocolHeaders['anthropic-beta']
  // Keep every client capability, including future flags. OAuth still needs
  // the relay's existing capabilities; append only those not already present.
  const suppliedBetas = new Set(clientBeta?.split(',').map(value => value.trim()))
  const missingBetas = ANTHROPIC_BETAS.filter(beta => !suppliedBetas.has(beta))
  const beta = clientBeta ? [clientBeta, ...missingBetas].join(',') : ANTHROPIC_BETA
  const outboundUserAgent = passthrough && clientUserAgent
    ? sanitizeClaudeOAuthUserAgent(clientUserAgent, USER_AGENT)
    : USER_AGENT
  return fetchWithConnectTimeout(ANTHROPIC_MESSAGES_URL, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${accessToken}`,
      'anthropic-version': ANTHROPIC_VERSION,
      ...protocolHeaders,
      'anthropic-beta': withoutConflictingToolsetBeta(beta, payload),
      'content-type': 'application/json',
      'user-agent': outboundUserAgent,
      accept: body.stream === true ? 'text/event-stream' : 'application/json',
      ...STAINLESS_HEADERS,
    },
    body: JSON.stringify(payload),
  })
}
