import { describe, expect, it } from 'vitest'
import { isRequestIdHeader, isUpstreamConnectionReset, upstreamRequestId, streamFailureDetails } from './upstreamDiagnostics'

describe('upstream diagnostics', () => {
  it('only replays established-socket resets, excluding cancellation, handshake and timeout', () => {
    const reset = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })
    expect(isUpstreamConnectionReset(new TypeError('fetch failed', { cause: reset }))).toBe(true)
    for (const failure of [Object.assign(new Error('connect ECONNRESET'), { code: 'ECONNRESET', syscall: 'connect' }),
      new Error('deadline exceeded', { cause: reset }), new DOMException('cancelled', 'AbortError'),
      Object.assign(new Error('socket closed'), { code: 'UND_ERR_SOCKET', socket: { bytesWritten: 0 } })]) {
      expect(isUpstreamConnectionReset(failure)).toBe(false)
    }
  })
  it('uses a custom request id header before provider defaults', () => {
    expect(upstreamRequestId(new Headers({ 'trace-id': 'trace-1', 'x-request-id': 'request-1' }), 'trace-id')).toBe('trace-1')
    expect(upstreamRequestId(new Headers({ 'x-request-id': 'request-1' }))).toBe('request-1')
  })
  it('rejects unsafe custom header names and unbounded IDs', () => {
    expect(isRequestIdHeader('set-cookie')).toBe(false)
    expect(isRequestIdHeader('authorization')).toBe(false)
    expect(isRequestIdHeader('x-id\r\n')).toBe(false)
    expect(upstreamRequestId(new Headers({ 'x-request-id': 'x'.repeat(201) }))).toBeNull()
  })
  it('retains useful failure details while redacting credentials and URLs', () => {
    expect(streamFailureDetails({ type: 'response.failed', response: { error: {
      code: 'server_error', message: 'failed at https://private.example/path Bearer abcdef sk-1234567890',
    } } })).toEqual({ code: 'server_error', message: 'failed at [redacted-url] Bearer [redacted] [redacted-key]' })
  })
  it('recognizes top-level errors and incomplete reasons', () => {
    expect(streamFailureDetails({ type: 'error', error: { type: 'overloaded_error', message: 'busy' } }))
      .toEqual({ code: 'overloaded_error', message: 'busy' })
    expect(streamFailureDetails({ type: 'response.incomplete', response: { incomplete_details: { reason: 'max_output_tokens' } } }))
      .toMatchObject({ code: 'max_output_tokens' })
  })
})
