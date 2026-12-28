import { gunzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { messagesToGemini, prepareAntigravityGemini } from './converter'
import { antigravitySseToMessages, createAntigravityMessagesTransform } from './response'
import { relayAntigravity } from './relay'
import { parseAntigravityModels } from './quota'
import { recallToolSignature, rememberToolSignature } from './signatures'
import { quotaPauseUntil, quotaWindowPauseUntil, accountQuotaFromMetadata } from '../../accounts/quota'

const mocks = vi.hoisted(() => ({ fetch: vi.fn() }))
vi.mock('../../http/upstream', () => ({ fetchWithConnectTimeout: mocks.fetch }))
beforeEach(() => vi.clearAllMocks())
afterEach(() => vi.useRealTimers())

const scope = { apiKeyId: 'key-1', accountId: 'account-1', model: 'claude-sonnet-5' }
const usage = { promptTokenCount: 100, cachedContentTokenCount: 30, candidatesTokenCount: 20, thoughtsTokenCount: 5 }
const sse = (items: unknown[]) => items.map(response => `data: ${JSON.stringify({ response })}\n\n`).join('')

describe('Antigravity Messages conversion', () => {
  it('keeps standing instructions stable and places later notices after paired tool results', () => {
    const calls = ['a', 'b'].map(id => ({ type: 'tool_use', id, name: id, input: {} }))
    const prefix = [{ role: 'system', content: [{ type: 'text', text: '  standing  ' }] },
      { role: 'user', content: 'hello' }, { role: 'assistant', content: calls }]
    const messages = [...prefix, { role: 'system', content: ' reminder ' }, {
      role: 'user', content: calls.map(call => ({ type: 'tool_result', tool_use_id: call.id, content: 'ok' })),
    }, { role: 'system', content: 'last' }]
    const old = messagesToGemini({ system: 'base', messages: prefix }, scope.model)
    const updated = messagesToGemini({ system: 'base', messages }, scope.model)
    expect(updated.systemInstruction).toEqual(old.systemInstruction)
    expect(updated.systemInstruction).toEqual({ role: 'user', parts: [{ text: 'base' }, { text: 'standing' }] })
    const contents = updated.contents as Array<{ parts: unknown[] }>
    expect(contents.slice(0, 2)).toEqual(old.contents)
    expect(contents[2]!.parts).toEqual([
      ...calls.map(call => ({ functionResponse: { id: call.id, name: call.name, response: { result: 'ok' } } })),
      { text: '<system-reminder>\nreminder\n</system-reminder>' }, { text: '<system-reminder>\nlast\n</system-reminder>' },
    ])
  })
  it.each([0, 1])('keeps parallel tool results together when tool %i returns media', mediaIndex => {
    const sources = [
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } },
      { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'BB==' } },
    ]
    const calls = [0, 1, 2].map(i => ({ type: 'tool_use', id: `call-${i}`, name: `tool_${i}`, input: { i }, signature: `sig-${i}` }))
    const input = { messages: [
      { role: 'assistant', content: calls },
      { role: 'user', content: calls.map((call, i) => ({ type: 'tool_result', tool_use_id: call.id,
        is_error: i === 2, content: [{ type: 'text', text: `result-${i}` }, ...(i === mediaIndex ? sources : [])] })) },
      { role: 'user', content: 'Continue' },
    ] }
    const original = structuredClone(input)
    const result = messagesToGemini(input, scope.model) as { contents: Array<{ parts: unknown[] }> }
    expect(result.contents[1]!.parts).toEqual([
      ...calls.map((call, i) => ({ functionResponse: { id: call.id, name: call.name, response: {
        [i === 2 ? 'error' : 'result']: `result-${i}${i === mediaIndex ? '\n[media attached]\n[media attached]' : ''}`,
      } } })),
      ...sources.map(item => ({ inlineData: { mimeType: item.source.media_type, data: item.source.data } })),
    ])
    expect(result.contents[2]!.parts).toEqual([{ text: 'Continue' }])
    expect(input).toEqual(original)
  })

  it('keeps parallel tool results contiguous across interleaved notices in non-final and final turns', () => {
    const calls = [
      { type: 'tool_use', id: 'call-1', name: 'read', input: { path: 'a.ts' } },
      { type: 'tool_use', id: 'call-2', name: 'read', input: { path: 'b.ts' } },
    ]
    const nonFinal = messagesToGemini({
      messages: [
        { role: 'assistant', content: calls },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'call-1', content: 'body-a' },
            { type: 'text', text: '<system-reminder>interleaved notice</system-reminder>' },
            { type: 'tool_result', tool_use_id: 'call-2', content: 'body-b' },
          ],
        },
        { role: 'assistant', content: 'Got both.' },
        { role: 'user', content: 'Next' },
      ],
    }, scope.model) as { contents: Array<{ role: string; parts: unknown[] }> }
    expect(nonFinal.contents[1]).toEqual({
      role: 'user',
      parts: [
        { functionResponse: { id: 'call-1', name: 'read', response: { result: 'body-a' } } },
        { functionResponse: { id: 'call-2', name: 'read', response: { result: 'body-b' } } },
        { text: '<system-reminder>interleaved notice</system-reminder>' },
      ],
    })

    const finalTurn = messagesToGemini({
      messages: [
        { role: 'assistant', content: calls },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'call-1', content: 'body-a' },
            { type: 'text', text: '<system-reminder>interleaved notice</system-reminder>' },
            { type: 'tool_result', tool_use_id: 'call-2', content: 'body-b' },
            { type: 'text', text: 'Wrap up.' },
          ],
        },
      ],
    }, scope.model) as { contents: Array<{ role: string; parts: unknown[] }> }
    expect(finalTurn.contents).toEqual([
      {
        role: 'model',
        parts: [
          { functionCall: { id: 'call-1', name: 'read', args: { path: 'a.ts' } } },
          { functionCall: { id: 'call-2', name: 'read', args: { path: 'b.ts' } } },
        ],
      },
      {
        role: 'user',
        parts: [
          { functionResponse: { id: 'call-1', name: 'read', response: { result: 'body-a' } } },
          { functionResponse: { id: 'call-2', name: 'read', response: { result: 'body-b' } } },
        ],
      },
      {
        role: 'user',
        parts: [
          { text: '<system-reminder>interleaved notice</system-reminder>' },
          { text: 'Wrap up.' },
        ],
      },
    ])
  })

  it('splits trailing user text after tool_result in the final turn into a separate user turn', () => {
    const input = {
      messages: [
        { role: 'assistant', content: [{ type: 'tool_use', id: 'call-1', name: 'read', input: { path: 'a.ts' } }] },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'call-1', content: 'file body' },
            { type: 'text', text: 'Step budget reminder: wrap up.' },
          ],
        },
      ],
    }
    const result = messagesToGemini(input, scope.model) as { contents: Array<{ role: string; parts: unknown[] }> }
    expect(result.contents).toEqual([
      { role: 'model', parts: [{ functionCall: { id: 'call-1', name: 'read', args: { path: 'a.ts' } } }] },
      { role: 'user', parts: [{ functionResponse: { id: 'call-1', name: 'read', response: { result: 'file body' } } }] },
      { role: 'user', parts: [{ text: 'Step budget reminder: wrap up.' }] },
    ])
  })

  it('keeps tool names, arguments, signed thinking and image input across turns', () => {
    const input = { model: scope.model, stream: true, max_tokens: 1000, system: 'System', messages: [
      { role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } }] },
      { role: 'assistant', content: [
        { type: 'thinking', thinking: 'Think', signature: 'thought-sig' },
        { type: 'tool_use', id: 'call-1', name: 'weather', input: { city: '北京' }, signature: 'tool-sig' },
      ] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call-1', content: 'Sunny' }] },
    ], tools: [{ name: 'weather', input_schema: { type: 'object', properties: { city: { $ref: '#/$defs/city' } }, $defs: { city: { type: 'string' } } } }] }
    const result = messagesToGemini(input, scope.model)
    expect(result.stream).toBe(true)
    expect(result.systemInstruction).toEqual({ role: 'user', parts: [{ text: 'System' }] })
    expect(result.contents).toEqual([
      { role: 'user', parts: [{ inlineData: { mimeType: 'image/png', data: 'AA==' } }] },
      { role: 'model', parts: [{ text: 'Think', thought: true, thoughtSignature: 'thought-sig' },
        { functionCall: { id: 'call-1', name: 'weather', args: { city: '北京' } }, thoughtSignature: 'tool-sig' }] },
      { role: 'user', parts: [{ functionResponse: { id: 'call-1', name: 'weather', response: { result: 'Sunny' } } }] },
    ])
    expect(result.tools).toEqual([{ functionDeclarations: [{ name: 'weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } }] }])
  })

  it('keeps output above the thinking budget but below the upstream ceiling', () => {
    const result = messagesToGemini({ messages: [], max_tokens: 999999, thinking: { type: 'enabled', budget_tokens: 70000 } }, scope.model)
    expect(result.generationConfig).toEqual({ maxOutputTokens: 64000, thinkingConfig: { includeThoughts: true, thinkingBudget: 63999 } })
    expect(prepareAntigravityGemini({ contents: [] }, scope.model).toolConfig).toEqual({ functionCallingConfig: { mode: 'VALIDATED' } })
  })

  it.each([
    { messages: [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'unsigned' }] }] },
    { messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'unknown', content: 'x' }] }] },
    { messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'url', url: 'https://private.example' } }] }] },
    { messages: [], tools: [{ name: 'web_search', type: 'web_search_20250305' }, { name: 'function' }] },
  ])('rejects unsupported request semantics before forwarding', body => {
    expect(() => messagesToGemini(body, scope.model)).toThrowError(expect.objectContaining({ statusCode: 400 }))
    expect(mocks.fetch).not.toHaveBeenCalled()
  })

  it('strips leading x-anthropic-billing-header lines and drops empty billing-only blocks for Gemini models', () => {
    const body = {
      system: [
        { type: 'text', text: 'x-anthropic-billing-header: cc_version=2.1.70; cc_entrypoint=cli; cch=abc;\nActual system prompt' },
        { type: 'text', text: 'x-anthropic-billing-header: standalone-only;' },
        { type: 'text', text: 'Second system block' },
      ],
      messages: [{ role: 'user', content: 'hi' }],
    }
    expect(messagesToGemini(body, 'gemini-3.8-flash').systemInstruction).toEqual({
      role: 'user',
      parts: [{ text: 'Actual system prompt' }, { text: 'Second system block' }],
    })
  })
})

describe('Antigravity response lifecycle', () => {
  it('preserves input, cache and thought usage in Messages across partial and empty snapshots', () => {
    const transform = createAntigravityMessagesTransform(scope)
    transform.transform({ response: { candidates: [{ content: { parts: [{ text: 'Answer' }] } }],
      usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: 40, thoughtsTokenCount: 5 } } })
    transform.transform({ response: { usageMetadata: {} } })
    transform.transform({ response: { candidates: [{ finishReason: 'STOP' }], usageMetadata: { candidatesTokenCount: 25 } } })
    expect(transform.flush()).toContainEqual(expect.objectContaining({ type: 'message_delta',
      usage: { input_tokens: 60, output_tokens: 30, cache_read_input_tokens: 40, cache_creation_input_tokens: 0 } }))

    const result = antigravitySseToMessages(sse([
      { usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: 40, thoughtsTokenCount: 5 } },
      { usageMetadata: {} },
      { candidates: [{ content: { parts: [{ text: 'Answer' }] }, finishReason: 'STOP' }], usageMetadata: { candidatesTokenCount: 25 } },
    ]), scope)
    expect(result.usage).toMatchObject({ inputTokens: 60, outputTokens: 30, reasoningTokens: 5, cacheReadTokens: 40 })
    expect(result.body).toMatchObject({ usage: { input_tokens: 60, output_tokens: 30, cache_read_input_tokens: 40 } })
  })

  it('translates streamed thoughts, text, tool calls and inclusive usage into Messages', () => {
    const text = sse([
      { candidates: [{ content: { parts: [{ text: 'Think', thought: true, thoughtSignature: 'sig-thinking' }] } }], usageMetadata: { promptTokenCount: 100 } },
      { candidates: [{ content: { parts: [{ text: 'Checking.' }, { functionCall: { id: 'tool-42', name: 'weather', args: { city: '北京' } }, thoughtSignature: 'sig-tool' }] }, finishReason: 'STOP' }], usageMetadata: usage },
    ])
    const result = antigravitySseToMessages(text, scope)
    expect(result.body).toMatchObject({ type: 'message', model: scope.model, stop_reason: 'tool_use', content: [
      { type: 'thinking', thinking: 'Think', signature: 'sig-thinking' }, { type: 'text', text: 'Checking.' },
      { type: 'tool_use', id: 'tool-42', name: 'weather', input: { city: '北京' }, signature: 'sig-tool' },
    ], usage: { input_tokens: 70, output_tokens: 25, cache_read_input_tokens: 30 } })
    expect(result.usage).toMatchObject({ inputTokens: 70, outputTokens: 25, reasoningTokens: 5, cacheReadTokens: 30 })
    expect(recallToolSignature(scope, 'tool-42')).toBe('sig-tool')
    expect(recallToolSignature({ ...scope, apiKeyId: 'other-key' }, 'tool-42')).toBeUndefined()
    expect(recallToolSignature({ ...scope, accountId: 'other-account' }, 'tool-42')).toBeUndefined()
  })

  it('does not declare success when the stream ends early or is blocked', () => {
    const result = antigravitySseToMessages(sse([{ candidates: [{ content: { parts: [{ text: 'partial' }] } }], usageMetadata: usage }]), scope)
    expect(result).toMatchObject({ status: 'error', httpStatus: 502, body: { error: { code: 'upstream_stream_closed' } } })
    expect(result.usage.outputTokens).toBe(25)
    const transform = createAntigravityMessagesTransform(scope)
    transform.transform({ response: { candidates: [{ finishReason: 'SAFETY' }] } })
    expect(transform.flush()).toContainEqual(expect.objectContaining({ type: 'error' }))
    expect(transform.status()).toBe('error')
    expect(transform.flush()).toEqual([])
  })

  it('always sends the signature key on thinking blocks, even without an upstream signature', () => {
    const transform = createAntigravityMessagesTransform(scope)
    const events = transform.transform({ response: { candidates: [{ content: { parts: [{ text: 'unsigned', thought: true }] } }] } })
    expect(events).toContainEqual({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } })

    const result = antigravitySseToMessages(sse([
      { candidates: [{ content: { parts: [{ text: 'unsigned', thought: true }, { text: 'done' }] }, finishReason: 'STOP' }], usageMetadata: usage },
    ]), scope)
    expect(result.body).toMatchObject({ content: [{ type: 'thinking', thinking: 'unsigned', signature: '' }, { type: 'text', text: 'done' }] })
  })

  it('retains a terminal event without a trailing blank SSE separator', () => {
    const result = antigravitySseToMessages(sse([{ candidates: [{ content: { parts: [{ text: 'done' }] }, finishReason: 'STOP' }], usageMetadata: usage }]).trimEnd(), scope)
    expect(result.body).toMatchObject({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] })
  })
})

describe('Antigravity transport and model quota', () => {
  it('pairs idless parallel history by name without modifying the caller or crossing model turns', async () => {
    mocks.fetch.mockImplementation(async () => Response.json({}))
    const body = { contents: [
      { role: 'model', parts: [{ functionCall: { name: 'orphan', args: {} } }] },
      { role: 'model', parts: [
        { functionCall: { name: 'read', args: { a: 1 } }, thoughtSignature: 'signed' },
        { functionCall: { name: 'read', args: { a: 2 } } },
        { functionCall: { name: 'write', id: 'existing', args: {} } },
        { functionCall: { name: 'echo', args: {} } },
      ] },
      { role: 'user', parts: [
        { functionResponse: { name: 'write', response: {} } },
        { functionResponse: { name: 'read', response: {} } },
        { functionResponse: { name: 'read', response: {} } },
        { functionResponse: { name: 'echo', id: 'resultOnly', response: {} } },
        { functionResponse: { name: 'orphan', response: {} } },
      ] },
    ] }
    const original = structuredClone(body)
    for (let i = 0; i < 2; i++) {
      await relayAntigravity('token', body, { ...scope, project: 'project', action: 'generateContent' })
      const out = JSON.parse(mocks.fetch.mock.calls[i]![1].body).request.contents
      expect(out[1].parts[0].thoughtSignature).toBe('signed')
      expect(out[1].parts.map((p: any) => p.functionCall.id)).toEqual(['call_1_0', 'call_1_1', 'existing', 'resultOnly'])
      expect(out[2].parts.map((p: any) => p.functionResponse.id)).toEqual(['existing', 'call_1_0', 'call_1_1', 'resultOnly', undefined])
    }
    expect(body).toEqual(original)
  })

  it('reserves explicitly paired IDs when replies arrive out of order', () => {
    const contents = [
      { role: 'model', parts: [{ functionCall: { name: 'read', id: 'keep' } }, { functionCall: { name: 'read' } }] },
      { role: 'user', parts: [{ functionResponse: { name: 'read' } }, { functionResponse: { name: 'read', id: 'keep' } }] },
    ]
    expect(prepareAntigravityGemini({ contents }, 'claude-sonnet-5').contents).toMatchObject([
      { parts: [{ functionCall: { id: 'keep' } }, { functionCall: { id: 'call_0_1' } }] },
      { parts: [{ functionResponse: { id: 'call_0_1' } }, { functionResponse: { id: 'keep' } }] },
    ])
  })

  it.each(['streamGenerateContent', 'generateContent', 'countTokens'])('compresses only stream requests (%s)', async action => {
    mocks.fetch.mockResolvedValueOnce(Response.json({}))
    const body = { contents: [{ role: 'user', parts: [{ text: '你好'.repeat(2000) }] }] }
    await relayAntigravity('token', body, { ...scope, project: 'project', action })
    const init = mocks.fetch.mock.calls[0]![1]
    const streaming = action === 'streamGenerateContent'
    expect(init.headers['content-encoding']).toBe(streaming ? 'gzip' : undefined)
    expect(init.headers['content-type']).toBe('application/json')
    const payload = streaming ? gunzipSync(init.body).toString('utf8') : init.body
    expect(JSON.parse(payload).request.contents).toEqual(body.contents)
    if (streaming) expect(init.body.length).toBeLessThan(Buffer.byteLength(payload))
  })

  it('sends the native envelope directly to Google with isolated sessions', async () => {
    mocks.fetch.mockResolvedValue(new Response('{}'))
    const body = { contents: [{ role: 'user', parts: [{ text: 'Hello' }] }], stream: true }
    await relayAntigravity('token', body, { ...scope, project: 'project-1', action: 'messages' })
    const [url, init] = mocks.fetch.mock.calls[0]!
    expect(url).toBe('https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse')
    expect(init.headers['user-agent']).toMatch(/^antigravity\/hub\/2\.42\.0 \(aidev_client; os_type=\w+; arch=\w+; cl=1047352452\)$/)
    expect(init.headers['content-encoding']).toBe('gzip')
    const request = JSON.parse(gunzipSync(init.body).toString('utf8'))
    expect(request).toMatchObject({ project: 'project-1', model: scope.model, userAgent: 'antigravity', requestType: 'agent', request: { contents: body.contents, toolConfig: { functionCallingConfig: { mode: 'VALIDATED' } } } })
    expect(request.request.stream).toBeUndefined()
    await relayAntigravity('token', body, { ...scope, apiKeyId: 'key-2', project: 'project-1', action: 'messages' })
    expect(JSON.parse(gunzipSync(mocks.fetch.mock.calls[1]![1].body).toString('utf8')).request.sessionId).not.toBe(request.request.sessionId)
  })

  it('keeps quota exhaustion model scoped and persists a readable snapshot', () => {
    const now = Date.now()
    const { models, quota } = parseAntigravityModels({ models: {
      'gemini-3.8-flash': { quotaInfo: { remainingFraction: 0, resetTime: new Date(now + 3600000).toISOString() } },
      'claude-sonnet-5': { quotaInfo: { remainingFraction: 0.8, resetTime: new Date(now + 7200000).toISOString() } },
    } }, now)
    expect(models).toHaveLength(2)
    expect(quotaPauseUntil(quota, 90, now)).toBeNull()
    expect(quotaWindowPauseUntil(quota.windows[0]!, 90, now)).toBe(now + 3600000)
    expect(quotaWindowPauseUntil(quota.windows[1]!, 90, now)).toBeNull()
    expect(quotaWindowPauseUntil(quota.windows[1]!, 20, now)).toBe(now + 7200000)
    expect(accountQuotaFromMetadata({ quota })).toEqual(quota)
  })
})


it('keeps identically named tool calls isolated between conversations', () => {
  rememberToolSignature({ ...scope, sessionKeyHash: 'conversation-a' }, 'call-0', 'signature-a')
  rememberToolSignature({ ...scope, sessionKeyHash: 'conversation-b' }, 'call-0', 'signature-b')
  expect(recallToolSignature({ ...scope, sessionKeyHash: 'conversation-a' }, 'call-0')).toBe('signature-a')
  expect(recallToolSignature({ ...scope, sessionKeyHash: 'conversation-b' }, 'call-0')).toBe('signature-b')
  expect(recallToolSignature(scope, 'call-0')).toBeUndefined()
})
