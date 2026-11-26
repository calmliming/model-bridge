/**
 * Lightweight local estimator for the Responses input_tokens preflight API.
 *
 * This intentionally does not claim tokenizer-level accuracy. The endpoint is
 * useful for clients that need a bounded estimate before sending a request;
 * final billing still comes from the upstream usage event.
 */

const MAX_ESTIMATE = 10_000_000
const UNICODE_WHITESPACE = /\s/u

function isWhitespaceCode(code: number, value: string, index: number): boolean {
  if (code === 0x20 || (code >= 0x09 && code <= 0x0d)) return true
  if (code < 0x80) return false
  return UNICODE_WHITESPACE.test(value[index]!)
}

function estimateText(value: string, budget: number): number {
  if (budget <= 0 || value.length === 0) return 0
  // Every 4 UTF-16 code units produce at least 1 token (ASCII = 1 per 4,
  // surrogate pairs = 1 per 2, whitespace/CJK = 1 per 1), so a string of
  // length >= budget * 4 is guaranteed to saturate the remaining budget.
  if (value.length >= budget * 4) return budget
  let asciiRun = 0
  let tokens = 0

  const flushAscii = () => {
    if (asciiRun > 0) {
      tokens += Math.ceil(asciiRun / 4)
      asciiRun = 0
    }
  }

  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const low = value.charCodeAt(i + 1)
      if (low >= 0xdc00 && low <= 0xdfff) {
        i++
        flushAscii()
        tokens += 1
        if (tokens >= budget) return budget
        continue
      }
    }
    if (code >= 0x2e80) {
      flushAscii()
      tokens += 1
      if (tokens >= budget) return budget
    } else if (isWhitespaceCode(code, value, i)) {
      flushAscii()
      tokens += 1
      if (tokens >= budget) return budget
    } else {
      asciiRun += 1
      if (asciiRun >= 4 && tokens + Math.ceil(asciiRun / 4) >= budget) return budget
    }
  }
  flushAscii()
  return Math.min(budget, tokens)
}

function estimateValue(value: unknown, seen: Set<object>, budget: number): number {
  if (budget <= 0) return 0
  if (typeof value === 'string') return estimateText(value, budget)
  if (typeof value === 'number' || typeof value === 'boolean' || value == null) {
    return value == null ? 0 : 1
  }
  if (typeof value !== 'object') return 0
  if (seen.has(value)) return 0
  seen.add(value)

  let total = 1 // JSON structure contributes a small, stable framing cost.
  if (Array.isArray(value)) {
    for (const item of value) {
      if (total >= budget) { total = budget; break }
      total += estimateValue(item, seen, budget - total)
    }
  } else {
    for (const [key, item] of Object.entries(value)) {
      if (total >= budget) { total = budget; break }
      total += estimateText(key, budget - total)
      if (total >= budget) { total = budget; break }
      total += estimateValue(item, seen, budget - total)
    }
  }
  seen.delete(value)
  return Math.min(budget, total)
}

/** Estimates the input portion of a Responses API request in tokens. */
export function estimateResponsesInputTokens(body: Record<string, unknown>): number {
  const input = { ...body }
  // `model` identifies the route and is not part of the prompt token budget.
  delete input.model
  const estimate = estimateValue(input, new Set(), MAX_ESTIMATE)
  return Math.min(MAX_ESTIMATE, Math.max(0, Math.trunc(estimate)))
}
