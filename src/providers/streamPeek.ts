import { config } from '../config'
import { SseBudget, UpstreamResourceError } from '../http/bodyLimits'
import { withResponsesFrameType } from './openai/responseFields'
/**
 * Reads the start of an upstream SSE response before any byte reaches the
 * client, so an empty reply can still be retried on another attempt.
 *
 * Reading stops at the first event the verdict passes, at a retry verdict,
 * at stream end, or after `maxWaitMs` (so a slow first event never holds the
 * response headers past reverse-proxy idle timeouts). The returned response
 * replays every byte read so far followed by the rest of the stream, so the
 * normal streaming path sees exactly what the upstream sent.
 */

import type { ReadableStreamReadResult } from 'node:stream/web'

export type PeekVerdict = 'continue' | 'pass' | 'reasoning' | { retry: string; failureEvent?: unknown }

const REASONING_LOOKAHEAD_MS = 500

export interface PeekResult {
  response: Response
  /** Set when the stream ended (or was rejected) before any content. */
  retryReason: string | null
  /** Preserve an upstream terminal for provider-aware retry/cooldown policy. */
  failureEvent?: unknown
  /** True when the peek deadline expired before the upstream sent a single byte. */
  timedOutWithoutBytes?: boolean
  /** Transport failure during the pre-read, before any downstream bytes were committed. */
  readError?: unknown
}

function eventData(block: string): string | null {
  const lines = block.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart())
  return lines.length ? lines.join('\n') : null
}

/** Parses the JSON `data:` payloads of a complete SSE transcript. */
export function sseDataEvents(text: string): unknown[] {
  const events: unknown[] = []
  for (const block of text.replace(/\r\n/g, '\n').split('\n\n')) {
    const data = eventData(block)
    if (!data || data === '[DONE]') continue
    try {
      events.push(withResponsesFrameType(JSON.parse(data), block))
    } catch {
      // Malformed frames are reported by the normal response path.
    }
  }
  return events
}

export async function peekSseStart(
  upstream: Response,
  verdictFor: (event: unknown) => PeekVerdict,
  maxWaitMs: number,
  acceptJson = false,
): Promise<PeekResult> {
  if (!upstream.body) return { response: upstream, retryReason: null }
  const reader = upstream.body.getReader()
  const decoder = new TextDecoder()
  const chunks: Uint8Array[] = []
  let buffered = ''
  let bytes = 0
  const budget = new SseBudget()
  let bodyStarted = false
  let jsonBody = false
  let pending: Promise<ReadableStreamReadResult<Uint8Array>> | null = null
  let done = false
  let readError: unknown = null
  let verdict: PeekVerdict = 'continue'
  let deadline = Date.now() + maxWaitMs

  const inspect = (block: string): PeekVerdict => {
    const data = eventData(block)
    if (!data || data === '[DONE]') return 'continue'
    try {
      const verdict = verdictFor(withResponsesFrameType(JSON.parse(data), block))
      if (verdict !== 'reasoning') return verdict
      // Give an immediately following terminal time to arrive without delaying
      // legitimate reasoning updates for the entire initial peek.
      deadline = Math.min(deadline, Date.now() + REASONING_LOOKAHEAD_MS)
      return 'continue'
    } catch {
      // Unknown data is a replay boundary, not evidence of an empty answer.
      return 'pass'
    }
  }

  let timedOut = false
  while (verdict === 'continue' && !done && !readError) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      timedOut = true
      break
    }
    pending ??= reader.read()
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), remaining) })
    let result: ReadableStreamReadResult<Uint8Array> | null
    try {
      result = await Promise.race([pending, timeout])
    } catch (error) {
      readError = error
      break
    } finally {
      clearTimeout(timer)
    }
    if (!result) {
      timedOut = true
      break // Waited long enough; the pending read carries over.
    }
    pending = null
    if (result.done) {
      done = true
      break
    }
    chunks.push(result.value)
    const text = decoder.decode(result.value, { stream: true })
    if (acceptJson && !bodyStarted) {
      const first = text.trimStart()[0]
      bodyStarted = first !== undefined
      if (first === '{') {
        jsonBody = true
        verdict = 'pass'
        break
      }
    }
    bytes += result.value.byteLength
    if (bytes > config.STREAM_PEEK_MAX_BYTES) {
      void reader.cancel().catch(() => {})
      reader.releaseLock()
      throw new UpstreamResourceError('response_too_large', 'Upstream preread exceeds the configured limit.')
    }
    try { budget.feed(text) }
    catch (error) { void reader.cancel().catch(() => {}); reader.releaseLock(); throw error }
    // Normalize the joined text so a CRLF split across chunks is still found.
    buffered = (buffered + text).replace(/\r\n/g, '\n')
    const blocks = buffered.split('\n\n')
    buffered = blocks.pop() ?? ''
    for (const block of blocks) {
      verdict = inspect(block)
      if (verdict !== 'continue') break
    }
  }
  if (done && verdict === 'continue') {
    buffered = (buffered + decoder.decode()).replace(/\r\n/g, '\n')
    if (buffered.trim()) verdict = inspect(buffered)
  }

  const retryReason = typeof verdict === 'object'
    ? verdict.retry
    : done && verdict === 'continue' ? 'empty_stream' : null

  const replay = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk)
      if (readError) controller.error(readError)
      else if (done) controller.close()
    },
    async pull(controller) {
      try {
        const result = await (pending ?? reader.read())
        pending = null
        if (result.done) controller.close()
        else controller.enqueue(result.value)
      } catch (error) {
        controller.error(error)
      }
    },
    cancel(reason) {
      return reader.cancel(reason)
    },
  })
  const response = new Response(replay, { status: upstream.status, statusText: upstream.statusText, headers: upstream.headers })
  if (jsonBody) response.headers.set('content-type', 'application/json')
  return {
    response,
    retryReason,
    ...(readError ? { readError } : {}),
    ...(typeof verdict === 'object' && verdict.failureEvent !== undefined ? { failureEvent: verdict.failureEvent } : {}),
    ...(timedOut && chunks.length === 0 ? { timedOutWithoutBytes: true } : {}),
  }
}
