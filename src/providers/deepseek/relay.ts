import { fetchWithConnectTimeout } from '../../http/upstream'

const DEEPSEEK_MESSAGES_URL = 'https://api.deepseek.com/anthropic/v1/messages'
const ANTHROPIC_VERSION = '2023-06-01'
// DeepSeek's Anthropic endpoint rejects empty thinking strings as missing in thinking mode.
const THINKING_PLACEHOLDER_BLOCK = Object.freeze({ type: 'thinking', thinking: ' ' })

function isDeepseekAnthropicThinkingEnabled(body: Record<string, unknown>): boolean {
  const thinking = body.thinking && typeof body.thinking === 'object' && !Array.isArray(body.thinking)
    ? body.thinking as Record<string, unknown>
    : null
  const thinkingType = typeof thinking?.type === 'string' ? thinking.type.trim().toLowerCase() : ''
  if (thinkingType === 'enabled' || thinkingType === 'adaptive') return true
  if (thinkingType === 'disabled') return false
  const outputConfig = body.output_config && typeof body.output_config === 'object' && !Array.isArray(body.output_config)
    ? body.output_config as Record<string, unknown>
    : null
  const effort = typeof outputConfig?.effort === 'string' ? outputConfig.effort.trim().toLowerCase() : ''
  return effort !== 'none'
}

/**
 * DeepSeek's Anthropic endpoint requires assistant tool-use turns in thinking mode
 * to carry a thinking block; otherwise continuation requests fail with 400 when
 * tool-call ID recovery misses. Prepend a single-space placeholder thinking block
 * to assistant messages with tool_use that lack thinking/redacted_thinking.
 */
export function ensureDeepseekAnthropicThinkingBlocks(body: Record<string, unknown>): Record<string, unknown> {
  if (!isDeepseekAnthropicThinkingEnabled(body) || !Array.isArray(body.messages)) return body
  let changed = false
  const messages = body.messages.map(raw => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw
    const msg = raw as Record<string, unknown>
    if (typeof msg.role !== 'string' || msg.role.trim() !== 'assistant' || !Array.isArray(msg.content)) return raw
    let hasToolUse = false
    let hasThinking = false
    for (const block of msg.content) {
      if (!block || typeof block !== 'object' || Array.isArray(block)) continue
      const type = (block as Record<string, unknown>).type
      if (type === 'tool_use') hasToolUse = true
      else if (type === 'thinking' || type === 'redacted_thinking') hasThinking = true
    }
    if (!hasToolUse || hasThinking) return raw
    changed = true
    return { ...msg, content: [THINKING_PLACEHOLDER_BLOCK, ...msg.content] }
  })
  return changed ? { ...body, messages } : body
}

// DashScope/Bailian rejects temperature >= 2 (misleading "'temperature' must be Float")
// and negative values; clamping into [0, 1.99] avoids 400s with negligible sampling impact.
const DEEPSEEK_MAX_TEMPERATURE = 1.99

export function clampDeepseekTemperature(body: Record<string, unknown>): Record<string, unknown> {
  const temp = body.temperature
  if (typeof temp !== 'number' || !Number.isFinite(temp)) return body
  const clamped = temp < 0 ? 0 : temp >= 2 ? DEEPSEEK_MAX_TEMPERATURE : temp
  return clamped === temp ? body : { ...body, temperature: clamped }
}

/** Relays a /v1/messages request to DeepSeek using its Anthropic-compatible endpoint. */
export function relayDeepseekMessages(
  apiKey: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const prepared = clampDeepseekTemperature(ensureDeepseekAnthropicThinkingBlocks(body))
  return fetchWithConnectTimeout(DEEPSEEK_MESSAGES_URL, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${apiKey}`,
      'anthropic-version': ANTHROPIC_VERSION,
      'content-type': 'application/json',
      accept: prepared.stream === true ? 'text/event-stream' : 'application/json',
    },
    body: JSON.stringify(prepared),
  })
}
