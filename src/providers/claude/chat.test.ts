import { describe, expect, it } from 'vitest'
import {
  chatCompletionsToClaudeMessages,
  claudeMessageToChatCompletion,
  claudeSseToChatCompletion,
  createClaudeChatCompletionsStreamTransform,
  mapStopReason,
} from './chat'

describe('chatCompletionsToClaudeMessages', () => {
  it('preserves large integer tool arguments when converting Chat history to Messages', () => {
    const args = '{"id":1234567890123456789}'
    const out = chatCompletionsToClaudeMessages({ model: 'claude-sonnet-5-6', messages: [
      { role: 'assistant', tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'lookup', arguments: args } }] },
    ] })
    expect(JSON.stringify(out)).toContain(args)
  })
  it('maps Claude 5.6 effort, speed and an explicit no-tools policy', () => {
    const input = { model: 'claude-opus-5-6', speed: 'fast', reasoning_effort: 'high', tool_choice: 'none', messages: [] }
    expect(chatCompletionsToClaudeMessages(input)).toMatchObject({ speed: 'fast', output_config: { effort: 'high' }, tool_choice: { type: 'none' } })
    const sonnet = chatCompletionsToClaudeMessages({ ...input, model: 'claude-sonnet-5-6', output_config: { effort: 'low' } })
    expect(sonnet.output_config).toEqual({ effort: 'low' })
    expect(sonnet).not.toHaveProperty('speed')
  })
  it('hoists system/developer turns into system and keeps max_tokens', () => {
    const out = chatCompletionsToClaudeMessages({
      model: 'claude-opus-4',
      max_tokens: 256,
      messages: [
        { role: 'system', content: 'be terse' },
        { role: 'user', content: 'hi' },
      ],
    })
    expect(out.system).toBe('be terse')
    expect(out.max_tokens).toBe(256)
    expect(out.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: 'hi' }] }])
  })

  it('defaults max_tokens when the client omits it', () => {
    const out = chatCompletionsToClaudeMessages({ model: 'claude', messages: [{ role: 'user', content: 'x' }] })
    expect(out.max_tokens).toBe(4096)
  })

  it('converts assistant tool_calls into tool_use blocks', () => {
    const out = chatCompletionsToClaudeMessages({
      model: 'claude',
      messages: [
        { role: 'user', content: 'weather?' },
        {
          role: 'assistant',
          content: 'let me check',
          tool_calls: [
            { id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"SF"}' } },
          ],
        },
      ],
    })
    expect(out.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'weather?' }] },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'let me check' },
          { type: 'tool_use', id: 'call_1', name: 'get_weather', input: { city: 'SF' } },
        ],
      },
    ])
  })

  it('folds tool results into a user turn as tool_result blocks', () => {
    const out = chatCompletionsToClaudeMessages({
      model: 'claude',
      messages: [
        { role: 'tool', tool_call_id: 'call_1', content: '72F' },
      ],
    })
    expect(out.messages).toEqual([
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: '72F' }] },
    ])
  })

  it('merges consecutive same-role turns to keep roles alternating', () => {
    const out = chatCompletionsToClaudeMessages({
      model: 'claude',
      messages: [
        { role: 'user', content: 'a' },
        { role: 'user', content: 'b' },
      ],
    })
    expect(out.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] },
    ])
  })

  it('maps tools and tool_choice', () => {
    const out = chatCompletionsToClaudeMessages({
      model: 'claude',
      messages: [{ role: 'user', content: 'x' }],
      tools: [
        { type: 'function', function: { name: 'f', description: 'd', parameters: { type: 'object' } } },
      ],
      tool_choice: 'required',
    })
    expect(out.tools).toEqual([{ name: 'f', description: 'd', input_schema: { type: 'object' } }])
    expect(out.tool_choice).toEqual({ type: 'any' })
  })

  it('preserves client metadata.user_id on Chat Completions to Anthropic conversion', () => {
    const out = chatCompletionsToClaudeMessages({
      model: 'claude',
      messages: [{ role: 'user', content: 'x' }],
      metadata: { user_id: 'user_abc_session_123', ignored: 'nope' },
    })
    expect(out.metadata).toEqual({ user_id: 'user_abc_session_123' })
  })

  it('keeps mid-conversation system/developer messages in place as <system-reminder> user blocks', () => {
    const out = chatCompletionsToClaudeMessages({
      model: 'claude-sonnet-5',
      messages: [
        { role: 'system', content: 'Top system prompt' },
        { role: 'user', content: 'Step 1' },
        { role: 'assistant', content: 'Done step 1' },
        { role: 'system', content: 'Runtime reminder: check lint' },
        { role: 'developer', content: 'Second reminder' },
        { role: 'user', content: 'Step 2' },
      ],
    })
    expect(out.system).toBe('Top system prompt')
    expect(out.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'Step 1' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Done step 1' }] },
      {
        role: 'user',
        content: [
          { type: 'text', text: '<system-reminder>\nRuntime reminder: check lint\n</system-reminder>' },
          { type: 'text', text: '<system-reminder>\nSecond reminder\n</system-reminder>' },
          { type: 'text', text: 'Step 2' },
        ],
      },
    ])
  })
})

describe('mapStopReason', () => {
  it('maps Anthropic stop reasons to OpenAI finish reasons', () => {
    expect(mapStopReason('end_turn')).toBe('stop')
    expect(mapStopReason('stop_sequence')).toBe('stop')
    expect(mapStopReason('max_tokens')).toBe('length')
    expect(mapStopReason('tool_use')).toBe('tool_calls')
  })

  it('maps refusal to content_filter and keeps pause_turn as stop', () => {
    expect(mapStopReason('refusal')).toBe('content_filter')
    expect(mapStopReason('pause_turn')).toBe('stop')
  })
})

describe('claudeMessageToChatCompletion', () => {
  it('converts text + usage', () => {
    const { body, usage } = claudeMessageToChatCompletion(
      {
        id: 'msg_1',
        model: 'claude-opus-4',
        content: [{ type: 'text', text: 'hello' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 10, output_tokens: 5 },
      },
      'fallback',
    )
    const choice = (body.choices as any[])[0]
    expect(body.id).toBe('msg_1')
    expect(choice.message).toEqual({ role: 'assistant', content: 'hello' })
    expect(choice.finish_reason).toBe('stop')
    expect(body.usage).toEqual({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 })
    expect(usage).toMatchObject({ inputTokens: 10, outputTokens: 5 })

    const withCache = claudeMessageToChatCompletion(
      {
        id: 'msg_2',
        model: 'claude-fable-5-2',
        content: [{ type: 'text', text: 'cached' }],
        stop_reason: 'end_turn',
        usage: {
          input_tokens: 100,
          output_tokens: 20,
          cache_read_input_tokens: 400,
          cache_creation_input_tokens: 500,
          cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 400 },
        },
      },
      'fallback',
    )
    expect(withCache.body.usage).toEqual({
      prompt_tokens: 1000,
      completion_tokens: 20,
      total_tokens: 1020,
      prompt_tokens_details: {
        cached_tokens: 400,
        cache_creation_tokens: 500,
        cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 400 },
      },
    })

    const withThinking = claudeMessageToChatCompletion(
      {
        id: 'msg_3',
        model: 'claude-opus-5-5',
        content: [{ type: 'text', text: 'reasoned' }],
        stop_reason: 'end_turn',
        usage: {
          input_tokens: 50,
          output_tokens: 40,
          output_tokens_details: { thinking_tokens: 15 },
        },
      },
      'fallback',
    )
    expect(withThinking.body.usage).toEqual({
      prompt_tokens: 50,
      completion_tokens: 40,
      total_tokens: 90,
      completion_tokens_details: { reasoning_tokens: 15 },
    })
  })

  it('converts tool_use blocks into tool_calls with tool_calls finish reason', () => {
    const { body } = claudeMessageToChatCompletion(
      {
        model: 'claude',
        content: [{ type: 'tool_use', id: 'tu_1', name: 'lookup', input: { q: 1 } }],
        stop_reason: 'tool_use',
      },
      'fallback',
    )
    const choice = (body.choices as any[])[0]
    expect(choice.message.content).toBeNull()
    expect(choice.message.tool_calls).toEqual([
      { id: 'tu_1', type: 'function', function: { name: 'lookup', arguments: '{"q":1}' } },
    ])
    expect(choice.finish_reason).toBe('tool_calls')
  })
})

/** Runs a list of Anthropic events through the stream transform, flattening output. */
function runTransform(events: unknown[]): unknown[] {
  const t = createClaudeChatCompletionsStreamTransform()
  const out: unknown[] = []
  for (const e of events) out.push(...t.transform(e))
  out.push(...t.flush())
  return out
}

describe('createClaudeChatCompletionsStreamTransform', () => {
  it('translates a text stream into chat.completion.chunk events ending with [DONE]', () => {
    const out = runTransform([
      { type: 'message_start', message: { id: 'msg_1', model: 'claude-opus-4' } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hel' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'lo' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
      { type: 'message_stop' },
    ])
    expect(out[out.length - 1]).toBe('[DONE]')
    const chunks = out.filter((c): c is Record<string, any> => c !== '[DONE]')
    // first content chunk carries the role
    expect(chunks[0].choices[0].delta).toEqual({ role: 'assistant', content: 'Hel' })
    expect(chunks[1].choices[0].delta).toEqual({ content: 'lo' })
    // final chunk carries finish_reason
    const finalChunk = chunks[chunks.length - 1]
    expect(finalChunk.choices[0].finish_reason).toBe('stop')
    expect(chunks.every((c) => c.object === 'chat.completion.chunk')).toBe(true)
  })

  it('streams tool_use blocks as incremental tool_calls', () => {
    const out = runTransform([
      { type: 'message_start', message: { model: 'claude' } },
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_1', name: 'lookup' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"q":' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '1}' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
      { type: 'message_stop' },
    ])
    const chunks = out.filter((c): c is Record<string, any> => c !== '[DONE]')
    expect(chunks[0].choices[0].delta.tool_calls[0]).toMatchObject({
      index: 0,
      id: 'tu_1',
      type: 'function',
      function: { name: 'lookup', arguments: '' },
    })
    expect(chunks[1].choices[0].delta.tool_calls[0]).toEqual({ index: 0, function: { arguments: '{"q":' } })
    expect(chunks[2].choices[0].delta.tool_calls[0]).toEqual({ index: 0, function: { arguments: '1}' } })
    expect(chunks[chunks.length - 1].choices[0].finish_reason).toBe('tool_calls')
  })

  it('surfaces a mid-stream error event instead of silently ending', () => {
    const t = createClaudeChatCompletionsStreamTransform()
    const out: unknown[] = []
    for (const e of [
      { type: 'message_start', message: { id: 'msg_1', model: 'claude' } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hi' } },
      { type: 'error', error: { type: 'overloaded_error', message: 'overloaded' } },
    ]) {
      out.push(...t.transform(e))
    }
    out.push(...t.flush())
    expect(out[out.length - 1]).toBe('[DONE]')
    const errorEvent = out.find(
      (c): c is Record<string, any> => c !== '[DONE]' && !!(c as Record<string, unknown>).error,
    )
    expect(errorEvent?.error).toEqual({
      message: 'overloaded',
      type: 'overloaded_error',
      code: 'overloaded_error',
    })
    expect(t.status()).toBe('error')
  })

  it('reports an error when the upstream stream closes before message_stop or stop_reason', () => {
    const t = createClaudeChatCompletionsStreamTransform()
    const out = [
      ...t.transform({ type: 'message_start', message: { id: 'msg_1', model: 'claude' } }),
      ...t.transform({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial' } }),
      ...t.flush(),
    ]
    expect(out[out.length - 1]).toBe('[DONE]')
    expect(out).toContainEqual({
      error: {
        code: 'upstream_stream_closed',
        type: 'upstream_error',
        message: 'Upstream stream closed before completion.',
      },
    })
    expect(t.status()).toBe('error')
  })
})

describe('claudeSseToChatCompletion', () => {
  it('surfaces a mid-stream error event in buffered mode instead of a fake 200 completion', () => {
    const sse = [
      'event: message_start',
      'data: {"type":"message_start","message":{"id":"msg_err","model":"claude-opus-4","usage":{"input_tokens":8}}}',
      '',
      'event: error',
      'data: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
      '',
    ].join('\n')
    const result = claudeSseToChatCompletion(sse, 'fallback')
    expect(result.status).toBe('error')
    expect(result.httpStatus).toBe(429)
    expect(result.body).toEqual({
      error: { message: 'Overloaded', type: 'overloaded_error', code: 'overloaded_error' },
    })
  })
  it('buffers a streamed text response into one Chat Completion', () => {
    const sse = [
      'event: message_start',
      'data: {"type":"message_start","message":{"id":"msg_9","model":"claude-opus-4","usage":{"input_tokens":8}}}',
      '',
      'event: content_block_delta',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hi there"}}',
      '',
      'event: message_delta',
      'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":3}}',
      '',
      'event: message_stop',
      'data: {"type":"message_stop"}',
      '',
    ].join('\n')
    const { body, usage } = claudeSseToChatCompletion(sse, 'fallback')
    const choice = (body.choices as any[])[0]
    expect(body.id).toBe('msg_9')
    expect(body.model).toBe('claude-opus-4')
    expect(choice.message).toEqual({ role: 'assistant', content: 'Hi there' })
    expect(choice.finish_reason).toBe('stop')
    expect(body.usage).toEqual({ prompt_tokens: 8, completion_tokens: 3, total_tokens: 11 })
    expect(usage).toMatchObject({ inputTokens: 8, outputTokens: 3 })

    const sseThinking = [
      'event: message_start',
      'data: {"type":"message_start","message":{"id":"msg_10","model":"claude-opus-5-5","usage":{"input_tokens":12}}}',
      '',
      'event: content_block_delta',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Answer"}}',
      '',
      'event: message_delta',
      'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":20,"output_tokens_details":{"thinking_tokens":7}}}',
      '',
      'event: message_stop',
      'data: {"type":"message_stop"}',
      '',
    ].join('\n')
    const buffered = claudeSseToChatCompletion(sseThinking, 'fallback')
    expect(buffered.body.usage).toEqual({
      prompt_tokens: 12,
      completion_tokens: 20,
      total_tokens: 32,
      completion_tokens_details: { reasoning_tokens: 7 },
    })
    expect(buffered.usage).toMatchObject({ inputTokens: 12, outputTokens: 20, reasoningTokens: 7 })
  })
})

describe('signed thinking model boundaries', () => {
  const signed = { type: 'thinking', thinking: 'demo', signature: 'testsig' }
  const redacted = { type: 'redacted_thinking', data: 'testdata' }
  const message = { model: 'claude-sonnet-4-5', content: [signed, redacted], stop_reason: 'end_turn' }
  it.each(['claude-opus-5-6', 'claude-sonnet-5.6', 'claude-haiku-5-5', 'anthropic/claude-opus-5.5', 'claude-fable-5-2'])(
    'uses the mapped model and reconstructs a thinking-only turn at %s', model => {
      const response = claudeMessageToChatCompletion(message, model)
      const assistant = (response.body.choices as any[])[0].message
      const details = [...assistant.reasoning_details, { ...assistant.reasoning_details[0], data: 'broken' }, null]
      const converted = chatCompletionsToClaudeMessages({ model, messages: [{ role: 'assistant', reasoning_details: details }] })
      expect(converted.messages).toEqual([{ role: 'assistant', content: [signed, redacted] }])
    })
  it('does not infer support from the echoed model or replay plain text reasoning', () => {
    const result = claudeMessageToChatCompletion({ ...message, model: 'claude-opus-5-6' }, 'claude-sonnet-4-5')
    expect(JSON.stringify(result.body)).not.toContain('reasoning_details')
    const converted = chatCompletionsToClaudeMessages({ model: 'claude-opus-5-6', messages: [
      { role: 'assistant', reasoning: 'private', reasoning_details: [{ type: 'reasoning.text', text: 'private' }],
        content: [{ type: 'thinking', text: 'private' }, { type: 'text', text: 'public' }] },
    ] })
    expect(converted.messages).toEqual([{ role: 'assistant', content: [{ type: 'text', text: 'public' }] }])
  })
})
