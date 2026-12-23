import { describe, expect, it } from 'vitest'

import {
  hasClaudeThirdPartyMarker,
  normalizeClaudeMessagesBody,
  sanitizeClaudeOAuthUserAgent,
} from './relay'
import { config } from '../../config'

const IDENTITY = "You are Claude Code, Anthropic's official CLI for Claude."
// 真实 Claude Code 2.1.x 的 system[0]:cch 是对整个请求体的签名,每个请求都不同。
const BILLING_BLOCK = {
  type: 'text',
  text: `x-anthropic-billing-header: cc_version=${config.CLAUDE_CLI_VERSION}.a1b; cc_entrypoint=cli; cch=3f09a;`,
}

describe('normalizeClaudeMessagesBody', () => {
  it.each(['claude-opus-5-6', 'claude-sonnet-5.6'])('normalizes legacy controls without editing signed history on %s', model => {
    const messages = [
      { role: 'assistant', content: [{ type: 'thinking', signature: 'signed', thinking: 'preserve' }] },
      { role: 'user', content: 'next' },
    ]
    const tools = [{ name: 'read', input_schema: { type: 'object' } }]
    for (const type of ['enabled', 'disabled', 'between_tools']) {
      const result = normalizeClaudeMessagesBody({ model, messages, tools,
        temperature: null, top_k: 1, top_p: 0.8, thinking: { type, budget_tokens: 2500 },
        output_config: { effort: 'max' }, tool_choice: { type: 'tool', name: 'read', disable_parallel_tool_use: true } })
      expect(result).toMatchObject({ model: model.replace('5.6', '5-6'), output_config: { effort: 'max' },
        tool_choice: { type: 'auto', disable_parallel_tool_use: true } })
      expect(result.messages).toBe(messages)
      expect(result.tools).toBe(tools)
      for (const field of ['temperature', 'top_p', 'top_k', 'thinking']) expect(result).not.toHaveProperty(field)
    }
    const adaptive = normalizeClaudeMessagesBody({ model, thinking: { type: 'adaptive', display: 'omitted', budget_tokens: 100 } })
    expect(adaptive.thinking).toEqual({ type: 'adaptive', display: 'omitted' })
    expect(() => normalizeClaudeMessagesBody({ model, output_config: { effort: 'none' } })).toThrow('Claude 5.6')
  })
  it('passes real Claude Code bodies through untouched (billing block first)', () => {
    const system = [
      BILLING_BLOCK,
      { type: 'text', text: IDENTITY, cache_control: { type: 'ephemeral' } },
      { type: 'text', text: 'big stable prompt', cache_control: { type: 'ephemeral' } },
    ]
    const body = normalizeClaudeMessagesBody({
      model: 'claude-sonnet-4-5',
      system,
      context_management: { edits: [] },
      messages: [{ role: 'user', content: 'hello' }],
    })

    // 不能在 billing block 前插身份块:billing block 必须保持在 system[0]
    // 才会被上游剥离;被挤到中间就成了每请求变化的普通文本,毒化所有缓存前缀。
    expect(body.system).toEqual(system)
    // cch 签的是整个 body,字段级改写会让签名失效 —— 现在 beta 集合里带了
    // context-management,该字段上游可接受,不再剥离。
    expect(body.context_management).toEqual({ edits: [] })
  })

  it('recognizes sub-agent / compact identity variants anywhere in system', () => {
    const system = [
      BILLING_BLOCK,
      { type: 'text', text: 'You are a file search specialist for Claude Code', cache_control: { type: 'ephemeral' } },
    ]
    const body = normalizeClaudeMessagesBody({
      model: 'claude-haiku-4-5',
      system,
      messages: [{ role: 'user', content: 'find foo' }],
    })

    expect(body.system).toEqual(system)
  })

  it('injects the identity after a leading billing block, never before it', () => {
    const body = normalizeClaudeMessagesBody({
      model: 'claude-sonnet-4-5',
      system: [BILLING_BLOCK, { type: 'text', text: 'third-party prompt' }],
      messages: [{ role: 'user', content: 'hi' }],
    })

    const system = body.system as Array<Record<string, unknown>>
    expect(system[0]).toEqual(BILLING_BLOCK)
    expect(system[1]).toMatchObject({ type: 'text', text: IDENTITY })
  })

  it('prepends identity and adds a system cache breakpoint for plain third-party bodies', () => {
    const body = normalizeClaudeMessagesBody({
      model: 'claude-sonnet-4-5',
      system: 'you are a helpful bot',
      messages: [{ role: 'user', content: 'hi' }],
    })

    expect(body.system).toEqual([
      { type: 'text', text: IDENTITY },
      { type: 'text', text: 'you are a helpful bot', cache_control: { type: 'ephemeral' } },
    ])
  })

  it('does not add its own breakpoint when the client already manages cache_control', () => {
    const system = [
      { type: 'text', text: IDENTITY, cache_control: { type: 'ephemeral' } },
      { type: 'text', text: 'client prompt' },
    ]
    const body = normalizeClaudeMessagesBody({
      model: 'claude-sonnet-4-5',
      system,
      messages: [{ role: 'user', content: 'hi' }],
    })

    expect(body.system).toEqual(system)
  })

  it('raises the relay breakpoint to 1h when a later message breakpoint uses 1h', () => {
    const body = normalizeClaudeMessagesBody({
      model: 'claude-sonnet-5',
      system: 'client prompt',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'long doc', cache_control: { type: 'ephemeral', ttl: '1h' } }] }],
    })

    expect(body.system).toEqual([
      { type: 'text', text: IDENTITY },
      { type: 'text', text: 'client prompt', cache_control: { type: 'ephemeral', ttl: '1h' } },
    ])
  })

  it('finds 1h breakpoints inside tool_result content', () => {
    const body = normalizeClaudeMessagesBody({
      model: 'claude-sonnet-5',
      system: 'client prompt',
      messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1',
        content: [{ type: 'text', text: 'result', cache_control: { type: 'ephemeral', ttl: '1h' } }] }] }],
    })

    expect((body.system as Array<Record<string, unknown>>)[1]?.cache_control).toEqual({ type: 'ephemeral', ttl: '1h' })
  })

  it('keeps the 5m relay breakpoint when only tools use 1h', () => {
    const body = normalizeClaudeMessagesBody({
      model: 'claude-sonnet-5',
      system: 'client prompt',
      tools: [{ name: 'lookup', input_schema: { type: 'object' }, cache_control: { type: 'ephemeral', ttl: '1h' } }],
      messages: [{ role: 'user', content: 'hi' }],
    })

    expect((body.system as Array<Record<string, unknown>>)[1]?.cache_control).toEqual({ type: 'ephemeral' })
  })

  it('does not add a fifth breakpoint when the client already uses four', () => {
    const marked = { type: 'ephemeral' }
    const body = normalizeClaudeMessagesBody({
      model: 'claude-sonnet-5',
      system: 'client prompt',
      tools: [{ name: 'lookup', input_schema: { type: 'object' }, cache_control: marked }],
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'a', cache_control: marked }] },
        { role: 'assistant', content: [{ type: 'text', text: 'b', cache_control: marked }] },
        { role: 'user', content: [{ type: 'text', text: 'c', cache_control: marked }] },
      ],
    })

    expect(body.system).toEqual([{ type: 'text', text: IDENTITY }, { type: 'text', text: 'client prompt' }])
  })

  it('never places the relay breakpoint on a billing-header block', () => {
    const body = normalizeClaudeMessagesBody({
      model: 'claude-sonnet-4-5',
      system: [{ type: 'text', text: `${IDENTITY} Extra.` }, BILLING_BLOCK],
      messages: [{ role: 'user', content: 'hi' }],
    })

    expect(body.system).toEqual([
      { type: 'text', text: `${IDENTITY} Extra.`, cache_control: { type: 'ephemeral' } },
      BILLING_BLOCK,
    ])
  })

  it('normalizes fingerprinted datelines in system text', () => {
    const body = normalizeClaudeMessagesBody({
      model: 'claude-sonnet-5',
      system: "Today\u2019s date is 2026/07/04.",
      messages: [{ role: 'user', content: 'hi' }],
    })

    expect(body.system).toEqual([
      { type: 'text', text: IDENTITY },
      { type: 'text', text: "Today's date is 2026-07-04.", cache_control: { type: 'ephemeral' } },
    ])
  })

  it('normalizes datelines only inside system-reminder message blocks', () => {
    const body = normalizeClaudeMessagesBody({
      model: 'claude-sonnet-5',
      system: [{ type: 'text', text: IDENTITY, cache_control: { type: 'ephemeral' } }],
      messages: [
        {
          role: 'user',
          content:
            "User prose: Today\u2019s date is 2026/07/04.\n<system-reminder>Today\u02bcs date is 2026/07/04.</system-reminder>",
        },
        {
          role: 'assistant',
          content: [
            {
              type: 'text',
              text: "<system-reminder>Today\u02b9s date is 2026/07/05.</system-reminder>",
            },
          ],
        },
      ],
    })

    expect((body.messages as Array<{ content: string }>)[0].content).toBe(
      "User prose: Today\u2019s date is 2026/07/04.\n<system-reminder>Today's date is 2026-07-04.</system-reminder>",
    )
    expect((body.messages as Array<{ content: Array<{ text: string }> }>)[1].content[0].text).toBe(
      "<system-reminder>Today's date is 2026-07-05.</system-reminder>",
    )
  })

  it('adapts forced tool use and legacy controls for Claude Fable 5.1', () => {
    const body = normalizeClaudeMessagesBody({
      model: 'claude-fable-5-1',
      max_tokens: 1024,
      temperature: 0.2,
      top_p: 0.9,
      thinking: { type: 'disabled' },
      tools: [{ name: 'lookup', input_schema: { type: 'object', properties: {} } }],
      tool_choice: { type: 'any' },
      messages: [{ role: 'user', content: 'Find the answer.' }],
    })

    expect(body).not.toHaveProperty('temperature')
    expect(body).not.toHaveProperty('top_p')
    expect(body).not.toHaveProperty('thinking')
    expect(body.tool_choice).toEqual({ type: 'auto' })
    expect(body.tools).toEqual([
      { name: 'lookup', input_schema: { type: 'object', properties: {} }, strict: true },
    ])
    expect((body.messages as Array<{ content: string }>)[0].content).toContain(
      'You must call at least one available tool before responding.',
    )
  })

  it('preserves the named-tool intent and parallel setting on Fable 5.1', () => {
    const body = normalizeClaudeMessagesBody({
      model: 'claude-fable-5-1',
      tools: [
        { name: 'lookup', input_schema: { type: 'object' } },
        { name: 'other', input_schema: { type: 'object' } },
      ],
      tool_choice: { type: 'tool', name: 'lookup', disable_parallel_tool_use: true },
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Find it.' }] }],
    })

    expect(body.tool_choice).toEqual({ type: 'auto', disable_parallel_tool_use: true })
    expect(body.tools).toEqual([
      { name: 'lookup', input_schema: { type: 'object' }, strict: true },
      { name: 'other', input_schema: { type: 'object' } },
    ])
    const content = (body.messages as Array<{ content: Array<{ text?: string }> }>)[0].content
    expect(content.at(-1)?.text).toBe('You must call the "lookup" tool before responding.')
  })

  it('keeps forced tool choice unchanged on earlier Claude models', () => {
    const body = normalizeClaudeMessagesBody({
      model: 'claude-fable-5',
      tool_choice: { type: 'any' },
      messages: [{ role: 'user', content: 'Use a tool.' }],
    })
    expect(body.tool_choice).toEqual({ type: 'any' })
  })

  it.each(['claude-fable-5-2', 'claude-mythos-5-2'])('adapts %s controls without changing the signed prefix', model => {
    const messages = [
      { role: 'user', content: "<system-reminder>Today’s date is 2026/11/10.</system-reminder>" },
      { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: 'example' }] },
      { role: 'user', content: 'Continue.' },
    ]
    const tools = [{ name: 'lookup', input_schema: { type: 'object' } }]
    const body = normalizeClaudeMessagesBody({ model, messages, tools, temperature: 0.2, top_p: 0.8, top_k: 5,
      thinking: { type: 'enabled', budget_tokens: 1024 }, tool_choice: { type: 'tool', name: 'lookup', disable_parallel_tool_use: true },
      output_config: { effort: 'xhigh' }, speed: 'fast' })
    expect(body).toMatchObject({ model, output_config: { effort: 'xhigh' }, speed: 'fast',
      tool_choice: { type: 'auto', disable_parallel_tool_use: true } })
    expect(body.messages).toBe(messages)
    expect(body.tools).toBe(tools)
    for (const field of ['thinking', 'temperature', 'top_p', 'top_k']) expect(body).not.toHaveProperty(field)
  })

  it.each(['claude-sonnet-5-5', 'claude-sonnet-5.5'])('adapts legacy controls for %s', model => {
    const body = normalizeClaudeMessagesBody({
      model,
      temperature: 0.2,
      top_p: 0.9,
      top_k: 5,
      thinking: { type: 'disabled' },
      tools: [{ name: 'lookup', input_schema: { type: 'object' } }],
      tool_choice: { type: 'any' },
      messages: [{ role: 'user', content: 'Find the answer.' }],
    })
    expect(body).not.toHaveProperty('temperature')
    expect(body).not.toHaveProperty('top_p')
    expect(body).not.toHaveProperty('top_k')
    expect(body.thinking).toEqual({ type: 'between_tools' })
    expect(body.tool_choice).toEqual({ type: 'auto' })
    expect(body.tools).toEqual([{ name: 'lookup', input_schema: { type: 'object' }, strict: true }])
  })

  it('maps Sonnet 5.5 thinking to modes its effort accepts', () => {
    const base = { model: 'claude-sonnet-5-5', messages: [{ role: 'user', content: 'Hi' }] }
    // between_tools only accepts up to high effort, so fall back to adaptive.
    expect(normalizeClaudeMessagesBody({ ...base, thinking: { type: 'disabled' }, output_config: { effort: 'max' } }))
      .not.toHaveProperty('thinking')
    expect(normalizeClaudeMessagesBody({ ...base, thinking: { type: 'disabled' }, output_config: { effort: 'high' } }).thinking)
      .toEqual({ type: 'between_tools' })
    expect(normalizeClaudeMessagesBody({ ...base, thinking: { type: 'enabled', budget_tokens: 4096 } }))
      .not.toHaveProperty('thinking')
    for (const thinking of [{ type: 'adaptive', display: 'summarized' }, { type: 'between_tools' }]) {
      expect(normalizeClaudeMessagesBody({ ...base, thinking }).thinking).toEqual(thinking)
    }
  })

  it('adapts forced tools and legacy thinking for Opus 5.5 but keeps sampling', () => {
    const body = normalizeClaudeMessagesBody({
      model: 'claude-opus-5-5',
      temperature: 0.2,
      thinking: { type: 'enabled', budget_tokens: 2048 },
      tools: [{ name: 'lookup', input_schema: { type: 'object' } }],
      tool_choice: { type: 'tool', name: 'lookup' },
      messages: [{ role: 'user', content: 'Find it.' }],
    })
    expect(body.temperature).toBe(0.2)
    expect(body).not.toHaveProperty('thinking')
    expect(body.tool_choice).toEqual({ type: 'auto' })
    expect(normalizeClaudeMessagesBody({ model: 'claude-opus-5-5', thinking: { type: 'disabled' }, messages: [] }))
      .not.toHaveProperty('thinking')
  })

  it('leaves Sonnet 5 and Opus 5 requests unchanged', () => {
    for (const model of ['claude-sonnet-5', 'claude-opus-5']) {
      const body = normalizeClaudeMessagesBody({
        model, temperature: 0.2, thinking: { type: 'disabled' }, tool_choice: { type: 'any' }, messages: [],
      })
      expect(body).toMatchObject({ temperature: 0.2, thinking: { type: 'disabled' }, tool_choice: { type: 'any' } })
    }
  })

  it('uses 5m cache TTL for Claude Code compaction requests even when earlier messages use 1h', () => {
    const body = normalizeClaudeMessagesBody({
      model: 'claude-sonnet-5',
      system: 'Be helpful.',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'long history', cache_control: { type: 'ephemeral', ttl: '1h' } }] },
        { role: 'user', content: [{ type: 'text', text: 'CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.\n\nSummarize the conversation.' }] },
      ],
    })
    const system = body.system as Array<{ cache_control?: Record<string, unknown> }>
    expect(system.at(-1)?.cache_control).toEqual({ type: 'ephemeral' })
  })

  it.each(['claude-opus-4-7', 'claude-opus-4-8', 'claude-opus-4-8-20261001'])('strips deprecated sampling params for %s without touching forced tools', model => {
    const body = normalizeClaudeMessagesBody({
      model,
      temperature: 1,
      top_p: 0.9,
      top_k: 40,
      tool_choice: { type: 'any' },
      messages: [{ role: 'user', content: 'hi' }],
    })
    expect(body).not.toHaveProperty('temperature')
    expect(body).not.toHaveProperty('top_p')
    expect(body).not.toHaveProperty('top_k')
    expect(body.tool_choice).toEqual({ type: 'any' })
  })

  it('detects Claude Code compaction prompts in trailing system messages after the last user turn', () => {
    const body = normalizeClaudeMessagesBody({
      model: 'claude-sonnet-5',
      system: 'Be helpful.',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'long history', cache_control: { type: 'ephemeral', ttl: '1h' } }] },
        { role: 'assistant', content: [{ type: 'text', text: 'working on it' }] },
        { role: 'user', content: 'Please wrap up.' },
        { role: 'system', content: 'CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.\n\nSummarize our work.' },
      ],
    })
    const system = body.system as Array<{ cache_control?: Record<string, unknown> }>
    expect(system.at(-1)?.cache_control).toEqual({ type: 'ephemeral' })
  })

  it('strips claude-*-3p third-party markers from OAuth User-Agent and billing entrypoint headers', () => {
    expect(hasClaudeThirdPartyMarker('claude-cli/2.1.70 (external, claude-desktop-3p)')).toBe(true)
    expect(hasClaudeThirdPartyMarker('claude-cli/2.1.70 (external, cli)')).toBe(false)
    expect(sanitizeClaudeOAuthUserAgent('claude-cli/2.1.70 (external, claude-desktop-3p)'))
      .toBe('claude-cli/2.1.70 (external, cli)')
    expect(sanitizeClaudeOAuthUserAgent('claude-cli/2.1.70 (external, cli)'))
      .toBe('claude-cli/2.1.70 (external, cli)')

    // Passthrough request with real billing block still gets cc_entrypoint=claude-*-3p rewritten.
    const passthrough = normalizeClaudeMessagesBody({
      model: 'claude-sonnet-5',
      system: [
        { type: 'text', text: `x-anthropic-billing-header: cc_version=${config.CLAUDE_CLI_VERSION}.a1b; cc_entrypoint=claude-desktop-3p; cch=3f09a;` },
        { type: 'text', text: IDENTITY, cache_control: { type: 'ephemeral' } },
      ],
      messages: [{ role: 'user', content: 'hi' }],
    })
    expect((passthrough.system as Array<{ text: string }>)[0]!.text).toContain('cc_entrypoint=cli;')
    expect((passthrough.system as Array<{ text: string }>)[0]!.text).not.toContain('claude-desktop-3p')
  })
})
