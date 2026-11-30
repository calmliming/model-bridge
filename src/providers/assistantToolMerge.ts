export interface ChatToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

export interface AssistantMergeMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content?: string | Array<Record<string, unknown>> | null
  reasoning_content?: string
  tool_calls?: ChatToolCall[]
  tool_call_id?: string
}

function isBlankContent(content: AssistantMergeMessage['content']): boolean {
  if (content == null) return true
  if (typeof content === 'string') return content.trim().length === 0
  return Array.isArray(content) && content.length === 0
}

function mergeContent(
  prev: AssistantMergeMessage['content'],
  next: AssistantMergeMessage['content'],
): AssistantMergeMessage['content'] {
  if (isBlankContent(next)) return prev
  if (isBlankContent(prev)) return next
  if (typeof prev === 'string' && typeof next === 'string') return `${prev}\n\n${next}`
  const prevParts = typeof prev === 'string' ? [{ type: 'text', text: prev }] : prev ?? []
  const nextParts = typeof next === 'string' ? [{ type: 'text', text: next }] : next ?? []
  return [...prevParts, ...nextParts]
}

function mergeReasoning(target: AssistantMergeMessage, pendingReasoning: string): void {
  if (!pendingReasoning) return
  if (!target.reasoning_content) {
    target.reasoning_content = pendingReasoning
  } else if (target.reasoning_content !== pendingReasoning) {
    target.reasoning_content = `${target.reasoning_content}\n\n${pendingReasoning}`
  }
}

/**
 * Merges a Responses `function_call` into an immediately preceding assistant
 * message (whether it already carries tool_calls or lead-in text) so all
 * parallel calls and commentary stay in one assistant turn before `role: 'tool'`.
 */
export function appendAssistantToolCall(
  out: AssistantMergeMessage[],
  toolCall: ChatToolCall,
  pendingReasoning: string,
): void {
  const last = out[out.length - 1]
  if (last && last.role === 'assistant') {
    last.tool_calls = last.tool_calls ? [...last.tool_calls, toolCall] : [toolCall]
    mergeReasoning(last, pendingReasoning)
    return
  }
  const msg: AssistantMergeMessage = { role: 'assistant', content: null, tool_calls: [toolCall] }
  if (pendingReasoning) msg.reasoning_content = pendingReasoning
  out.push(msg)
}

/**
 * Appends an assistant message, merging commentary that immediately follows
 * `tool_calls` back into that assistant message so subsequent `role: 'tool'`
 * outputs remain directly adjacent to their `tool_calls` turn.
 */
export function appendAssistantMessage(
  out: AssistantMergeMessage[],
  content: AssistantMergeMessage['content'],
  pendingReasoning: string,
): void {
  const last = out[out.length - 1]
  if (last && last.role === 'assistant' && last.tool_calls?.length) {
    last.content = mergeContent(last.content, content)
    mergeReasoning(last, pendingReasoning)
    return
  }
  const msg: AssistantMergeMessage = { role: 'assistant', content }
  if (pendingReasoning) msg.reasoning_content = pendingReasoning
  out.push(msg)
}
