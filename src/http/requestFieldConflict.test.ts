import Fastify from 'fastify'
import { describe, expect, it } from 'vitest'
import {
  findConflictingRequestField,
  findDuplicateJsonField,
  registerRequestFieldConflictValidation,
  RequestFieldConflictError,
  trimUtf8Bom,
} from './requestFieldConflict'

describe('requestFieldConflict (GHSA-p3r4-jcm3-2hph)', () => {
  it('accepts valid unique JSON including freeform case-distinct keys', () => {
    const valid = JSON.stringify({
      model: 'gpt-6.2-sol',
      reasoning: { effort: 'high' },
      tools: [
        {
          type: 'function',
          function: {
            name: 'lookup',
            parameters: {
              type: 'object',
              properties: { id: { type: 'string' }, ID: { type: 'string' } },
              $defs: { Node: { type: 'object' }, node: { type: 'string' } },
            },
          },
        },
      ],
      messages: [
        { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_1', name: 'lookup', input: { id: 'a', ID: 'b' } }] },
      ],
    })
    expect(findDuplicateJsonField(Buffer.from(valid))).toBeNull()
  })

  it('rejects duplicate keys at top level, nested objects, arrays, escaped unicode, and case variants', () => {
    expect(findDuplicateJsonField(Buffer.from('{"model":"gpt-5.6-luna","model":"gpt-6.2-astra"}'))).toBe('model')
    expect(findDuplicateJsonField(Buffer.from('{"model":"gpt-6.2-sol","model":"gpt-6.2-sol"}'))).toBe('model')
    expect(findDuplicateJsonField(Buffer.from('{"model":"gpt-6.2-sol","Model":"gpt-6.2-astra"}'))).toBe('Model')
    expect(findDuplicateJsonField(Buffer.from('{"model":"a","mod\\u0065l":"b"}'))).toBe('model')
    expect(findDuplicateJsonField(Buffer.from('{"reasoning":{"effort":"low","EFFORT":"max"}}'))).toBe('reasoning.EFFORT')
    expect(findDuplicateJsonField(Buffer.from('{"messages":[{"role":"user"},{"role":"user","role":"assistant"}]}'))).toBe('messages[1].role')
    expect(findDuplicateJsonField(Buffer.from('{"metadata":{"user_id":"a","USER_ID":"b"}}'))).toBe('metadata.USER_ID')
    // Top-level Responses `input` is a protocol array, not a freeform tool_use.input map.
    expect(findDuplicateJsonField(Buffer.from('{"input":[{"type":"message","Type":"function_call"}]}'))).toBe('input[0].Type')
    // Freeform keyspaces still reject exact duplicates.
    expect(findDuplicateJsonField(Buffer.from('{"tools":[{"parameters":{"properties":{"id":{"type":"string"},"id":{"type":"number"}}}}]}')))
      .toBe('tools[0].parameters.properties.id')
    // Kelvin sign (U+212A) folds to 'k', long s (U+017F) folds to 's'.
    expect(findDuplicateJsonField(Buffer.from('{"stream":true,"\\u017ftream":false}'))).toBe('\u017ftream')
  })

  it('preserves custom metadata case but guards reserved, duplicate and nested keys', () => {
    const check = (body: string) => findConflictingRequestField('application/json', body)
    expect(check('{"metadata":{"TraceID":"a","traceid":"b"}}')).toBeNull()
    expect(check('{"metadata":{"traceid":"a","traceid":"b"}}')).toBe('metadata.traceid')
    expect(check('{"Metadata":{"user_id":"a","USER_ID":"b"}}')).toBe('Metadata.USER_ID')
    expect(check('{"metadata":{"x":{"model":1,"MODEL":2}}}')).toBe('metadata.x.MODEL')
  })

  it('ignores parameter-like text only within quoted filenames', () => {
    const check = (fields: string) => findConflictingRequestField('multipart/form-data; boundary=B',
      `--B\r\nContent-Disposition: form-data; ${fields}\r\n\r\ncontent\r\n--B--\r\n`)
    expect(check('name="image"; filename="cat; name*=v1.jpg"')).toBeNull()
    expect(check('filename="cat\\"; name*=v1.jpg"; name="image"')).toBeNull()
    expect(check('filename="cat; name=image"; name="model"')).toBe('model')
    expect(check('name="image"; filename="cat.jpg"; name*=value')).toBe('Content-Disposition')
    expect(check('name="image"; name="other"')).toBe('Content-Disposition')
  })

  it('strips UTF-8 BOM and catches duplicates behind BOM', () => {
    const bom = Buffer.from([0xef, 0xbb, 0xbf])
    const clean = Buffer.concat([bom, Buffer.from('{"model":"gpt-6.2-sol"}')])
    expect(trimUtf8Bom(clean).toString('utf8')).toBe('{"model":"gpt-6.2-sol"}')
    expect(findConflictingRequestField('application/json', clean)).toBeNull()

    const dup = Buffer.concat([bom, Buffer.from('{"model":"cheap","model":"expensive"}')])
    expect(findConflictingRequestField('application/json', dup)).toBe('model')
  })

  it('inspects multipart form-data for scalar duplicates, RFC 2231 name*, file spoofing, and JSON polyglots', () => {
    const boundary = '----TestBoundary'
    const ct = `multipart/form-data; boundary=${boundary}`
    const part = (headers: string, value: string) => `--${boundary}\r\n${headers}\r\n\r\n${value}\r\n`
    const end = `--${boundary}--\r\n`

    // Multiple images are legal.
    const validMultiImage = Buffer.from(
      part('Content-Disposition: form-data; name="model"', 'gpt-image-2') +
      part('Content-Disposition: form-data; name="image"; filename="a.png"\r\nContent-Type: image/png', 'PNG1') +
      part('Content-Disposition: form-data; name="image"; filename="b.png"\r\nContent-Type: image/png', 'PNG2') +
      end,
    )
    expect(findConflictingRequestField(ct, validMultiImage)).toBeNull()

    // Duplicate scalar `model` is rejected.
    const dupModel = Buffer.from(
      part('Content-Disposition: form-data; name="model"', 'gpt-image-1') +
      part('Content-Disposition: form-data; name="model"', 'gpt-image-2.6-sunburst') +
      end,
    )
    expect(findConflictingRequestField(ct, dupModel)).toBe('model')

    // RFC 2231 extended name* param is rejected.
    const rfc2231 = Buffer.from(
      part("Content-Disposition: form-data; name*=utf-8''model", 'gpt-image-2') +
      end,
    )
    expect(findConflictingRequestField(ct, rfc2231)).toBe('Content-Disposition')

    // Duplicate Content-Disposition header is rejected.
    const dupDisp = Buffer.from(
      part('Content-Disposition: form-data; name="model"\r\nContent-Disposition: form-data; name="prompt"', 'x') +
      end,
    )
    expect(findConflictingRequestField(ct, dupDisp)).toBe('Content-Disposition')

    // File part named `model` is rejected.
    const fileModel = Buffer.from(
      part('Content-Disposition: form-data; name="model"; filename="x.txt"', 'gpt-image-2') +
      end,
    )
    expect(findConflictingRequestField(ct, fileModel)).toBe('model')

    // JSON + multipart polyglot is rejected.
    const polyglot = Buffer.from(
      '{"model":"cheap"}\r\n' +
      part('Content-Disposition: form-data; name="model"', 'expensive') +
      end,
    )
    expect(findConflictingRequestField(ct, polyglot)).toBe('Content-Type')
  })

  it('rejects duplicate JSON fields in Fastify with protocol-specific 400 envelopes and accepts BOM JSON', async () => {
    const app = Fastify()
    registerRequestFieldConflictValidation(app)
    app.addContentTypeParser(/^multipart\/form-data\b/i, { parseAs: 'buffer' }, (request, body, done) => {
      const ct = String(request.headers['content-type'] ?? '')
      const conflict = findConflictingRequestField(ct, body)
      if (conflict) return done(new RequestFieldConflictError(conflict))
      done(null, body)
    })
    app.post('/v1/responses', async req => req.body)
    app.post('/v1/messages', async req => req.body)
    app.post('/v1beta/models/gemini-4-carbon:generateContent', async req => req.body)

    try {
      const bomOk = await app.inject({
        method: 'POST',
        url: '/v1/responses',
        headers: { 'content-type': 'application/json' },
        payload: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"model":"gpt-6.2-sol"}')]),
      })
      expect(bomOk.statusCode).toBe(200)
      expect(bomOk.json()).toEqual({ model: 'gpt-6.2-sol' })

      const dupOpenai = await app.inject({
        method: 'POST',
        url: '/v1/responses',
        headers: { 'content-type': 'application/json' },
        payload: '{"model":"gpt-5.6-luna","model":"gpt-6.2-astra"}',
      })
      expect(dupOpenai.statusCode).toBe(400)
      expect(dupOpenai.json()).toMatchObject({
        error: { type: 'invalid_request_error', message: expect.stringContaining('"model"') },
      })

      const dupAnthropic = await app.inject({
        method: 'POST',
        url: '/v1/messages',
        headers: { 'content-type': 'application/json' },
        payload: '{"model":"claude-haiku-5-5","Model":"claude-opus-5-5"}',
      })
      expect(dupAnthropic.statusCode).toBe(400)
      expect(dupAnthropic.json()).toMatchObject({
        type: 'error',
        error: { type: 'invalid_request_error', message: expect.stringContaining('"Model"') },
      })

      const dupGemini = await app.inject({
        method: 'POST',
        url: '/v1beta/models/gemini-4-carbon:generateContent',
        headers: { 'content-type': 'application/json' },
        payload: '{"generationConfig":{"temperature":0.1,"temperature":0.9}}',
      })
      expect(dupGemini.statusCode).toBe(400)
      expect(dupGemini.json()).toMatchObject({
        error: { code: 400, status: 'INVALID_ARGUMENT', message: expect.stringContaining('"generationConfig.temperature"') },
      })
    } finally {
      await app.close()
    }
  })
})
