import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { parseToolJson } from './losslessJson'

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf])
const MAX_CONFLICT_DEPTH = 10_000

const FREEFORM_MEMBERS = new Set([
  'properties',
  'patternproperties',
  '$defs',
  'definitions',
  'dependentschemas',
  'dependentrequired',
  'dependencies',
  'default',
  'const',
  'examples',
  'enum',
  'args',
  'arguments',
  'variables',
  'headers',
  'labels',
])

export class RequestFieldConflictError extends Error {
  readonly statusCode = 400
  readonly code = 'invalid_request_error'
  constructor(readonly field: string) {
    super(`Request body declares field ${JSON.stringify(field.slice(0, 64))} more than once`)
  }
}

/** Strips a leading UTF-8 BOM if present; returns the same buffer view otherwise. */
export function trimUtf8Bom(body: Buffer): Buffer {
  if (body.length >= 3 && body[0] === UTF8_BOM[0] && body[1] === UTF8_BOM[1] && body[2] === UTF8_BOM[2]) {
    return body.subarray(3)
  }
  return body
}

/** Reports whether the first non-whitespace byte starts a JSON object or array. */
export function looksLikeJson(body: Buffer): boolean {
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!
    if (c <= 0x20) continue
    return c === 0x7b /* { */ || c === 0x5b /* [ */
  }
  return false
}

function isFreeformMember(name: string, nested: boolean): boolean {
  const lower = name.toLowerCase()
  if (FREEFORM_MEMBERS.has(lower)) return true
  return nested && (lower === 'input' || lower === 'response')
}

function foldKey(name: string): string {
  // Align with Unicode SimpleFold orbits that collapse onto ASCII letters (ſ -> s, K -> k).
  let out = ''
  for (let i = 0; i < name.length; i++) {
    const code = name.charCodeAt(i)
    if (code >= 0x41 && code <= 0x5a) {
      out += String.fromCharCode(code + 32)
    } else if (code < 0x80) {
      out += name[i]!
    } else if (code === 0x017f) {
      out += 's'
    } else if (code === 0x212a) {
      out += 'k'
    } else {
      out += name[i]!.toLowerCase()
    }
  }
  return out
}

function hex4(buf: Buffer, offset: number): number {
  if (offset + 4 > buf.length) return -1
  let value = 0
  for (let i = 0; i < 4; i++) {
    const c = buf[offset + i]!
    let nibble: number
    if (c >= 0x30 && c <= 0x39) nibble = c - 0x30
    else if (c >= 0x61 && c <= 0x66) nibble = c - 0x61 + 10
    else if (c >= 0x41 && c <= 0x46) nibble = c - 0x41 + 10
    else return -1
    value = (value << 4) | nibble
  }
  return value
}

function decodeJsonMemberName(buf: Buffer, start: number, end: number, escaped: boolean): string {
  if (!escaped) return buf.subarray(start, end).toString('utf8')
  let out = ''
  let chunkStart = start
  for (let i = start; i < end; ) {
    if (buf[i] === 0x5c /* \ */ && i + 1 < end) {
      if (i > chunkStart) out += buf.subarray(chunkStart, i).toString('utf8')
      const next = buf[i + 1]!
      switch (next) {
        case 0x62: out += '\b'; i += 2; break // b
        case 0x66: out += '\f'; i += 2; break // f
        case 0x6e: out += '\n'; i += 2; break // n
        case 0x72: out += '\r'; i += 2; break // r
        case 0x74: out += '\t'; i += 2; break // t
        case 0x75: { // u
          const u1 = hex4(buf, i + 2)
          if (u1 < 0) {
            out += 'u'
            i += 2
          } else if (u1 >= 0xd800 && u1 <= 0xdbff) {
            if (i + 11 < end && buf[i + 6] === 0x5c && buf[i + 7] === 0x75) {
              const u2 = hex4(buf, i + 8)
              if (u2 >= 0xdc00 && u2 <= 0xdfff) {
                out += String.fromCodePoint(0x10000 + ((u1 - 0xd800) << 10) + (u2 - 0xdc00))
                i += 12
                chunkStart = i
                continue
              }
            }
            out += '\ufffd'
            i += 6
          } else if (u1 >= 0xdc00 && u1 <= 0xdfff) {
            out += '\ufffd'
            i += 6
          } else {
            out += String.fromCharCode(u1)
            i += 6
          }
          break
        }
        default:
          out += String.fromCharCode(next)
          i += 2
          break
      }
      chunkStart = i
    } else {
      i++
    }
  }
  if (chunkStart < end) out += buf.subarray(chunkStart, end).toString('utf8')
  return out
}

function scanJsonString(buf: Buffer, start: number): { end: number; escaped: boolean } {
  let escaped = false
  let i = start
  while (i < buf.length) {
    const quote = buf.indexOf(0x22 /* " */, i)
    if (quote < 0) {
      return { end: buf.length, escaped: escaped || buf.indexOf(0x5c /* \ */, i) >= 0 }
    }
    if (!escaped && buf.subarray(i, quote).includes(0x5c)) escaped = true
    let backslashes = 0
    for (let j = quote - 1; j >= i && buf[j] === 0x5c; j--) backslashes++
    if (backslashes % 2 === 0) return { end: quote, escaped }
    i = quote + 1
  }
  return { end: buf.length, escaped }
}

interface ScanFrame {
  object: boolean
  fold: boolean
  topMetadata: boolean
  wantKey: boolean
  index: number
  key: string
  seen: Set<string> | null
}

function formatConflictPath(stack: ScanFrame[]): string {
  let out = ''
  for (const frame of stack) {
    if (!frame.object) {
      out += `[${frame.index}]`
    } else {
      if (out.length > 0) out += '.'
      out += frame.key
    }
  }
  return out
}

/**
 * Scans a raw JSON buffer in a single linear pass and returns the path of the
 * first duplicate object member (GHSA-p3r4-jcm3-2hph), or null if all objects
 * have unique member names.
 */
export function findDuplicateJsonField(body: Buffer): string | null {
  const stack: ScanFrame[] = []
  let overflow = 0

  for (let i = 0; i < body.length; ) {
    const c = body[i]!
    if (c === 0x7b /* { */ || c === 0x5b /* [ */) {
      if (overflow > 0 || stack.length >= MAX_CONFLICT_DEPTH) {
        overflow++
      } else {
        const isObj = c === 0x7b
        let fold = true
        if (stack.length > 0) {
          const parent = stack[stack.length - 1]!
          fold = parent.fold
          if (fold && parent.object) {
            fold = !isFreeformMember(parent.key, stack.length > 1)
          }
        }
        stack.push({
          object: isObj,
          topMetadata: isObj && stack.length === 1 && foldKey(stack[0]!.key) === 'metadata',
          fold,
          wantKey: isObj,
          index: 0,
          key: '',
          seen: isObj ? new Set<string>() : null,
        })
      }
      i++
    } else if (c === 0x7d /* } */ || c === 0x5d /* ] */) {
      if (overflow > 0) {
        overflow--
      } else if (stack.length > 0) {
        const closed = stack.length === 1
        stack.pop()
        if (closed) return null
      }
      i++
    } else if (c === 0x2c /* , */) {
      if (overflow === 0 && stack.length > 0) {
        const top = stack[stack.length - 1]!
        if (top.object) top.wantKey = true
        else top.index++
      }
      i++
    } else if (c === 0x22 /* " */) {
      const { end, escaped } = scanJsonString(body, i + 1)
      if (overflow === 0 && stack.length > 0) {
        const top = stack[stack.length - 1]!
        if (top.object && top.wantKey) {
          top.wantKey = false
          const decoded = decodeJsonMemberName(body, i + 1, end, escaped)
          top.key = decoded
          // Only user_id is protocol-defined in the top-level metadata map.
          const folded = top.fold ? foldKey(decoded) : decoded
          const key = top.topMetadata && folded !== 'user_id' ? decoded : folded
          if (top.seen!.has(key)) {
            return formatConflictPath(stack)
          }
          top.seen!.add(key)
        }
      }
      i = end + 1
    } else {
      i++
    }
  }
  return null
}

function isMultipartContentType(contentType: string): boolean {
  const mediaType = contentType.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  return mediaType.startsWith('multipart/')
}

// Only unquoted semicolons delimit parameters. In particular, a filename
// may contain "; name*=" and escaped quotes without declaring another field.
export function dispositionFields(header: string): { name: string; isFile: boolean } | null {
  let name: string | undefined
  let isFile = false
  let start = 0
  let quoted = false
  for (let i = 0; i <= header.length; i++) {
    if (quoted && header[i] === '\\') { i++; continue }
    if (header[i] === '"') quoted = !quoted
    if (quoted || (i < header.length && header[i] !== ';')) continue
    const part = header.slice(start, i).trim()
    start = i + 1
    const eq = part.indexOf('=')
    const key = (eq < 0 ? part : part.slice(0, eq)).trim().toLowerCase()
    if (key.startsWith('name*')) return null
    if (key === 'filename' || key === 'filename*') isFile = true
    if (key !== 'name') continue
    if (name !== undefined || eq < 0) return null
    const value = part.slice(eq + 1).trim()
    const match = /^(?:"((?:[^"\\]|\\.)*)"|([^\s"]+))$/.exec(value)
    if (!match) return null
    name = (match[1] ?? match[2]!).replace(/\\(.)/g, '$1').trim()
  }
  return !quoted && name ? { name, isFile } : null
}

function isRepeatableMultipartField(name: string): boolean {
  return name.endsWith('[]') || name === 'image' || name === 'image_url' || name.startsWith('image[')
}

function inspectMultipart(contentType: string, body: Buffer): { field: string | null; parts: number } {
  const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i)
  const boundary = (boundaryMatch?.[1] ?? boundaryMatch?.[2] ?? '').trim()
  if (!boundary) return { field: null, parts: 0 }

  const marker = Buffer.from(`--${boundary}`)
  const seen = new Set<string>()
  let parts = 0
  let cursor = body.indexOf(marker)

  while (cursor >= 0) {
    cursor += marker.length
    if (body[cursor] === 0x2d && body[cursor + 1] === 0x2d) break // -- closing
    if (body[cursor] === 0x0d && body[cursor + 1] === 0x0a) cursor += 2
    else if (body[cursor] === 0x0a) cursor += 1
    else {
      // Not a valid boundary delimiter line; search forward for the real boundary.
      cursor = body.indexOf(marker, cursor)
      continue
    }

    const crlfSep = body.indexOf(Buffer.from('\r\n\r\n'), cursor)
    const lfSep = body.indexOf(Buffer.from('\n\n'), cursor)
    let headerEnd: number
    let sepLen: number
    if (crlfSep >= 0 && (lfSep < 0 || crlfSep < lfSep)) {
      headerEnd = crlfSep
      sepLen = 4
    } else if (lfSep >= 0) {
      headerEnd = lfSep
      sepLen = 2
    } else {
      break
    }

    const dataStart = headerEnd + sepLen
    const nextBoundary = body.indexOf(marker, dataStart)
    if (nextBoundary < 0) break

    let dataEnd = nextBoundary
    if (dataEnd >= 2 && body[dataEnd - 2] === 0x0d && body[dataEnd - 1] === 0x0a) dataEnd -= 2
    else if (dataEnd >= 1 && body[dataEnd - 1] === 0x0a) dataEnd -= 1

    parts++
    const headersText = body.subarray(cursor, headerEnd).toString('utf8')
    const dispositions: string[] = []
    for (const line of headersText.split(/\r?\n/)) {
      const colon = line.indexOf(':')
      if (colon <= 0) continue
      const key = line.slice(0, colon).trim().toLowerCase()
      if (key === 'content-disposition') dispositions.push(line.slice(colon + 1).trim())
    }

    const fields = dispositions.length === 1 ? dispositionFields(dispositions[0]!) : null
    if (!fields) return { field: 'Content-Disposition', parts }
    const { name, isFile } = fields
    if (isFile && (name === 'model' || name === 'session')) {
      return { field: name, parts }
    }
    if (!isRepeatableMultipartField(name)) {
      if (seen.has(name)) return { field: name, parts }
      seen.add(name)
      if (!isFile && name === 'session') {
        const doc = trimUtf8Bom(body.subarray(dataStart, dataEnd))
        if (looksLikeJson(doc)) {
          const dup = findDuplicateJsonField(doc)
          if (dup) return { field: `session.${dup}`, parts }
        }
      }
    }
    cursor = nextBoundary
  }
  return { field: null, parts }
}

/**
 * Checks a raw request body for duplicate fields (JSON or multipart) or
 * JSON+multipart polyglot ambiguity (GHSA-p3r4-jcm3-2hph).
 */
export function findConflictingRequestField(contentType: string, rawBody: Buffer | string): string | null {
  const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody)
  const doc = trimUtf8Bom(body)
  const jsonLike = looksLikeJson(doc)
  if (jsonLike) {
    const dup = findDuplicateJsonField(doc)
    if (dup) return dup
  }
  if (!isMultipartContentType(contentType)) return null
  const { field, parts } = inspectMultipart(contentType, body)
  if (field) return field
  if (jsonLike && parts > 0) return 'Content-Type'
  return null
}

/** Sends a 400 conflict response formatted for the target relay protocol. */
export function sendRequestFieldConflictError(
  request: FastifyRequest,
  reply: FastifyReply,
  error: RequestFieldConflictError,
) {
  const path = request.url.split('?', 1)[0] ?? ''
  if (path.includes('/v1beta')) {
    return reply.code(400).send({
      error: {
        code: 400,
        message: error.message,
        status: 'INVALID_ARGUMENT',
      },
    })
  }
  if (path.includes('/messages')) {
    return reply.code(400).send({
      type: 'error',
      error: {
        type: 'invalid_request_error',
        message: error.message,
      },
    })
  }
  return reply.code(400).send({
    error: {
      type: 'invalid_request_error',
      message: error.message,
    },
  })
}

const guardedApps = new WeakSet<FastifyInstance>()

/**
 * Replaces Fastify's JSON parser to strip UTF-8 BOMs and reject duplicate keys
 * before JSON.parse() silently collapses them (GHSA-p3r4-jcm3-2hph), and
 * formats conflict rejections according to the target relay protocol.
 */
export function registerRequestFieldConflictValidation(app: FastifyInstance): void {
  if (guardedApps.has(app)) return
  guardedApps.add(app)

  const parseJsonChecked = (
    request: FastifyRequest,
    body: Buffer,
    done: (err: Error | null, value?: unknown) => void,
  ) => {
    if (body.length === 0) {
      done(Object.assign(new Error("Body cannot be empty when content-type is set to 'application/json'"), {
        statusCode: 400,
        code: 'FST_ERR_CTP_EMPTY_JSON_BODY',
      }))
      return
    }
    const doc = trimUtf8Bom(body)
    if (looksLikeJson(doc)) {
      const conflict = findDuplicateJsonField(doc)
      if (conflict) {
        done(new RequestFieldConflictError(conflict))
        return
      }
    }
    try {
      const text = doc.toString('utf8')
      const messages = /\/v1\/messages(?:\/count_tokens)?$/.test(request.routeOptions.url ?? '')
      done(null, messages ? parseToolJson(text) : JSON.parse(text))
    } catch (err) {
      done(Object.assign(new Error(err instanceof Error ? err.message : 'Invalid JSON body'), {
        statusCode: 400,
        code: 'FST_ERR_CTP_INVALID_JSON_BODY',
      }))
    }
  }

  app.removeContentTypeParser('application/json')
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, parseJsonChecked)
  app.addContentTypeParser(/^application\/[\w.+-]+\+json$/i, { parseAs: 'buffer' }, parseJsonChecked)

  const previousErrorHandler = app.errorHandler
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof RequestFieldConflictError) {
      return sendRequestFieldConflictError(request, reply, error)
    }
    return previousErrorHandler.call(app, error, request, reply)
  })
}
