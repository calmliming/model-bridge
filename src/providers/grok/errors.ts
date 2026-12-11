import type { UpstreamErrorDetails } from '../../http/upstreamDiagnostics'

export const GROK_CONTEXT_WINDOW_HEADER = 'x-grok-context-window'

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function tokenCount(raw: string | null | undefined): number | null {
  if (!raw || !/^\d+$/.test(raw.trim())) return null
  const count = Number(raw)
  return Number.isSafeInteger(count) && count > 0 ? count : null
}

/** xAI uses invalid-argument for unrelated errors too. Require an explicit context-window signal. */
export function grokContextLengthError(text: string, headers: Headers): { error: UpstreamErrorDetails; window: number | null } | null {
  let payload: unknown
  try { payload = JSON.parse(text) } catch { payload = text }
  const root = object(payload)
  const detail = object(root?.error)
  const messages = [detail?.message, detail?.error, root?.error, root?.message, root?.detail, payload]
    .filter((value): value is string => typeof value === 'string')
  const tagged = messages.find(message => message.toLowerCase().includes('[input_too_large]'))
  const standardCode = detail?.code === 'context_length_exceeded' || root?.code === 'context_length_exceeded'
  if (tagged === undefined && !standardCode) return null

  const counts = /\((\d+)\s+tokens\s*>\s*(\d+)\s+tokens\)/i.exec(tagged ?? messages[0] ?? '')
  const actual = tokenCount(counts?.[1])
  const statedWindow = tokenCount(counts?.[2])
  const window = tokenCount(headers.get(GROK_CONTEXT_WINDOW_HEADER)) ?? statedWindow
  const suffix = actual != null && statedWindow != null ? ` (${actual} tokens > ${statedWindow} tokens)` : ''
  return { error: { type: 'invalid_request_error', code: 'context_length_exceeded',
    message: `The prompt is too long for this model's context window${suffix}.` }, window }
}
