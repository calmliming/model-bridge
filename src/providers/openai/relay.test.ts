import { describe, expect, it } from 'vitest'

import { codexBetaHeader, normalizeOpenaiResponsesBody } from './relay'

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
    expect(body).not.toHaveProperty('max_output_tokens')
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
})
