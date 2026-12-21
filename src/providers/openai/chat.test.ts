import { describe, expect, it } from 'vitest'
import {
  buildResponsesErrorEvents,
  chatCompletionsToResponses,
  createChatCompletionStreamParser,
  createOpenaiChatCompletionsStreamTransform,
  inspectResponsesSseTerminalFailure,
  isOpenAIStreamDeterministicClientError,
  parseChatCompletionUsage,
  responsesSseEmptyCompletionReason,
  responsesSseToChatCompletion,
  responsesStreamStartVerdict,
} from './chat'

describe('cache-write TTL in Chat billing', () => {
  const details = { cache_write_tokens: 25, cache_write_tokens_details: { ttl_30m_tokens: 5, ttl_12h_tokens: 20 } }

  it('preserves the split when buffering Responses as Chat Completions', () => {
    const event = { type: 'response.completed', response: {
      usage: { input_tokens: 30, output_tokens: 2, input_tokens_details: details },
    } }
    const { usage } = responsesSseToChatCompletion(`data: ${JSON.stringify(event)}\n\n`, 'gpt-6.1-terra')
    expect(usage).toMatchObject({ inputTokens: 5, outputTokens: 2, cacheCreateTokens: 25, cacheCreate12hTokens: 20 })
  })

  it('preserves the split for direct Chat JSON and SSE usage', () => {
    const chunk = { usage: { prompt_tokens: 30, completion_tokens: 2, prompt_tokens_details: details } }
    expect(parseChatCompletionUsage(chunk)).toMatchObject({ inputTokens: 5, cacheCreate12hTokens: 20 })
    const parser = createChatCompletionStreamParser()
    parser.feed(chunk)
    expect(parser.result()).toMatchObject({ cacheCreateTokens: 25, cacheCreate12hTokens: 20 })
  })

  it('clears a previous 1h split if a new usage snapshot cannot reconcile it', () => {
    const parser = createChatCompletionStreamParser()
    const promptDetails = {
      cache_creation_input_tokens: 25,
      cache_creation: { ephemeral_5m_input_tokens: 5, ephemeral_1h_input_tokens: 20 },
    }
    parser.feed({ usage: { prompt_tokens: 30, completion_tokens: 2, prompt_tokens_details: promptDetails } })
    expect(parser.result()).toMatchObject({ cacheCreateTokens: 25, cacheCreate1hTokens: 20 })
    parser.feed({ usage: { prompt_tokens: 23, completion_tokens: 2, prompt_tokens_details: promptDetails } })
    expect(parser.result().cacheCreateTokens).toBe(23)
    expect(parser.result().cacheCreate1hTokens).toBeUndefined()
  })
})

describe('chatCompletionsToResponses', () => {
  it('converts system and user messages into a Responses request', () => {
    const out = chatCompletionsToResponses({
      model: 'gpt-5.5',
      messages: [
        { role: 'system', content: 'Be brief.' },
        { role: 'user', content: 'Say hi' },
      ],
      temperature: 0.2,
      max_tokens: 64,
    })

    expect(out).toMatchObject({
      model: 'gpt-5.5',
      instructions: 'Be brief.',
      stream: true,
      store: false,
      max_output_tokens: 64,
    })
    // gpt-5.5 is a reasoning model: the Responses API rejects sampling params.
    expect(out).not.toHaveProperty('temperature')
    expect(out.input).toEqual([
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Say hi' }] },
    ])
  })

  it('keeps mid-conversation system turns in chronological order as developer items and forwards response_format', () => {
    const out = chatCompletionsToResponses({
      model: 'gpt-6.1-sol',
      messages: [
        { role: 'system', content: 'Leading instruction' },
        { role: 'user', content: 'Step 1' },
        { role: 'system', content: 'Mid-turn hook reminder' },
        { role: 'user', content: 'Step 2' },
      ],
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'answer', schema: { type: 'object', properties: { ok: { type: 'boolean' } } } },
      },
    })
    expect(out.instructions).toBe('Leading instruction')
    expect(out.input).toEqual([
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Step 1' }] },
      { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Mid-turn hook reminder' }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Step 2' }] },
    ])
    expect(out.text).toEqual({
      format: {
        type: 'json_schema',
        name: 'answer',
        schema: { type: 'object', properties: { ok: { type: 'boolean' } } },
        strict: false,
      },
    })

    // GPT-6.2/6.3 keep even leading system prompts in input as cacheable developer messages.
    const gpt62 = chatCompletionsToResponses({
      model: 'gpt-6.2-sol',
      messages: [
        { role: 'system', content: 'Leading instruction' },
        { role: 'user', content: 'Step 1' },
        { role: 'system', content: 'Mid-turn hook reminder' },
        { role: 'user', content: 'Step 2' },
      ],
    })
    expect(gpt62).not.toHaveProperty('instructions')
    expect(gpt62.input).toEqual([
      { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Leading instruction' }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Step 1' }] },
      { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Mid-turn hook reminder' }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Step 2' }] },
    ])

    const strictTrue = chatCompletionsToResponses({
      model: 'gpt-6.2-sol',
      messages: [{ role: 'user', content: 'Hi' }],
      response_format: { type: 'json_schema', json_schema: { name: 'a', schema: {}, strict: true } },
    })
    expect(strictTrue.text).toEqual({ format: { type: 'json_schema', name: 'a', schema: {}, strict: true } })
  })

  it('keeps sampling params only where the target model accepts them', () => {
    const base = { messages: [{ role: 'user', content: 'Hi' }], temperature: 0.3, top_p: 0.9 }
    for (const model of ['gpt-5.4', 'gpt-5.6-sol', 'gpt-6-astra', 'gpt-6.1-sol', 'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6-sol', 'gpt-7']) {
      const out = chatCompletionsToResponses({ ...base, model })
      expect(out).not.toHaveProperty('temperature')
      expect(out).not.toHaveProperty('top_p')
    }
    for (const model of ['gpt-4.1', 'gpt-4o', 'gpt-image-1', 'custom-model']) {
      expect(chatCompletionsToResponses({ ...base, model })).toMatchObject({ temperature: 0.3, top_p: 0.9 })
    }
    // GPT-6 Sol/Luna accept sampling controls with reasoning turned off.
    for (const model of ['gpt-6-sol', 'gpt-6-luna']) {
      expect(chatCompletionsToResponses({ ...base, model, reasoning_effort: 'none' })).toMatchObject({ temperature: 0.3, top_p: 0.9 })
      expect(chatCompletionsToResponses({ ...base, model, reasoning_effort: 'low' })).not.toHaveProperty('temperature')
    }
    for (const model of ['gpt-6.1-sol', 'gpt-6.2-sol', 'gpt-6.2-astra']) {
      expect(chatCompletionsToResponses({ ...base, model, reasoning_effort: 'none' })).not.toHaveProperty('temperature')
    }
  })

  it('converts assistant tool calls and tool results into Responses items', () => {
    const out = chatCompletionsToResponses({
      model: 'gpt-5.5',
      messages: [
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: 'call_1',
              type: 'function',
              function: { name: 'lookup', arguments: '{"q":"hi"}' },
            },
          ],
        },
        { role: 'tool', tool_call_id: 'call_1', content: 'result' },
      ],
    })

    expect(out.input).toEqual([
      {
        type: 'function_call',
        call_id: 'call_1',
        name: 'lookup',
        arguments: '{"q":"hi"}',
      },
      { type: 'function_call_output', call_id: 'call_1', output: 'result' },
    ])
  })

  it('normalizes null tool parameters for the Codex schema', () => {
    const out = chatCompletionsToResponses({
      model: 'gpt-5.5',
      messages: [{ role: 'user', content: 'use the tool' }],
      tools: [{ type: 'function', function: { name: 'lookup', parameters: null } }],
    })

    expect(out.tools).toEqual([
      { type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } },
    ])
  })

  it('preserves image and file content when converting vision chat requests', () => {
    const out = chatCompletionsToResponses({
      model: 'deepseek-v4-flash-vision-exp',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Read this image.' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,abc', detail: 'low' } },
            { type: 'file', file_id: 'file-api-123' },
          ],
        },
      ],
    })

    expect(out.input).toEqual([
      {
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: 'Read this image.' },
          { type: 'input_image', image_url: 'data:image/png;base64,abc', detail: 'low' },
          { type: 'input_image', file_id: 'file-api-123' },
        ],
      },
    ])
  })

  it('flattens a named Chat tool_choice into the Responses shape', () => {
    const convert = (tool_choice: unknown) =>
      chatCompletionsToResponses({ model: 'gpt-5.5', messages: [{ role: 'user', content: 'hi' }], tool_choice }).tool_choice

    expect(convert({ type: 'function', function: { name: 'lookup' } })).toEqual({ type: 'function', name: 'lookup' })
    expect(convert({ type: 'function', name: 'lookup' })).toEqual({ type: 'function', name: 'lookup' })
    expect(convert('required')).toBe('required')
    expect(convert({ type: 'allowed_tools', mode: 'auto', tools: [] })).toEqual({ type: 'allowed_tools', mode: 'auto', tools: [] })
  })

  it('carries chat user isolation into Responses user', () => {
    expect(chatCompletionsToResponses({
      model: 'deepseek-v4-flash',
      user_id: 'tenant-user',
      messages: [{ role: 'user', content: 'hi' }],
    })).toMatchObject({ user: 'tenant-user' })
  })
})

describe('responsesSseToChatCompletion', () => {
  it('buffers Responses text deltas into a non-stream Chat Completion', () => {
    const sse = [
      'data: {"type":"response.created","response":{"id":"resp_1","model":"gpt-5.5","created_at":123}}',
      '',
      'data: {"type":"response.output_text.delta","delta":"hel"}',
      '',
      'data: {"type":"response.output_text.delta","delta":"lo"}',
      '',
      'data: {"type":"response.completed","response":{"usage":{"input_tokens":3,"output_tokens":2,"input_tokens_details":{"cached_tokens":1}}}}',
      '',
      '',
    ].join('\n')

    const result = responsesSseToChatCompletion(sse, 'fallback')

    expect(result.body).toMatchObject({
      id: 'resp_1',
      object: 'chat.completion',
      created: 123,
      model: 'gpt-5.5',
      choices: [{ message: { role: 'assistant', content: 'hello' }, finish_reason: 'stop' }],
      usage: {
        prompt_tokens: 3,
        completion_tokens: 2,
        total_tokens: 5,
        prompt_tokens_details: { cached_tokens: 1 },
      },
    })
    expect(result.usage).toEqual({
      inputTokens: 2,
      outputTokens: 2,
      reasoningTokens: 0,
      cacheCreateTokens: 0,
      cacheReadTokens: 1,
    })
  })

  it('keeps a streamed refusal as message.refusal', () => {
    const sse = [
      'data: {"type":"response.refusal.delta","delta":"I can\'t "}',
      '',
      'data: {"type":"response.refusal.delta","delta":"help with that."}',
      '',
      'data: {"type":"response.completed","response":{"output":[{"type":"message","content":[{"type":"refusal","refusal":"I can\'t help with that."}]}],"usage":{"input_tokens":3,"output_tokens":6}}}',
      '',
      '',
    ].join('\n')

    expect(responsesSseToChatCompletion(sse, 'gpt-5.5').body).toMatchObject({
      choices: [{ message: { role: 'assistant', content: null, refusal: "I can't help with that." }, finish_reason: 'stop' }],
    })
  })

  it('recovers a refusal from the terminal output when no deltas were sent', () => {
    const sse = [
      'data: {"type":"response.completed","response":{"output":[{"type":"message","content":[{"type":"refusal","refusal":"No."}]}]}}',
      '',
      '',
    ].join('\n')

    const message = (responsesSseToChatCompletion(sse, 'gpt-5.5').body as { choices: Array<{ message: Record<string, unknown> }> })
      .choices[0]!.message
    expect(message).toEqual({ role: 'assistant', content: null, refusal: 'No.' })
  })

  it('buffers Responses function calls into Chat Completion tool calls', () => {
    const sse = [
      'data: {"type":"response.completed","response":{"id":"resp_1","model":"gpt-5.5","created_at":123,"output":[{"type":"function_call","call_id":"call_1","name":"lookup","arguments":"{}"}]}}',
      '',
      '',
    ].join('\n')

    const result = responsesSseToChatCompletion(sse, 'fallback')

    expect(result.body).toMatchObject({
      choices: [
        {
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'call_1',
                type: 'function',
                function: { name: 'lookup', arguments: '{}' },
              },
            ],
          },
          finish_reason: 'tool_calls',
        },
      ],
    })
  })

  it('maps a truncated response.incomplete with content to finish_reason length', () => {
    const sse = [
      'data: {"type":"response.output_text.delta","delta":"partial answer"}',
      '',
      'data: {"type":"response.incomplete","response":{"id":"resp_1","model":"gpt-5.6-sol","created_at":123,"incomplete_details":{"reason":"max_output_tokens"}}}',
      '',
      '',
    ].join('\n')

    const result = responsesSseToChatCompletion(sse, 'fallback')

    expect(result.status).toBeUndefined()
    expect(result.body).toMatchObject({
      choices: [
        {
          message: { role: 'assistant', content: 'partial answer' },
          finish_reason: 'length',
        },
      ],
    })
  })

  it('maps a content_filter response.incomplete to finish_reason content_filter', () => {
    const sse = [
      'data: {"type":"response.output_text.delta","delta":"cut"}',
      '',
      'data: {"type":"response.incomplete","response":{"incomplete_details":{"reason":"content_filter"}}}',
      '',
      '',
    ].join('\n')

    const result = responsesSseToChatCompletion(sse, 'fallback')

    expect(result.body).toMatchObject({
      choices: [{ finish_reason: 'content_filter' }],
    })
  })

  it('surfaces a mid-stream response.failed as an error body, not a hollow success', () => {
    const sse = [
      'data: {"type":"response.created","response":{"id":"resp_1","model":"gpt-5.6-sol","created_at":123}}',
      '',
      'data: {"type":"response.failed","response":{"error":{"code":"server_error","message":"boom"}}}',
      '',
      '',
    ].join('\n')

    const result = responsesSseToChatCompletion(sse, 'fallback')

    expect(result.status).toBe('error')
    expect(result.httpStatus).toBe(502)
    expect(result.body).toEqual({
      error: { message: 'boom', type: 'server_error', code: 'server_error' },
    })
  })

  it('maps a rate-limit terminal to HTTP 429 for buffered clients', () => {
    const result = responsesSseToChatCompletion([
      'data: {"type":"response.failed","response":{"error":{"code":"server_error","message":"capacity unavailable"}}}',
      '',
    ].join('\n'), 'fallback')
    expect(result.httpStatus).toBe(429)
  })

  it.each([
    { type: 'response.failed', response: { error: { status: 403, message: 'denied' } } },
    { type: 'error', error: { status_code: '403', message: 'denied' } },
    { type: 'error', status: 403, message: 'denied' },
  ])('preserves the embedded status for %j', event => {
    const result = responsesSseToChatCompletion(`data: ${JSON.stringify(event)}\n\n`, 'fallback')
    expect(result).toMatchObject({ status: 'error', httpStatus: 403, body: { error: { message: 'denied' } } })
  })
})

describe('inspectResponsesSseTerminalFailure', () => {
  it('finds a retryable response.failed before any visible output', () => {
    const failure = inspectResponsesSseTerminalFailure([
      'data: {"type":"response.created","response":{"id":"r1"}}',
      '',
      'data: {"type":"response.failed","response":{"error":{"code":"server_error","message":"capacity unavailable"}}}',
      '',
    ].join('\n'))

    expect(failure).toMatchObject({
      terminalType: 'response.failed',
      code: 'server_error',
      message: 'capacity unavailable',
      hasOutput: false,
    })
  })

  it('marks a failure after output as unsafe for failover', () => {
    const failure = inspectResponsesSseTerminalFailure([
      'data: {"type":"response.output_text.delta","delta":"partial"}',
      '',
      'data: {"type":"response.failed","response":{"error":{"code":"server_error","message":"boom"}}}',
      '',
    ].join('\n'))

    expect(failure?.hasOutput).toBe(true)
  })

  it('does not treat response.incomplete as a retry failure', () => {
    expect(inspectResponsesSseTerminalFailure([
      'data: {"type":"response.incomplete","response":{"incomplete_details":{"reason":"max_output_tokens"}}}',
      '',
    ].join('\n'))).toBeNull()
  })

  it('keeps response.metadata in the stream preamble so empty completions and overloads still retry', () => {
    expect(
      responsesStreamStartVerdict({
        type: 'response.metadata',
        response_id: 'resp_1',
        metadata: { openai_chatgpt_moderation_metadata: { prompt: {} } },
      }),
    ).toBe('continue')
    expect(
      responsesSseEmptyCompletionReason(
        [
          'data: {"type":"response.created","response":{"id":"resp_1"}}',
          '',
          'data: {"type":"response.queued","response":{"id":"resp_1","status":"queued"}}',
          '',
          'data: {"type":"response.metadata","response_id":"resp_1","metadata":{"openai_chatgpt_moderation_metadata":{"prompt":{}}}}',
          '',
          'data: {"type":"response.completed","response":{"id":"resp_1","output":[]}}',
          '',
        ].join('\n'),
      ),
    ).toBe('empty_completed')
  })
})

describe('createOpenaiChatCompletionsStreamTransform', () => {
  it('rewrites Responses deltas into Chat Completions chunks', () => {
    const transform = createOpenaiChatCompletionsStreamTransform()
    const first = transform.transform({
      type: 'response.created',
      response: { id: 'resp_1', model: 'gpt-5.5', created_at: 123 },
    })
    const delta = transform.transform({ type: 'response.output_text.delta', delta: 'hi' })
    const done = transform.transform({ type: 'response.completed', response: {} })

    expect(first).toEqual([])
    expect(delta[0]).toMatchObject({
      id: 'resp_1',
      object: 'chat.completion.chunk',
      created: 123,
      model: 'gpt-5.5',
      choices: [{ delta: { role: 'assistant', content: 'hi' }, finish_reason: null }],
    })
    expect(done[0]).toMatchObject({
      choices: [{ delta: {}, finish_reason: 'stop' }],
    })
    expect(done[1]).toBe('[DONE]')
  })

  it('rewrites Responses refusal deltas into Chat refusal deltas', () => {
    const transform = createOpenaiChatCompletionsStreamTransform()
    const refusal = transform.transform({ type: 'response.refusal.delta', delta: 'No.' })
    const done = transform.transform({ type: 'response.completed', response: {} })

    expect(refusal[0]).toMatchObject({ choices: [{ delta: { role: 'assistant', refusal: 'No.' }, finish_reason: null }] })
    expect(done[0]).toMatchObject({ choices: [{ delta: {}, finish_reason: 'stop' }] })
    expect(transform.status()).toBe('success')
  })

  it('rewrites Responses function-call events into Chat Completions tool deltas', () => {
    const transform = createOpenaiChatCompletionsStreamTransform()
    transform.transform({
      type: 'response.created',
      response: { id: 'resp_1', model: 'gpt-5.5', created_at: 123 },
    })
    const added = transform.transform({
      type: 'response.output_item.added',
      item: { id: 'fc_1', type: 'function_call', call_id: 'call_1', name: 'lookup' },
    })
    const args = transform.transform({
      type: 'response.function_call_arguments.delta',
      item_id: 'fc_1',
      delta: '{"q":"hi"}',
    })
    const done = transform.transform({
      type: 'response.completed',
      response: { output: [{ type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '{"q":"hi"}' }] },
    })

    expect(added[0]).toMatchObject({
      choices: [
        {
          delta: {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'call_1',
                type: 'function',
                function: { name: 'lookup', arguments: '' },
              },
            ],
          },
        },
      ],
    })
    expect(args[0]).toMatchObject({
      choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"q":"hi"}' } }] } }],
    })
    expect(done[0]).toMatchObject({ choices: [{ finish_reason: 'tool_calls' }] })
  })

  it('finishes a streamed response.incomplete with the mapped finish_reason', () => {
    const transform = createOpenaiChatCompletionsStreamTransform()
    transform.transform({
      type: 'response.created',
      response: { id: 'resp_1', model: 'gpt-5.6-sol', created_at: 123 },
    })
    transform.transform({ type: 'response.output_text.delta', delta: 'partial' })
    const done = transform.transform({
      type: 'response.incomplete',
      response: { incomplete_details: { reason: 'max_output_tokens' } },
    })

    expect(done[0]).toMatchObject({ choices: [{ delta: {}, finish_reason: 'length' }] })
    expect(done[1]).toBe('[DONE]')
    expect(transform.flush()).toEqual([])
  })

  it('surfaces a streamed response.failed as an error chunk, not a clean stop', () => {
    const transform = createOpenaiChatCompletionsStreamTransform()
    transform.transform({
      type: 'response.created',
      response: { id: 'resp_1', model: 'gpt-5.6-sol', created_at: 123 },
    })
    const failed = transform.transform({
      type: 'response.failed',
      response: { error: { code: 'server_error', message: 'boom' } },
    })

    expect(failed[0]).toEqual({ error: { message: 'boom', type: 'server_error', code: 'server_error' } })
    expect(failed[1]).toBe('[DONE]')
    expect(transform.flush()).toEqual([])
  })
})

describe('OpenAI error envelopes', () => {
  it('preserves structured error fields when converting Responses to buffered or streaming Chat', () => {
    const error = { code: 'context_length_exceeded', type: 'invalid_request_error', param: 'input', message: 'Input is too long' }
    const event = { type: 'response.failed', response: { error: { ...error, extra: 'private' } } }
    const buffered = responsesSseToChatCompletion('data: ' + JSON.stringify(event) + '\n\n', 'test')
    expect(buffered.body).toEqual({ error })
    expect(buffered.httpStatus).toBe(400)
    expect(createOpenaiChatCompletionsStreamTransform().transform(event)).toEqual([{ error }, '[DONE]'])
  })

  it('emits a created → in_progress → failed sequence carrying the error', () => {
    const events = buildResponsesErrorEvents('usage limit reached', 'rate_limit_exceeded') as Array<{
      type: string
      response: { status: string; error?: { code: string; message: string } }
    }>

    expect(events.map((e) => e.type)).toEqual([
      'response.created',
      'response.in_progress',
      'response.failed',
    ])
    const failed = events[2]!
    expect(failed.response.status).toBe('failed')
    expect(failed.response.error).toEqual({ code: 'rate_limit_exceeded', message: 'usage limit reached' })
  })

  it('maps deterministic OpenAI stream client errors to HTTP 400 invalid_request_error while keeping server/quota errors untouched', () => {
    const deterministicCases = [
      { code: 'invalid_image_format', message: 'You uploaded an unsupported image. Please make sure your image is valid.' },
      { code: 'unknown_parameter', message: 'Unknown parameter: foo' },
      { code: 'invalid_json_schema', message: 'Invalid schema for function lookup: required field missing' },
      { code: 'server_error', message: 'Your input exceeds the context window of this model.' },
    ]
    for (const error of deterministicCases) {
      expect(isOpenAIStreamDeterministicClientError(error)).toBe(true)
      const sse = `data: ${JSON.stringify({ type: 'response.failed', response: { error } })}\n\n`
      const converted = responsesSseToChatCompletion(sse, 'gpt-6.2-sol')
      expect(converted.status).toBe('error')
      expect(converted.httpStatus).toBe(400)
      expect((converted.body.error as Record<string, unknown>).type).toBe('invalid_request_error')
    }

    const nonClientCases = [
      { code: 'rate_limit_exceeded', message: 'Rate limit reached' },
      { code: 'usage_limit_reached', message: 'Usage limit reached' },
      { code: 'model_not_found', message: 'The model does not exist' },
      { code: 'server_error', message: 'An error occurred while processing your request.' },
      { code: 'server_is_overloaded', message: 'Servers are currently overloaded' },
    ]
    for (const error of nonClientCases) {
      expect(isOpenAIStreamDeterministicClientError(error)).toBe(false)
    }
  })
})
