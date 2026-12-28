import { randomUUID } from 'node:crypto'
import { ProviderRequestError } from '../requestError'
import { readResponsesSse } from '../openai/sse'
import { sseDataEvents } from '../streamPeek'

type Row = Record<string, unknown>
const row = (value: unknown): Row | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Row : undefined
const text = (value: unknown) => typeof value === 'string' ? value.trim() : ''
const message = (content: string) => ({ type: 'message', role: 'user', content: [{ type: 'input_text', text: content }] })
const trigger = (item: unknown) => row(item)?.type === 'compaction_trigger'
const isCompact = (item: unknown) => ['compaction', 'compaction_summary'].includes(text(row(item)?.type))

export function hasCompactionTrigger(input: unknown): boolean {
  return Array.isArray(input) ? input.some(trigger) : trigger(input)
}

function joinParts(value: unknown): string {
  return Array.isArray(value) ? value.map(part => text(row(part)?.text)).filter(Boolean).join('\n') : text(value)
}

/** Convert a previously returned compact item back into Grok's native history. */
export function restoreGrokHistory(input: unknown): unknown {
  if (!Array.isArray(input) && !isCompact(input)) return input
  const items = Array.isArray(input) ? input : [input]
  if (!items.some(isCompact)) return input
  const history: unknown[] = []
  for (const raw of items) {
    const item = row(raw)
    if (!item || !isCompact(item)) { history.push(raw); continue }
    const blob = text(item.encrypted_content)
    const summary = joinParts(item.summary)
    if (!blob && !summary) throw new ProviderRequestError('invalid_compaction', 'Compaction history has no usable content.')
    if (blob) history.push({ type: 'reasoning', summary: [], encrypted_content: blob })
    if (summary) history.push(message(`<conversation_summary>\n${summary}\n</conversation_summary>`))
  }
  return history
}

const summaryRequest = 'Summarize the conversation for the next turn. Preserve the user’s goal, constraints, decisions, completed work, unresolved issues and next steps. Do not use tools. Return only a <summary>...</summary> block.'

export function grokCompactBody(body: Row): Row {
  const input = body.input
  if (input != null && typeof input !== 'string' && !Array.isArray(input) && !row(input)) {
    throw new ProviderRequestError('invalid_compaction', 'Compaction input must be text, an item, or an array.')
  }
  const history = Array.isArray(input) ? input : input == null ? [] : [typeof input === 'string' ? message(input) : input]
  const out: Row = { ...body, input: [...history.filter(item => !trigger(item)), message(summaryRequest)],
    stream: false, store: false, include: ['reasoning.encrypted_content'] }
  for (const field of ['stream_options', 'prompt_cache_key', 'context_management', 'parallel_tool_calls']) delete out[field]
  if (Array.isArray(out.tools)) out.tools = out.tools.filter(tool => row(tool)?.type === 'function')
  if (Array.isArray(out.tools) && out.tools.length) out.tool_choice = 'none'
  else { delete out.tools; delete out.tool_choice }
  return out
}

function compactResult(source: Row, model: string, extraItems: Row[]) {
  const output: unknown[] = Array.isArray(source.output) && source.output.length ? source.output : extraItems
  const parts: string[] = []
  let blob = ''
  for (const raw of output) {
    const item = row(raw)
    if (!item) continue
    if (item.type === 'reasoning' && text(item.encrypted_content)) blob = text(item.encrypted_content)
    if (item.type === 'message') parts.push(joinParts(item.content))
  }
  const response: Row = { id: text(source.id) || `resp_${randomUUID().replaceAll('-', '')}`, object: 'response',
    created_at: source.created_at ?? Math.floor(Date.now() / 1000), model,
    usage: source.usage, service_tier: source.service_tier }
  if (!blob || (source.status && source.status !== 'completed') || source.error) {
    return { ...response, status: 'failed', output: [], error: { type: 'upstream_error', code: 'invalid_compaction',
      message: 'Grok did not return a completed compaction result.' } }
  }
  const summary = parts.filter(Boolean).join('\n') || text(source.output_text)
  const item = { id: `cmp_${randomUUID().replaceAll('-', '')}`, type: 'compaction', status: 'completed',
    encrypted_content: blob, ...(summary ? { summary: [{ type: 'summary_text', text: summary }] } : {}) }
  return { ...response, status: 'completed', output: [item] }
}

/** Buffer only the compact turn. Never emit a partial model answer as a summary. */
export async function grokCompactResponse(upstream: Response, model: string, stream: boolean) {
  const raw = await readResponsesSse(upstream)
  let source: Row = {}
  const done: Row[] = []
  if (raw.trimStart().startsWith('{')) {
    try {
      const payload = row(JSON.parse(raw))
      source = row(payload?.response) ?? payload ?? {}
    } catch { /* Handled as an invalid summary below. */ }
  } else {
    for (const rawEvent of sseDataEvents(raw)) {
      const event = row(rawEvent)
      if (event?.type === 'response.output_item.done' && row(event.item)) done.push(row(event.item)!)
      if (event?.type === 'response.completed' || event?.type === 'response.done') {
        source = row(event.response) ?? {}
        break
      }
      if (event?.type === 'response.failed' || event?.type === 'response.incomplete' || event?.type === 'error') {
        source = { ...row(event.response), status: 'failed' }
        break
      }
    }
    if (!Object.keys(source).length) source.status = 'failed'
  }
  const payload = compactResult(source, model, done)
  const headers = new Headers(upstream.headers)
  for (const key of ['content-length', 'content-encoding', 'transfer-encoding']) headers.delete(key)
  headers.set('content-type', stream ? 'text/event-stream' : 'application/json')
  const upstreamModel = text(source.model) || null
  if (!stream) return { upstreamModel,
    response: Response.json(payload, { status: payload.status === 'completed' ? 200 : 502, headers }) }
  const frame = (type: string, sequence_number: number, data: Row) =>
    `event: ${type}\ndata: ${JSON.stringify({ type, sequence_number, ...data })}\n\n`
  const response = new Response(payload.status === 'completed'
    ? frame('response.output_item.done', 0, { output_index: 0, item: payload.output[0] }) +
      frame('response.completed', 1, { response: payload })
    : frame('response.failed', 0, { response: payload }), { headers })
  return { response, upstreamModel }
}
