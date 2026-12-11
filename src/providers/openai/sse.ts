import { readWithDeadline, SseBudget, UpstreamResourceError } from '../../http/bodyLimits'
import { config } from '../../config'
import { cancelUpstreamResponse } from '../../http/cancellation'
import { accountUpstreamMemory } from '../../http/upstreamMemory'
import { withResponsesFrameType } from './responseFields'

/** A semantic Responses terminal, including protocol errors, ends generation. */
export function isResponsesTerminalBlock(block: string): boolean {
  const data = block.split('\n').filter(line => line.startsWith('data:'))
    .map(line => line.slice(5).trimStart()).join('\n')
  try {
    const event = withResponsesFrameType(JSON.parse(data), block) as { type?: string } | null
    return !!event?.type && ['response.completed', 'response.failed', 'response.incomplete', 'error'].includes(event.type)
  } catch {
    return false
  }
}

/** Buffer through the terminal event; some upstreams keep HTTP open indefinitely. */
export async function readResponsesSse(response: Response): Promise<string> {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let transcript = ''
  let terminal = false
  let jsonBody: boolean | undefined
  let bytes = 0
  const budget = new SseBudget()
  try {
    while (!terminal) {
      const { done, value } = await readWithDeadline(reader)
      if (done) {
        transcript += buffer + decoder.decode()
        break
      }
      bytes += value.byteLength
      if (bytes > config.UPSTREAM_BUFFER_MAX_BYTES) throw new UpstreamResourceError('response_too_large', 'Buffered response is too large.')
      const text = decoder.decode(value, { stream: true })
      if (jsonBody === undefined) {
        const first = text.trimStart()[0]
        if (first !== undefined) jsonBody = first === '{'
      }
      if (jsonBody) {
        accountUpstreamMemory(bytes)
        buffer += text
        continue
      }
      budget.feed(text)
      buffer = (buffer + text).replace(/\r\n/g, '\n')
      let sep: number
      while ((sep = buffer.indexOf('\n\n')) !== -1) {
        const block = buffer.slice(0, sep)
        transcript += `${block}\n\n`
        buffer = buffer.slice(sep + 2)
        if (isResponsesTerminalBlock(block)) {
          terminal = true
          break
        }
      }
    }
  } catch (error) {
    void reader.cancel().catch(() => {})
    await cancelUpstreamResponse(response)
    throw error
  } finally {
    reader.releaseLock()
    if (terminal) await cancelUpstreamResponse(response)
  }
  return transcript
}
