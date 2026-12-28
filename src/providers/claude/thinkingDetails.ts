// Interoperate with signed Claude blocks on the Chat wire. Only the
// upstream validates a signature. A plain-text rationale is never replayed.
const PREFIX = 'anthropic-thinking-v1:'
const FORMAT = 'anthropic-claude-v1'
type Row = Record<string, unknown>
type Block = { type: 'thinking'; thinking: string; signature: string } |
  { type: 'redacted_thinking'; data: string; thinking: '' }
type Detail = { type: 'reasoning.encrypted'; format: string; data: string; index: number }

function row(value: unknown): Row | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Row : undefined
}

export function supportsSignedThinking(model: unknown): boolean {
  if (typeof model !== 'string') return false
  const id = model.trim().toLowerCase().replace(/^(?:anthropic\/|(?:us\.|eu\.|global\.|apac\.)?anthropic\.)/, '')
    .replace(/-(?:thinking|low|medium|high|xhigh|max)$/, '').replace(/[-@]\d{8}$/, '')
  return /^claude-(?:(?:sonnet|opus)-5[-.][56]|haiku-5[-.]5|(?:fable|mythos)-5[-.]2)$/.test(id)
}

function signedBlock(value: unknown): Block | undefined {
  const item = row(value)
  if (item?.type === 'thinking' && typeof item.signature === 'string' && item.signature.trim() &&
      typeof item.thinking === 'string') return { type: 'thinking', thinking: item.thinking, signature: item.signature }
  if (item?.type === 'redacted_thinking' && typeof item.data === 'string' && item.data.trim()) {
    return { type: 'redacted_thinking', thinking: '', data: item.data }
  }
}

function encode(block: Block, index: number): Detail {
  const data = PREFIX + Buffer.from(JSON.stringify(block)).toString('base64').replace(/=+$/, '')
  return { type: 'reasoning.encrypted', format: FORMAT, data, index }
}

export function thinkingDetails(model: string, content: unknown): Detail[] {
  if (!supportsSignedThinking(model) || !Array.isArray(content)) return []
  const details: Detail[] = []
  for (const item of content) {
    const block = signedBlock(item)
    if (block) details.push(encode(block, details.length))
  }
  return details
}

export function replayThinking(model: unknown, details: unknown): Row[] {
  if (!supportsSignedThinking(model) || !Array.isArray(details)) return []
  const blocks: Row[] = []
  for (const raw of details) {
    const item = row(raw)
    if (item?.format !== FORMAT || item.type !== 'reasoning.encrypted' ||
        typeof item.data !== 'string' || !item.data.startsWith(PREFIX)) continue
    const encoded = item.data.slice(PREFIX.length)
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) continue
    try {
      const block = signedBlock(JSON.parse(Buffer.from(encoded, 'base64').toString('utf8')))
      if (block?.type === 'thinking') blocks.push(block)
      if (block?.type === 'redacted_thinking') blocks.push({ type: block.type, data: block.data })
    } catch { /* Ignore malformed entries individually. */ }
  }
  return blocks
}

/** Only completed, signed blocks are eligible for subsequent turns. */
export function createThinkingCollector(model: string) {
  const enabled = supportsSignedThinking(model)
  const blocks = new Map<number, Row>()
  let next = 0
  return (raw: unknown): Detail | undefined => {
    if (!enabled) return
    const event = row(raw)
    if (!event || typeof event.index !== 'number') return
    const index = event.index
    if (event.type === 'content_block_start') {
      const block = row(event.content_block)
      if (block?.type === 'thinking' || block?.type === 'redacted_thinking') blocks.set(index, { ...block })
      return
    }
    const block = blocks.get(index)
    if (!block) return
    if (event.type === 'content_block_delta' && block.type === 'thinking') {
      const delta = row(event.delta)
      if (delta?.type === 'thinking_delta' && typeof delta.thinking === 'string') {
        block.thinking = String(block.thinking ?? '') + delta.thinking
      }
      if (delta?.type === 'signature_delta' && typeof delta.signature === 'string') {
        block.signature = String(block.signature ?? '') + delta.signature
      }
    }
    if (event.type !== 'content_block_stop') return
    blocks.delete(index)
    const complete = signedBlock(block)
    if (complete) return encode(complete, next++)
  }
}

export function withoutRejectedThinking(body: Row, error: Row | null): Row | undefined {
  if (!error || !supportsSignedThinking(body.model) || !Array.isArray(body.messages)) return
  const message = typeof error.message === 'string' ? error.message.toLowerCase() : ''
  const signatureError = error.code === 'thinking_signature_invalid' || error.code === 'invalid_thinking_signature' ||
    (/thinking/.test(message) && /signature/.test(message) && /invalid|mismatch|does not match|expired/.test(message))
  if (!signatureError) return
  let changed = false
  const messages = body.messages.map(item => {
    const message = row(item)
    if (message?.role !== 'assistant' || !replayThinking(body.model, message.reasoning_details).length) return item
    changed = true
    const { reasoning_details: _, ...keep } = message
    return keep
  })
  return changed ? { ...body, messages } : undefined
}
