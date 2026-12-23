import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  codexBetaHeader,
  deriveResponsesHeaderPromptCacheKey,
  normalizeOpenaiResponsesBody,
  relayOpenaiResponses,
} from './relay'
import { isEmptyResponsesHeartbeatBlock } from './sse'

afterEach(() => vi.unstubAllGlobals())

describe('codexBetaHeader', () => {
  it('keeps the default when the caller sends no beta', () => {
    expect(codexBetaHeader()).toBe('responses=experimental')
    expect(codexBetaHeader({ 'openai-beta': ' , ' })).toBe('responses=experimental')
  })
  it('forwards caller tokens such as the multi-agent beta', () => {
    expect(codexBetaHeader({ 'openai-beta': 'responses_multi_agent=v1' })).toBe('responses_multi_agent=v1')
  })
  it('merges repeated header values and removes duplicates', () => {
    expect(codexBetaHeader({ 'openai-beta': ['responses_multi_agent=v1, responses=experimental', 'future=v2,responses_multi_agent=v1'] }))
      .toBe('responses_multi_agent=v1, responses=experimental, future=v2')
  })
})

describe('normalizeOpenaiResponsesBody', () => {
  it('removes only top-level Codex-incompatible fields and placeholder tool declarations', () => {
    const valid = [{ type: 'web_search' }, { type: 'future_tool' }, { name: 'legacy' },
      { type: 'function', name: 'test', parameters: { type: 'object', properties: { max_tool_calls: { type: 'integer' } } } }]
    const request = { tools: [null, ...valid, { type: ' None ' }, { type: 'NULL' }, { type: null }, { type: ' ' }],
      tool_choice: 'none', max_tool_calls: 3, max_output_tokens: 512 }
    const result = normalizeOpenaiResponsesBody(request)
    expect(result).not.toHaveProperty('max_tool_calls')
    expect(result).toMatchObject({ tools: valid, tool_choice: 'none', max_output_tokens: 512 })
    expect(result.tools).toEqual(valid)
    expect(request.tools).toHaveLength(9)
    expect(normalizeOpenaiResponsesBody({ tools: [{ type: 'null' }] })).not.toHaveProperty('tools')
  })
  it.each(['ccswitch-openai-reasoning-v1:eyJ0ZXh0IjoieCJ9', '  ccswitch-openai-reasoning-v1:bad-payload  '])(
    'does not forward a foreign CC Switch reasoning envelope as native ciphertext', encrypted_content => {
      const native = { type: 'reasoning', encrypted_content: 'gAAAA-native', summary: [] }
      const call = { type: 'function_call', name: 'shell', call_id: 'call-1', arguments: '{}' }
      const output = { type: 'function_call_output', call_id: 'call-1', output: 'Done' }
      expect(normalizeOpenaiResponsesBody({ input: [{ type: 'reasoning', encrypted_content }, native, call, output] }).input)
        .toEqual([native, call, output])
    },
  )
  it('drops relay-stamped reasoning that OpenAI cannot decrypt, keeping its own', () => {
    const own = { type: 'reasoning', id: 'rs_own', summary: [], encrypted_content: 'gAAAA-openai' }
    const user = { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'next' }] }
    const result = normalizeOpenaiResponsesBody({ model: 'gpt-5.5', input: [
      { type: 'reasoning', id: 'rs_qwen', summary: [{ type: 'summary_text', text: 'think' }], encrypted_content: 'mb1:dGhpbms=' },
      own, user,
    ] })
    expect(result.input).toEqual([own, user])
  })

  it('adapts Astra sampling and reasoning without dropping native continuation items', () => {
    const input = [{ type: 'configuration_update', reasoning: { effort: 'high' } }]
    const body = { model: 'gpt-6-astra', temperature: 0.5, top_p: 0.9, top_logprobs: 3,
      reasoning: { effort: 'none' }, include: ['message.output_text.logprobs', 'reasoning.encrypted_content'],
      service_tier: 'priority', input }
    const result = normalizeOpenaiResponsesBody(body)
    expect(result).toMatchObject({ reasoning: { effort: 'low' }, service_tier: 'priority', input,
      include: ['reasoning.encrypted_content'] })
    expect(result).not.toHaveProperty('temperature')
    expect(result).not.toHaveProperty('top_p')
    expect(body.reasoning.effort).toBe('none')
  })
  it.each(['none', 'minimal'])('rejects GPT-6.1 Sol and GPT-6.2 reasoning effort %s instead of raising it', effort => {
    for (const model of ['gpt-6.1-sol', 'gpt-6-1-sol', 'gpt-6.2-sol', 'gpt-6-2-sol', 'gpt-6.2-astra', 'gpt-6-2-astra']) {
      expect(() => normalizeOpenaiResponsesBody({ model, input: 'hi', reasoning: { effort } }))
        .toThrow(expect.objectContaining({ code: 'unsupported_reasoning_effort', statusCode: 400 }))
    }
  })
  it('passes GPT-6.1 Sol and GPT-6.2 supported efforts through and strips sampling/logprobs for GPT-6.2', () => {
    for (const model of ['gpt-6.1-sol', 'gpt-6.2-sol', 'gpt-6.2-astra']) {
      for (const effort of ['low', 'medium', 'high', 'xhigh', 'max']) {
        expect(normalizeOpenaiResponsesBody({ model, input: 'hi', reasoning: { effort } }))
          .toMatchObject({ reasoning: { effort } })
      }
      expect(normalizeOpenaiResponsesBody({ model, input: 'hi' })).not.toHaveProperty('reasoning')
    }
    for (const model of ['gpt-6.2-sol', 'gpt-6.2-astra']) {
      const normalized = normalizeOpenaiResponsesBody({
        model,
        input: 'hi',
        temperature: 0.4,
        top_p: 0.8,
        logprobs: true,
        top_logprobs: 5,
        include: ['message.output_text.logprobs', 'reasoning.encrypted_content'],
      })
      expect(normalized).not.toHaveProperty('temperature')
      expect(normalized).not.toHaveProperty('top_p')
      expect(normalized).not.toHaveProperty('logprobs')
      expect(normalized).not.toHaveProperty('top_logprobs')
      expect(normalized.include).toEqual(['reasoning.encrypted_content'])
    }
    expect(normalizeOpenaiResponsesBody({ model: 'gpt-6-sol', input: 'hi', reasoning: { effort: 'none' } }))
      .toMatchObject({ reasoning: { effort: 'none' } })
  })
  it('converts string input and applies Codex-required defaults', () => {
    const body = normalizeOpenaiResponsesBody({
      model: 'gpt-5.4',
      input: 'hello',
      max_output_tokens: 100,
      parallel_tool_calls: true,
    })

    expect(body).toMatchObject({
      model: 'gpt-5.4',
      stream: true,
      store: false,
      instructions: 'You are Codex, a helpful AI coding assistant.',
    })
    expect(body.input).toEqual([{ role: 'user', content: [{ type: 'input_text', text: 'hello' }] }])
    expect(body.max_output_tokens).toBe(100)
    expect(body).not.toHaveProperty('parallel_tool_calls')
  })

  it('strips explicit image_generation tools and image tool_choice', () => {
    const body = normalizeOpenaiResponsesBody({
      model: 'gpt-5.4',
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'draw' }] }],
      tools: [
        { type: 'function', name: 'shell', parameters: { type: 'object' } },
        { type: 'image_generation', format: 'jpeg' },
      ],
      tool_choice: { type: 'image_generation' },
    })

    expect(body.tools).toEqual([{ type: 'function', name: 'shell', parameters: { type: 'object' } }])
    expect(body).not.toHaveProperty('tool_choice')
  })

  it('removes the tools key when only image_generation was present', () => {
    const body = normalizeOpenaiResponsesBody({
      model: 'gpt-5.4',
      input: 'draw',
      tools: [{ type: 'image_generation' }],
      tool_choice: { type: 'function', function: { name: 'image_generation' } },
    })

    expect(body).not.toHaveProperty('tools')
    expect(body).not.toHaveProperty('tool_choice')
  })

  it('preserves explicit image_generation tools when enabled', () => {
    const body = normalizeOpenaiResponsesBody({
      model: 'gpt-5.4',
      input: 'draw',
      tools: [{ type: 'image_generation', model: 'gpt-image-2' }],
      tool_choice: { type: 'image_generation' },
    }, { allowImageGeneration: true })

    expect(body.tools).toEqual([{ type: 'image_generation', model: 'gpt-image-2' }])
    expect(body.tool_choice).toEqual({ type: 'image_generation' })
  })

  it('normalizes null function parameters in native Responses tools', () => {
    const body = normalizeOpenaiResponsesBody({
      model: 'gpt-5.5',
      input: 'hello',
      tools: [{ type: 'function', name: 'lookup', parameters: null }],
    })

    expect(body.tools).toEqual([
      { type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } },
    ])
  })

  it('repairs a null JSON-schema type without dropping the rest of the schema', () => {
    const body = normalizeOpenaiResponsesBody({
      model: 'gpt-5.5',
      input: 'hello',
      tools: [{
        type: 'function',
        name: 'lookup',
        parameters: { type: null, properties: { query: { type: 'string' } } },
      }],
    })

    expect(body.tools).toEqual([{
      type: 'function',
      name: 'lookup',
      parameters: { type: 'object', properties: { query: { type: 'string' } } },
    }])
  })

  it('retypes known custom/tool-search item IDs before replaying history', () => {
    const original = {
      model: 'gpt-5.5',
      input: [
        { type: 'custom_tool_call', id: 'fc_custom-1', input: '{}' },
        { type: 'custom_tool_call_output', id: 'fc_output-1', call_id: 'call-1', output: '{}' },
        { type: 'tool_search_call', id: 'ctc_search-1', arguments: '{}' },
        { type: 'tool_search_output', id: 'fc_search-output-1', call_id: 'call-2', output: '{}' },
        { type: 'message', id: 'message-1' },
      ],
    }

    const body = normalizeOpenaiResponsesBody(original)

    expect(body.input).toEqual([
      { type: 'custom_tool_call', id: 'ctc_custom-1', input: '{}' },
      { type: 'custom_tool_call_output', id: 'ctco_output-1', call_id: 'call-1', output: '{}' },
      { type: 'tool_search_call', id: 'tsc_search-1', arguments: '{}' },
      { type: 'tool_search_output', id: 'tso_search-output-1', call_id: 'call-2', output: '{}' },
      { type: 'message', id: 'message-1' },
    ])
    expect(original.input?.[0]).toEqual({ type: 'custom_tool_call', id: 'fc_custom-1', input: '{}' })
  })

  it('compacts UUID-shaped additional_tools declaration IDs and updates references while leaving opaque IDs alone', () => {
    const uuidId = 'at_12345678-9abc-def0-1234-56789abcdef0'
    const compactId = 'at_123456789abcdef0123456789abcdef0'
    const original = {
      model: 'gpt-6.2-sol',
      input: [
        { type: 'additional_tools', id: uuidId, tools: [{ type: 'function', name: 'lookup' }] },
        { type: 'additional_tools', id: 'at_opaque_custom_id', tools: [] },
        { type: 'tool_search_call', id: 'tsc_1', additional_tools_id: uuidId, arguments: '{}' },
        { type: 'tool_search_output', id: 'tso_1', declaration_id: uuidId, output: '[]' },
      ],
    }

    const body = normalizeOpenaiResponsesBody(original)

    expect(body.input).toEqual([
      { type: 'additional_tools', id: compactId, tools: [{ type: 'function', name: 'lookup' }] },
      { type: 'additional_tools', id: 'at_opaque_custom_id', tools: [] },
      { type: 'tool_search_call', id: 'tsc_1', additional_tools_id: compactId, arguments: '{}' },
      { type: 'tool_search_output', id: 'tso_1', declaration_id: compactId, output: '[]' },
    ])
    expect((original.input[0] as Record<string, unknown>).id).toBe(uuidId)
  })

  describe('web_search_call history', () => {
    const searchHistory = [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'look it up' }] },
      { type: 'web_search_call', id: 'ws_1', status: 'completed', action: { type: 'search', query: 'q' } },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'found' }] },
    ]
    const cachedSearch = { type: 'web_search', external_web_access: false }

    it('declares a cached-only web_search for a tool-less compaction and keeps it uncallable', () => {
      const original = { model: 'gpt-5.5', input: searchHistory, tools: [] as unknown[] }
      const body = normalizeOpenaiResponsesBody(original)
      expect(body.tools).toEqual([cachedSearch])
      expect(body.tool_choice).toBe('none')
      expect(original.tools).toEqual([])
    })

    it.each([undefined, null, 'auto', 'none'])('pins tool_choice %s to none when no tools were declared', choice => {
      expect(normalizeOpenaiResponsesBody({ model: 'gpt-5.5', input: searchHistory, tool_choice: choice }).tool_choice).toBe('none')
    })

    it('appends to caller tools without touching their tool_choice', () => {
      const lookup = { type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } }
      const body = normalizeOpenaiResponsesBody({ model: 'gpt-5.5', input: searchHistory, tools: [lookup], tool_choice: 'auto' })
      expect(body.tools).toEqual([lookup, cachedSearch])
      expect(body.tool_choice).toBe('auto')
    })

    it('leaves an explicit non-none tool_choice alone', () => {
      expect(normalizeOpenaiResponsesBody({ model: 'gpt-5.5', input: searchHistory, tool_choice: 'required' }).tool_choice).toBe('required')
    })

    it.each([
      ['top-level tools', { tools: [{ type: 'web_search_preview' }] }],
      ['an additional_tools item', { input: [...searchHistory, { type: 'additional_tools', role: 'developer', tools: [{ type: 'web_search' }] }] }],
    ])('does not redeclare web_search already present in %s', (_where, extra) => {
      const body = normalizeOpenaiResponsesBody({ model: 'gpt-5.5', input: searchHistory, ...extra })
      expect((body.tools as unknown[] | undefined)?.filter(tool => (tool as { type: string }).type.startsWith('web_search'))?.length ?? 0)
        .toBe('tools' in extra ? 1 : 0)
      expect(body).not.toHaveProperty('tool_choice')
    })

    it('leaves requests without web_search_call history unchanged', () => {
      const body = normalizeOpenaiResponsesBody({ model: 'gpt-5.5', input: 'hello', tools: [] })
      expect(body.tools).toEqual([])
      expect(body).not.toHaveProperty('tool_choice')
    })
  })

  describe('Sub2API v0.2.30-v0.2.31 Codex compatibility', () => {
    it('preserves numeric max_output_tokens while removing explicit null', () => {
      expect(normalizeOpenaiResponsesBody({ model: 'gpt-5.4', input: 'hi', max_output_tokens: 2048 }).max_output_tokens).toBe(2048)
      expect(normalizeOpenaiResponsesBody({ model: 'gpt-5.4', input: 'hi', max_output_tokens: null })).not.toHaveProperty('max_output_tokens')
    })

    it('strips prompt_cache_breakpoint and internal_chat_message_metadata_passthrough across body and input', () => {
      const original = {
        model: 'gpt-5.4',
        prompt_cache_breakpoint: true,
        input: [
          {
            type: 'message',
            role: 'user',
            prompt_cache_breakpoint: 'ephemeral',
            internal_chat_message_metadata_passthrough: { trace: 1 },
            content: [
              { type: 'input_text', text: 'hello', prompt_cache_breakpoint: true },
            ],
          },
        ],
      }
      const body = normalizeOpenaiResponsesBody(original)
      expect(body).not.toHaveProperty('prompt_cache_breakpoint')
      expect(body.input).toEqual([
        {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'hello' }],
        },
      ])
    })

    it('keeps GPT-6.2/6.3 system messages in input as developer and uses a cacheable developer default prefix', () => {
      const rewritten = normalizeOpenaiResponsesBody({
        model: 'gpt-6.3-astra',
        input: [
          { type: 'message', role: 'system', content: [{ type: 'input_text', text: 'Stay concise.' }] },
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Hi' }] },
        ],
      })
      expect(rewritten.instructions).toBe('')
      expect(rewritten.input).toEqual([
        { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Stay concise.' }] },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Hi' }] },
      ])

      const withLeadingDeclarations = normalizeOpenaiResponsesBody({
        model: 'gpt-6.2-sol',
        input: [
          { type: 'additional_tools', id: 'at_1', tools: [] },
          { type: 'configuration_update', reasoning: { effort: 'high' } },
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Hi' }] },
        ],
      })
      expect(withLeadingDeclarations.instructions).toBe('')
      expect(withLeadingDeclarations.input).toEqual([
        { type: 'additional_tools', id: 'at_1', tools: [] },
        { type: 'configuration_update', reasoning: { effort: 'high' } },
        { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'You are Codex, a helpful AI coding assistant.' }] },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Hi' }] },
      ])

      const continuation = normalizeOpenaiResponsesBody({
        model: 'gpt-6.3-astra',
        previous_response_id: 'resp_prev',
        input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Next' }] }],
      })
      expect(continuation.instructions).toBe('')
      expect(continuation.input).toEqual([{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Next' }] }])
    })

    it('derives missing prompt_cache_key from explicit session headers and aligns outbound session_id', async () => {
      const derivedA = deriveResponsesHeaderPromptCacheKey('key-1', { session_id: 'sess-alpha' })
      const derivedB = deriveResponsesHeaderPromptCacheKey('key-1', { session_id: 'sess-alpha' })
      const derivedOtherKey = deriveResponsesHeaderPromptCacheKey('key-2', { session_id: 'sess-alpha' })
      expect(derivedA).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
      expect(derivedA).toBe(derivedB)
      expect(derivedA).not.toBe(derivedOtherKey)
      expect(deriveResponsesHeaderPromptCacheKey('key-1', {})).toBeNull()

      const fetchMock = vi.fn(async () => new Response('data: [DONE]\n\n'))
      vi.stubGlobal('fetch', fetchMock)
      await relayOpenaiResponses('oauth-token', { model: 'gpt-5.4', input: 'hi' }, {
        apiKeyId: 'key-1',
        clientHeaders: { 'x-session-id': 'sess-alpha' },
      })
      const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
      const sentBody = JSON.parse(String(init.body))
      const sentHeaders = init.headers as Record<string, string>
      expect(sentBody.prompt_cache_key).toBe(derivedA)
      expect(sentHeaders.session_id).toBe(derivedA)

      // Never overwrite an explicit client prompt_cache_key.
      const kept = normalizeOpenaiResponsesBody(
        { model: 'gpt-5.4', input: 'hi', prompt_cache_key: 'client-key' },
        { apiKeyId: 'key-1', clientHeaders: { session_id: 'sess-alpha' } },
      )
      expect(kept.prompt_cache_key).toBe('client-key')
    })

    it('recognizes empty Responses SSE heartbeat frames without matching payload events', () => {
      expect(isEmptyResponsesHeartbeatBlock('data:')).toBe(true)
      expect(isEmptyResponsesHeartbeatBlock('data:   ')).toBe(true)
      expect(isEmptyResponsesHeartbeatBlock('event: keepalive\ndata:')).toBe(true)
      expect(isEmptyResponsesHeartbeatBlock(': ping\nevent: ping\nid: 1\nretry: 1000\ndata')).toBe(true)
      expect(isEmptyResponsesHeartbeatBlock('data: {"type":"response.created"}')).toBe(false)
      expect(isEmptyResponsesHeartbeatBlock('event: response.failed\ndata:')).toBe(false)
      expect(isEmptyResponsesHeartbeatBlock(': comment only')).toBe(false)
    })
  })
})
