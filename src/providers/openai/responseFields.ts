type Row = Record<string, unknown>

function row(value: unknown): Row | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Row : null
}

/** Only top-level placeholders. Legacy tools can omit type and future types must survive. */
export function removePlaceholderTools(body: Row): void {
  if (!Array.isArray(body.tools)) return
  const tools = body.tools.filter(tool => {
    if (tool == null) return false
    const declaration = row(tool)
    if (!declaration || !Object.hasOwn(declaration, 'type')) return true
    const type = declaration.type
    return type != null && !(typeof type === 'string' && /^(?:none|null)?$/i.test(type.trim()))
  })
  if (tools.length === body.tools.length) return
  if (tools.length) body.tools = tools
  else {
    delete body.tools
    delete body.parallel_tool_calls
  }
}

/** A retry is safe only after explicit rejection of this top-level option. */
export function rejectedMaxToolCalls(text: string): boolean {
  let payload: Row | null
  try { payload = row(JSON.parse(text)) } catch { return false }
  const error = row(payload?.error) ?? payload
  if (!error) return false
  const code = error.code ?? error.type
  const parameterError = code === 'unsupported_parameter' || code === 'unknown_parameter'
  if (error.param != null && error.param !== 'max_tool_calls') return false
  if (parameterError && error.param === 'max_tool_calls') return true
  return (parameterError || code == null || code === 'invalid_request_error') &&
    typeof error.message === 'string' && /^(?:unsupported|unknown|unrecognized)(?: request)? parameter\s*:?\s*['"\x60]?max_tool_calls['"\x60]?(?:[.!]|\s|$)/i.test(error.message.trim())
}

const responseFrameName = /^event:[ \t]*(error|response\.[\w.]+)[ \t]*\r?$/m

/** Responses upstreams sometimes put the event type only in the SSE event line. */
export function withResponsesFrameType(value: unknown, block: string): unknown {
  const object = row(value)
  if (!object || object.type != null) return value
  const type = responseFrameName.exec(block)?.[1]
  return type ? { ...object, type } : value
}

function withoutReviewDetail(value: Row): Row {
  if (Object.hasOwn(value, 'misalignment')) {
    const { misalignment: _, ...publicFields } = value
    value = publicFields
  }
  const error = row(value.error)
  if (!error || !Object.hasOwn(error, 'misalignment')) return value
  const { misalignment: _, ...publicError } = error
  return { ...value, error: publicError }
}

/** Keep the public error envelope while removing review data scoped to the shared upstream account. */
export function publicResponsesPayload(value: unknown, frameType?: string, httpError = false): unknown {
  const object = row(value)
  if (!object) return value
  const failed = httpError || object.type === 'error' || object.type === 'response.failed' ||
    frameType === 'error' || frameType === 'response.failed' || object.status === 'failed'
  const payload = row(object.response)
  const out = failed || payload?.status === 'failed' ? withoutReviewDetail(object) : object
  if (!payload || (!failed && payload.status !== 'failed')) return out
  const response = withoutReviewDetail(payload)
  return response === payload ? out : { ...out, response }
}

/** Repair absent/null fields and retain complete public payloads byte-for-byte. */
export function createResponsesFieldNormalizer(options?: {
  restoreInstructions: boolean; instructions: unknown; mapEvent?: (value: unknown) => unknown
}) {
  let timestamp: number | undefined
  let sequence = 0
  let snapshot: Row = {}
  let started = false
  const createdAt = () => timestamp ??= Math.floor(Date.now() / 1000)
  const response = (value: Row): Row => {
    if (options?.restoreInstructions && 'instructions' in value && JSON.stringify(value.instructions) !== JSON.stringify(options.instructions)) {
      value = { ...value, instructions: options.instructions }
    }
    snapshot = { ...snapshot, ...value }
    if (typeof value.created_at === 'number' && Number.isFinite(value.created_at)) timestamp ??= value.created_at
    return value.created_at == null ? { ...value, created_at: createdAt() } : value
  }
  const event = (raw: unknown, frameType?: string): unknown => {
    const value = publicResponsesPayload(options?.mapEvent ? options.mapEvent(raw) : raw, frameType)
    const object = row(value)
    if (!object || typeof object.type !== 'string' || !object.type.startsWith('response.')) return value
    if (object.type === 'response.created' || object.type === 'response.in_progress') started = true
    if (typeof object.response_id === 'string' && object.response_id) {
      if (!snapshot.id) snapshot.id = object.response_id
      started = true
    }
    let out = object
    const payload = row(object.response)
    if (payload) {
      if (typeof payload.id === 'string' && payload.id) started = true
      const normalized = response(payload)
      if (normalized !== payload) out = { ...out, response: normalized }
    }
    if (object.sequence_number == null) out = { ...out, sequence_number: sequence++ }
    else if (typeof object.sequence_number === 'number' && Number.isFinite(object.sequence_number)) {
      sequence = Math.max(sequence, object.sequence_number + 1)
    }
    return out
  }
  return {
    createdAt,
    nextSequenceNumber: () => sequence,
    errorContext: (model: string) => ({ response: { ...snapshot, model: snapshot.model || model }, started,
      createdAt: createdAt(), sequenceNumber: sequence }),
    event,
    json(raw: unknown, httpError = false): unknown {
      const value = publicResponsesPayload(raw, undefined, httpError)
      const object = row(value)
      if (!object) return value
      const payload = row(object.response)
      if (payload) {
        const normalized = response(payload)
        return normalized === payload ? value : { ...object, response: normalized }
      }
      return object.object === 'response' || 'output' in object || 'usage' in object ? response(object) : value
    },
    sseBlock(block: string): string {
      const lines = block.split('\n')
      const data = lines.filter(line => line.trimStart().startsWith('data:'))
        .map(line => line.trimStart().slice(5).trimStart()).join('\n').trim()
      if (!data || data === '[DONE]') return block
      let parsed: unknown
      try { parsed = JSON.parse(data) } catch { return block }
      const frameType = responseFrameName.exec(block)?.[1]
      const framed = withResponsesFrameType(parsed, block)
      const normalized = event(framed, frameType)
      if (normalized === parsed) return block
      const mappedType = row(normalized)?.type
      let emitted = false
      return lines.flatMap(line => {
        if (frameType && typeof mappedType === 'string' && mappedType !== row(framed)?.type && responseFrameName.test(line)) {
          return [`event: ${mappedType}`]
        }
        if (!line.trimStart().startsWith('data:')) return [line]
        if (emitted) return []
        emitted = true
        return [`data: ${JSON.stringify(normalized)}`]
      }).join('\n')
    },
  }
}
