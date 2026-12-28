import { withoutRelayReasoningItems } from '../chatResponsesStream'

type Row = Record<string, unknown>
const record = (v: unknown): Row | null => v && typeof v === 'object' && !Array.isArray(v) ? v as Row : null
const present = (v: unknown) => v != null && (typeof v === 'string' ? !!v.trim() : !Array.isArray(v) || v.length > 0)
const references = new Set(['file_id', 'file_ids', 'container_id', 'vector_store_ids', 'encrypted_content'])

function requiresAccount(value: unknown, depth = 0): boolean {
  if (depth > 64) return true
  if (Array.isArray(value)) return value.some(item => requiresAccount(item, depth + 1))
  const item = record(value)
  if (!item) return false
  if (item.type === 'item_reference' || (typeof item.container === 'string' && item.container.trim())) return true
  return Object.entries(item).some(([key, child]) => {
    if (references.has(key) && present(child)) return true
    // A schema property called file_id does not reference a file.
    if (key === 'parameters' && item.type === 'function') return false
    return requiresAccount(child, depth + 1)
  })
}

/** Retry only an explicit account-bound-history rejection with a self-contained turn. */
export function selfContainedHistory(body: Row, error: Row | null): Row | undefined {
  if (typeof error?.message !== 'string' ||
      !/^this request contains account-bound history or file references\b/i.test(error.message.trim()) ||
      present(body.previous_response_id) || present(body.conversation) || requiresAccount(body.tools)) return
  const input = withoutRelayReasoningItems(body.input)
  if (!Array.isArray(input)) return
  const kept: unknown[] = []
  let removed = false
  const calls = new Set<string>()
  for (const raw of input) {
    const item = record(raw)
    if (!item) { kept.push(raw); continue }
    const type = item.type
    if ((type === 'reasoning' || type === 'compaction' || type === 'compaction_summary') &&
        typeof item.encrypted_content === 'string' && item.encrypted_content.trim()) {
      removed = true
      continue
    }
    if (type === 'function_call' || type === 'custom_tool_call') {
      if (typeof item.call_id === 'string') calls.add(item.call_id)
    }
    if ((type === 'function_call_output' || type === 'custom_tool_call_output') &&
        (typeof item.call_id !== 'string' || !calls.has(item.call_id))) return
    if (type == null || ['message', 'function_call', 'function_call_output', 'custom_tool_call', 'custom_tool_call_output'].includes(String(type))) {
      const { id: _, ...local } = item
      kept.push(local)
    } else kept.push(item)
  }
  if (!removed || requiresAccount(kept) || !kept.some(value => {
    const r = record(value)
    if (typeof value === 'string') return !!value.trim()
    if (!r) return false
    if (r.type === 'function_call_output' || r.type === 'custom_tool_call_output') return present(r.output)
    return (r.type === 'message' || r.type == null) && present(r.content)
  })) return
  return { ...body, input: kept }
}
