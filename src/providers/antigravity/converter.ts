import { neutralizeSystemIdentity, neutralizeSystemInstruction } from './identity'
import { sanitizeGeminiBody } from '../gemini/relay'
import { object } from './client'
import { antigravityThinking } from './thinking'

export class AntigravityRequestError extends Error {
  readonly statusCode = 400
  readonly code = 'invalid_antigravity_request'
}

function blocks(value: unknown): Record<string, unknown>[] {
  if (typeof value === 'string') return [{ type: 'text', text: value }]
  if (!Array.isArray(value)) throw new AntigravityRequestError('Messages content must be text or an array of blocks')
  return value.map(block => {
    const item = object(block)
    if (!item) throw new AntigravityRequestError('Invalid message content block')
    return item
  })
}

function media(block: Record<string, unknown>): Record<string, unknown> {
  const source = object(block.source)
  if (source?.type !== 'base64' || typeof source.data !== 'string' || typeof source.media_type !== 'string') {
    throw new AntigravityRequestError('Antigravity Messages supports base64 image/document sources; use native Gemini for other media formats')
  }
  return { inlineData: { mimeType: source.media_type, data: source.data } }
}

const CLAUDE_BILLING_HEADER_LINE = /^x-anthropic-billing-header:\s*[^\r\n]*(?:\r?\n)?/

function stripClaudeBillingHeaderLine(text: string): string {
  return text.replace(CLAUDE_BILLING_HEADER_LINE, '')
}

function systemText(value: unknown, stripBillingHeader = false): string[] {
  return blocks(value).map(block => {
    if (block.type !== 'text' || typeof block.text !== 'string') throw new AntigravityRequestError('System instructions must be text')
    return stripBillingHeader ? stripClaudeBillingHeaderLine(block.text) : block.text
  }).filter(text => text.trim().length > 0)
}

/** Translate Messages to Gemini without altering tool arguments or signed history. */
export function messagesToGemini(body: Record<string, unknown>, model: string): Record<string, unknown> {
  if (!Array.isArray(body.messages)) throw new AntigravityRequestError('messages must be an array')
  const names = new Map<string, string>()
  const contents: Array<{ role: 'user' | 'model'; parts: Record<string, unknown>[] }> = []
  const stripBillingHeader = model.trim().toLowerCase().startsWith('gemini-')
  const system = body.system == null ? [] : systemText(body.system, stripBillingHeader)
  let seenModel = false
  let pendingNotices: Array<{ text: string }> = []
  for (let msgIdx = 0; msgIdx < body.messages.length; msgIdx++) {
    const raw = body.messages[msgIdx]
    const message = object(raw)
    if (message?.role === 'system') {
      const texts = systemText(message.content, stripBillingHeader).map(text => text.trim()).filter(Boolean)
      if (!seenModel) system.push(...texts)
      else {
        const notices = texts.map(text => ({ text: `<system-reminder>\n${text}\n</system-reminder>` }))
        const previous = contents.at(-1)
        if (previous?.role === 'user') previous.parts.push(...notices)
        else pendingNotices.push(...notices)
      }
      continue
    }
    if (!message || (message.role !== 'user' && message.role !== 'assistant')) throw new AntigravityRequestError('Unsupported Messages role')
    if (message.role === 'assistant') {
      seenModel = true
      if (pendingNotices.length) contents.push({ role: 'user', parts: pendingNotices })
      pendingNotices = []
    }
    const parts: Record<string, unknown>[] = []
    const toolResults: Record<string, unknown>[] = []
    const toolMedia: Record<string, unknown>[] = []
    const trailingAfterToolResult: Record<string, unknown>[] = []
    let sawToolResult = false
    const isFinalUserMessage = message.role === 'user' && msgIdx === body.messages.length - 1
    for (const block of blocks(message.content)) {
      switch (block.type) {
        case 'text':
          if (typeof block.text !== 'string') throw new AntigravityRequestError('Text blocks require text')
          if (isFinalUserMessage && sawToolResult) trailingAfterToolResult.push({ text: block.text })
          else parts.push({ text: block.text })
          break
        case 'thinking':
          if (typeof block.signature !== 'string' || !block.signature) throw new AntigravityRequestError('Thinking history requires its original Antigravity signature; start a new conversation when switching providers')
          parts.push({ text: typeof block.thinking === 'string' ? block.thinking : '', thought: true, thoughtSignature: block.signature })
          break
        case 'image': case 'document':
          if (isFinalUserMessage && sawToolResult) trailingAfterToolResult.push(media(block))
          else parts.push(media(block))
          break
        case 'tool_use': {
          if (typeof block.id !== 'string' || typeof block.name !== 'string' || !object(block.input)) throw new AntigravityRequestError('Tool calls require id, name and object input')
          names.set(block.id, block.name)
          parts.push({ functionCall: { id: block.id, name: block.name, args: block.input },
            ...(typeof block.signature === 'string' ? { thoughtSignature: block.signature } : {}) })
          break
        }
        case 'tool_result': {
          const id = typeof block.tool_use_id === 'string' ? block.tool_use_id : ''
          const name = names.get(id)
          if (!name) throw new AntigravityRequestError('Tool result has no matching tool call in the supplied history')
          const attachments: Record<string, unknown>[] = []
          let content = block.content ?? ''
          if (Array.isArray(content)) {
            content = content.map(raw => {
              const item = object(raw)
              if (item?.type === 'text' && typeof item.text === 'string') return item.text
              if (item && (item.type === 'image' || item.type === 'document')) {
                attachments.push(media(item))
                return '[media attached]'
              }
              throw new AntigravityRequestError('Unsupported tool result content block')
            }).join('\n')
          }
          const response = block.is_error === true ? { error: content } : { result: content }
          sawToolResult = true
          toolResults.push({ functionResponse: { id, name, response } })
          toolMedia.push(...attachments)
          break
        }
        default:
          throw new AntigravityRequestError(`Unsupported Messages block type: ${String(block.type).slice(0, 60)}`)
      }
    }
    // Antigravity requires parallel function responses to stay contiguous:
    // interleaved notices and tool attachments must follow all tool results.
    const orderedParts = [...toolResults, ...pendingNotices, ...parts, ...toolMedia]
    pendingNotices = []
    if (orderedParts.length) contents.push({ role: message.role === 'assistant' ? 'model' : 'user', parts: orderedParts })
    // Gemini/Antigravity rejects trailing user text/media blocks merged into
    // the final functionResponse turn ("Requests ending with a model turn are
    // not supported."). Emit them as a separate final user turn.
    if (trailingAfterToolResult.length) {
      contents.push({ role: 'user', parts: trailingAfterToolResult })
    }
  }
  if (pendingNotices.length) contents.push({ role: 'user', parts: pendingNotices })
  const result: Record<string, unknown> = { contents }
  if (system.length) result.systemInstruction = { role: 'user', parts: system.map(text => ({ text: neutralizeSystemIdentity(text) })) }
  const generationConfig: Record<string, unknown> = {}
  for (const [from, to] of [['temperature', 'temperature'], ['top_p', 'topP'], ['top_k', 'topK'], ['stop_sequences', 'stopSequences']] as const) {
    if (body[from] !== undefined) generationConfig[to] = body[from]
  }
  const requested = typeof body.max_tokens === 'number' && Number.isFinite(body.max_tokens) && body.max_tokens > 0 ? Math.trunc(body.max_tokens) : 4096
  generationConfig.maxOutputTokens = Math.min(requested, 64000)
  const thinking = antigravityThinking(body, model)
  if (thinking.config) {
    generationConfig.thinkingConfig = thinking.config
    if (typeof thinking.config.thinkingBudget === 'number' && thinking.config.thinkingBudget >= 0) {
      generationConfig.maxOutputTokens = Math.min(64000, Math.max(requested, thinking.config.thinkingBudget + 1))
    }
  }
  result.generationConfig = generationConfig
  const declarations: Record<string, unknown>[] = []
  let search = false
  for (const raw of Array.isArray(body.tools) ? body.tools : []) {
    const tool = object(raw)
    if (!tool || typeof tool.name !== 'string') throw new AntigravityRequestError('Invalid tool definition')
    if (typeof tool.type === 'string' && tool.type.startsWith('web_search')) { search = true; continue }
    if (tool.type && tool.type !== 'custom') throw new AntigravityRequestError('This server-side tool is not supported by the Antigravity adapter')
    declarations.push({ name: tool.name, ...(typeof tool.description === 'string' ? { description: tool.description } : {}),
      parameters: tool.input_schema ?? { type: 'object', properties: {} } })
  }
  if (search && declarations.length) throw new AntigravityRequestError('Antigravity does not support mixing built-in web search with function tools; use one tool mode per request')
  if (search && !model.startsWith('gemini-')) throw new AntigravityRequestError('Built-in web search requires a Gemini model; the gateway does not silently change the requested model')
  if (declarations.length) result.tools = [{ functionDeclarations: declarations }]
  if (search) result.tools = [{ googleSearch: {} }]
  const choice = object(body.tool_choice)
  const mode = choice?.type === 'none' ? 'NONE' : choice?.type === 'any' || choice?.type === 'tool' ? 'ANY' : 'VALIDATED'
  if (choice?.type === 'tool' && typeof choice.name !== 'string') throw new AntigravityRequestError('Named tool choice requires a tool name')
  result.toolConfig = { functionCallingConfig: { mode, ...(choice?.type === 'tool' ? { allowedFunctionNames: [choice.name] } : {}) } }
  return { ...sanitizeGeminiBody(result, model), stream: body.stream === true, ...(body.metadata ? { metadata: body.metadata } : {}) }
}

// Some clients omit tool IDs when replaying Gemini history. Pair only within
// the latest model turn. Copy edited nodes so retrying the same input is stable.
function pairToolHistory(contents: unknown[]): unknown[] {
  const callIds = new Set<string>()
  const resultIds = new Set<string>()
  const idOf = (part: Record<string, unknown> | null) =>
    typeof part?.id === 'string' && part.id.trim() ? part.id : undefined
  let needsPairing = false
  for (const raw of contents) {
    const parts = object(raw)?.parts
    if (!Array.isArray(parts)) continue
    for (const part of parts) {
      const call = object(part?.functionCall)
      const result = object(part?.functionResponse)
      if (!call && !result) continue
      const id = idOf(call ?? result)
      if (id) (call ? callIds : resultIds).add(id)
      else needsPairing = true
    }
  }
  if (!needsPairing) return contents
  // Reserve all explicit pairs before consuming anonymous replies in order.
  // A reply can arrive before another reply with an explicit matching ID.
  const pending = new Map<string, Record<string, unknown>[]>()
  return contents.map((raw, turn) => {
    const content = object(raw)
    if (!content) return raw
    if (content.role === 'model') pending.clear()
    if (!Array.isArray(content.parts)) return raw
    const parts = content.parts.map((part, pos) => {
      const call = object(part?.functionCall)
      if (call && typeof call.name === 'string') {
        const original = idOf(call)
        if (original && resultIds.has(original)) return part
        const queue = pending.get(call.name) ?? []
        pending.set(call.name, queue)
        if (original) { queue.push(call); return part }
        let id = `call_${turn}_${pos}`
        while (callIds.has(id) || resultIds.has(id)) id += '_'
        const copy = { ...call, id }
        queue.push(copy)
        return { ...part, functionCall: copy }
      }
      const response = object(part?.functionResponse)
      if (!response || typeof response.name !== 'string') return part
      const queue = pending.get(response.name)
      if (!queue?.length) return part
      const existing = idOf(response)
      if (existing) {
        if (callIds.has(existing)) return part
        // Only a generated call can adopt an ID provided by the response.
        const index = queue.findIndex(item => !callIds.has(String(item.id)))
        if (index >= 0) queue.splice(index, 1)[0]!.id = existing
        return part
      }
      return { ...part, functionResponse: { ...response, id: queue.shift()!.id } }
    })
    return { ...content, parts }
  })
}

export function prepareAntigravityGemini(body: Record<string, unknown>, model: string): Record<string, unknown> {
  if (body.systemInstruction !== undefined) body = { ...body, systemInstruction: neutralizeSystemInstruction(body.systemInstruction) }
  const cleaned = { ...sanitizeGeminiBody(body, model) }
  if (Array.isArray(cleaned.contents)) cleaned.contents = pairToolHistory(cleaned.contents)
  const tools = Array.isArray(cleaned.tools) ? cleaned.tools.map(object) : []
  if (tools.some(tool => Array.isArray(tool?.functionDeclarations) && tool.functionDeclarations.length)
    && tools.some(tool => tool?.googleSearch || tool?.googleSearchRetrieval || tool?.codeExecution)) {
    throw new AntigravityRequestError('Antigravity cannot mix built-in tools and function declarations in one request')
  }
  const generationKey = cleaned.generation_config && !cleaned.generationConfig ? 'generation_config' : 'generationConfig'
  const generation = object(cleaned[generationKey])
  const thinking = antigravityThinking(body, model)
  if (thinking.config) {
    const next = { ...generation, thinkingConfig: thinking.config }
    delete (next as Record<string, unknown>).thinking_config
    cleaned[generationKey] = next
  }
  if (generation && typeof generation.maxOutputTokens === 'number' && generation.maxOutputTokens > 64000) {
    cleaned[generationKey] = { ...object(cleaned[generationKey]), maxOutputTokens: 64000 }
  }
  const toolConfig = object(cleaned.toolConfig) ?? {}
  return { ...cleaned, toolConfig: { ...toolConfig, functionCallingConfig: object(toolConfig.functionCallingConfig) ?? { mode: 'VALIDATED' } } }
}
