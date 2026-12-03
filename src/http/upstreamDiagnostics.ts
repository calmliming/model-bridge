import type { ServerResponse } from 'node:http'

const REQUEST_ID_HEADERS = ['x-request-id', 'request-id', 'x-amzn-requestid', 'x-goog-request-id', 'x-correlation-id']

export function upstreamRequestId(headers: Headers, customHeader?: unknown): string | null {
  const names = typeof customHeader === 'string' && isRequestIdHeader(customHeader)
    ? [customHeader, ...REQUEST_ID_HEADERS] : REQUEST_ID_HEADERS
  for (const name of names) {
    const value = headers.get(name)?.trim()
    if (value && /^[\w.:/-]{1,200}$/.test(value)) return value
  }
  return null
}

export function isRequestIdHeader(value: string): boolean {
  return /^[a-z0-9][a-z0-9-]{0,99}$/i.test(value)
    && !/^(authorization|proxy-authorization|cookie|set-cookie|authentication-info)$/i.test(value)
}

/** Keep useful error text without persisting URLs, bearer tokens, or API keys. */
export function redactUpstreamError(message: string): string {
  return message
    .replace(/https?:\/\/[^\s"'<>)\]]+/gi, '[redacted-url]')
    .replace(/\bBearer\s+[^\s"',;]+/gi, 'Bearer [redacted]')
    .replace(/\b(?:sk|mb)-[a-zA-Z0-9_-]{8,}/g, '[redacted-key]')
    .slice(0, 2_000)
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

export interface UpstreamErrorDetails {
  code: string
  message: string
  type?: string
  param?: string | null
}

function errorField(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value !== 'string') return undefined
  const field = value.trim()
  if (!field || Buffer.byteLength(field) > 256 || /[\u0000-\u001f\u007f]/.test(field)) return undefined
  return redactUpstreamError(field)
}

/** Extract only the public fields when translating an upstream error into another protocol. */
export function normalizeUpstreamError(raw: unknown, fallbackCode: string, fallbackMessage: string): UpstreamErrorDetails {
  const upstream = record(raw)
  const type = errorField(upstream?.type)
  const param = upstream?.param === null ? null : errorField(upstream?.param)
  const error: UpstreamErrorDetails = {
    code: errorField(upstream?.code) ?? type ?? fallbackCode,
    message: typeof upstream?.message === 'string' && upstream.message.trim() ? upstream.message : fallbackMessage,
  }
  if (type !== undefined) error.type = type
  if (param !== undefined) error.param = param
  return error
}

export function streamFailureDetails(event: unknown): { code: string; message: string } | null {
  const root = record(event)
  if (!root) return null
  const response = record(root.response)
  const error = record(response?.error) ?? record(root.error)
  if (!error && root.type !== 'response.failed' && root.type !== 'response.incomplete' && root.type !== 'error') return null
  const reason = record(response?.incomplete_details)?.reason
  const rawCode = error?.code ?? error?.type ?? reason ?? root.type
  const code = typeof rawCode === 'string' ? rawCode.trim().slice(0, 200) : 'upstream_stream_failed'
  const message = typeof error?.message === 'string' ? error.message : `Upstream response ended with ${code}.`
  return { code, message: redactUpstreamError(message) }
}

/** A known recovery time becomes a bounded whole-second downstream hint. */
export function setRetryAfterUntil(raw: ServerResponse, resetAt: number | null): void {
  if (resetAt == null || !Number.isFinite(resetAt)) return
  const seconds = Math.ceil((resetAt - Date.now()) / 1000)
  if (seconds > 0) raw.setHeader('Retry-After', String(Math.min(seconds, 300)))
}

/** Node fetch wraps established-socket resets in TypeError.cause. A dial or timeout is a different failure. */
export function isUpstreamConnectionReset(error: unknown): boolean {
  let reset = false
  const seen = new Set<unknown>()
  while (error instanceof Error && !seen.has(error)) {
    seen.add(error)
    const cause = error as NodeJS.ErrnoException & { socket?: { bytesWritten?: number } }
    if (cause.name === 'AbortError' || cause.name === 'TimeoutError' || cause.syscall === 'connect' ||
        /timeout|timed out|cancell?ed|deadline exceeded|before secure TLS connection|dial tcp|proxyconnect|proxy connection|connect ECONN|ENOTFOUND|EAI_AGAIN/i.test(cause.message) ||
        /TIMEOUT|ABORT|CANCELLED|CANCELED|ECONNREFUSED/.test(cause.code ?? '')) return false
    if (cause.code === 'UND_ERR_SOCKET' && cause.socket?.bytesWritten === 0) return false
    if (['ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET', 'ERR_HTTP2_STREAM_CANCEL', 'ERR_HTTP2_GOAWAY_SESSION'].includes(cause.code ?? '') ||
        /socket hang up|connection reset by peer|unexpected EOF|broken pipe/i.test(cause.message)) reset = true
    error = cause.cause
  }
  return reset
}
