import { describe, expect, it } from 'vitest'
import {
  mapGrokModel,
  grokFunctionParametersHaveInvalidUnionRoot,
  normalizeGrokChatCompletionsBody,
  normalizeGrokResponsesBody,
  sanitizeGrokResponsesInput,
  sanitizeGrokResponsesTools,
} from './relay'

describe('mapGrokModel', () => {
  it('resolves bare/aliased names to concrete xAI model ids', () => {
    expect(mapGrokModel('grok')).toBe('grok-4.5')
    expect(mapGrokModel('grok-latest')).toBe('grok-4.5')
    expect(mapGrokModel('grok-build')).toBe('grok-build-0.1')
  })

  it('passes concrete model ids through untouched', () => {
    expect(mapGrokModel('grok-4.6-latest')).toBe('grok-4.6')
    expect(mapGrokModel('grok-4.6')).toBe('grok-4.6')
    expect(mapGrokModel('grok-4.3')).toBe('grok-4.3')
    expect(mapGrokModel('grok-build-0.1')).toBe('grok-build-0.1')
  })

  it('defaults empty/non-string input to the flagship', () => {
    expect(mapGrokModel('')).toBe('grok-4.5')
    expect(mapGrokModel(undefined as unknown as string)).toBe('grok-4.5')
  })
})

describe('normalizeGrokResponsesBody', () => {
  it('forces stream/store and strips unsupported fields, keeping reasoning', () => {
    const out = normalizeGrokResponsesBody({
      model: 'grok-4.5',
      prompt_cache_retention: '24h',
      safety_identifier: 'abc',
      reasoning: { effort: 'high' },
    })
    expect(out.stream).toBe(true)
    expect(out.store).toBe(false)
    expect(out.prompt_cache_retention).toBeUndefined()
    expect(out.safety_identifier).toBeUndefined()
    expect(out.reasoning).toEqual({ effort: 'high' })
  })

  it('drops relay-stamped reasoning before it reaches xAI', () => {
    const user = { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'next' }] }
    const out = normalizeGrokResponsesBody({ model: 'grok-4.5', input: [
      { type: 'reasoning', id: 'rs_qwen', summary: [], encrypted_content: 'mb1:dGhpbms=' }, user,
    ] })
    expect(out.input).toEqual([user])
  })

  it('strips metadata after promoting a structured session to prompt_cache_key', () => {
    const out = normalizeGrokResponsesBody({
      model: 'grok-4.6',
      metadata: { user_id: JSON.stringify({ session_id: 'parent-session' }) },
    })
    expect(out.metadata).toBeUndefined()
    expect(out.prompt_cache_key).toBe('parent-session')
  })

  it('repairs mixed root unions and disables strict mode', () => {
    const out = normalizeGrokResponsesBody({
      model: 'grok-4.6',
      tools: [{
        type: 'function',
        name: 'update',
        strict: true,
        parameters: {
          type: 'object',
          oneOf: [{ type: 'object', properties: {} }, { type: 'null' }],
        },
      }],
    })
    expect(grokFunctionParametersHaveInvalidUnionRoot({
      type: 'object',
      oneOf: [{ type: 'object' }, { type: 'null' }],
    })).toBe(true)
    expect(out.tools).toEqual([{
      type: 'function',
      name: 'update',
      strict: false,
      parameters: { type: 'object', properties: {}, additionalProperties: true },
    }])
  })

  it('preserves an object-only union and does not mutate the input', () => {
    const parameters = {
      type: 'object',
      anyOf: [{ type: 'object', properties: { a: { type: 'string' } } }, { type: 'object' }],
    }
    const tools = [{ type: 'function', name: 'ok', parameters }]
    const out = sanitizeGrokResponsesTools(tools)
    expect(grokFunctionParametersHaveInvalidUnionRoot(parameters)).toBe(false)
    expect(out).toEqual(tools)
    expect(out).not.toBe(tools)
  })

  it('lifts Grok Shell output images into one following user message', () => {
    const input = [
      { type: 'function_call', call_id: 'call_a', name: 'read_file', arguments: '{}' },
      {
        type: 'function_call_output',
        call_id: 'call_a',
        content: 'Read image file: /tmp/a.png',
        images: [{ type: 'image', url: 'data:image/png;base64,QUE=' }],
      },
      {
        type: 'function_call_output',
        call_id: 'call_b',
        output: 'Read image file: /tmp/b.png',
        images: [{ image_url: { url: 'data:image/jpeg;base64,QkI=' } }],
      },
    ]

    const out = sanitizeGrokResponsesInput(input)
    expect(out).toEqual([
      input[0],
      { type: 'function_call_output', call_id: 'call_a', output: 'Read image file: /tmp/a.png' },
      { type: 'function_call_output', call_id: 'call_b', output: 'Read image file: /tmp/b.png' },
      {
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: '[Tool output media for call call_a]' },
          { type: 'input_image', image_url: 'data:image/png;base64,QUE=' },
          { type: 'input_text', text: '[Tool output media for call call_b]' },
          { type: 'input_image', image_url: 'data:image/jpeg;base64,QkI=' },
        ],
      },
    ])
    expect(input[1]).toHaveProperty('images')
  })

  it('extracts structured Grok 1.0.5 output images and keeps its text', () => {
    const out = sanitizeGrokResponsesInput([{
      type: 'function_call_output',
      call_id: 'call_read',
      output: [
        { type: 'input_text', text: 'Read image file: /tmp/example.png' },
        { type: 'input_image', detail: 'auto', image_url: 'data:image/png;base64,QUE=' },
      ],
    }])

    expect(out).toEqual([
      {
        type: 'function_call_output',
        call_id: 'call_read',
        output: 'Read image file: /tmp/example.png',
      },
      {
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: '[Tool output media for call call_read]' },
          { type: 'input_image', image_url: 'data:image/png;base64,QUE=' },
        ],
      },
    ])
  })

  it('drops empty image data and flushes valid media before the next turn', () => {
    const out = sanitizeGrokResponsesInput([
      {
        type: 'function_call_output',
        call_id: 'call_read',
        output: 'done',
        images: [
          { url: 'data:image/png;base64,' },
          { url: 'https://example.com/result.png' },
        ],
      },
      { type: 'message', role: 'user', content: 'continue' },
    ])

    expect(out).toEqual([
      { type: 'function_call_output', call_id: 'call_read', output: 'done' },
      {
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: '[Tool output media for call call_read]' },
          { type: 'input_image', image_url: 'https://example.com/result.png' },
        ],
      },
      { type: 'message', role: 'user', content: 'continue' },
    ])
  })

  it('normalizes reasoning items by ensuring summary array, dropping content:null, and stripping hollow shells', () => {
    const out = sanitizeGrokResponsesInput([
      { type: 'reasoning', id: 'rs_hollow', content: null },
      { type: 'reasoning', id: 'rs_empty_summary', summary: [] },
      { type: 'reasoning', id: 'rs_encrypted', encrypted_content: 'gAAAA-grok', content: null },
      { type: 'reasoning', id: 'rs_with_summary', summary: [{ type: 'summary_text', text: 'plan' }], content: null },
      { type: 'message', role: 'user', content: 'continue' },
    ])
    expect(out).toEqual([
      { type: 'reasoning', id: 'rs_encrypted', encrypted_content: 'gAAAA-grok', summary: [] },
      { type: 'reasoning', id: 'rs_with_summary', summary: [{ type: 'summary_text', text: 'plan' }] },
      { type: 'message', role: 'user', content: 'continue' },
    ])
  })
})

describe('normalizeGrokChatCompletionsBody', () => {
  it('requests usage on streamed responses', () => {
    const out = normalizeGrokChatCompletionsBody({ model: 'grok-4.3', stream: true })
    expect(out.stream_options).toEqual({ include_usage: true })
  })

  it('leaves non-streaming bodies without stream_options', () => {
    const out = normalizeGrokChatCompletionsBody({ model: 'grok-4.3' })
    expect(out.stream_options).toBeUndefined()
  })
})


it('does not send unsupported external_web_access to Grok Chat', () => {
  const body = { external_web_access: true, messages: [], stream: true }
  expect(normalizeGrokChatCompletionsBody(body).external_web_access).toBeUndefined()
  expect(body.external_web_access).toBe(true)
})
