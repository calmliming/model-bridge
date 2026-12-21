import { describe, expect, it } from 'vitest'
import { clampDeepseekTemperature, ensureDeepseekAnthropicThinkingBlocks } from './relay'

describe('DeepSeek Anthropic thinking history repair', () => {
  it('prepends a single-space thinking block to assistant tool_use turns missing thinking', () => {
    const body = {
      model: 'deepseek-flash',
      messages: [
        { role: 'user', content: 'run tests' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_1', name: 'bash', input: { cmd: 'npm test' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'ok' }] },
      ],
    }
    const original = structuredClone(body)
    const repaired = ensureDeepseekAnthropicThinkingBlocks(body)
    expect(repaired.messages).toEqual([
      body.messages[0],
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: ' ' },
          { type: 'tool_use', id: 'tu_1', name: 'bash', input: { cmd: 'npm test' } },
        ],
      },
      body.messages[2],
    ])
    expect(body).toEqual(original)
  })

  it('leaves requests untouched when thinking is disabled, effort is none, or thinking is already present', () => {
    const withThinking = {
      model: 'deepseek-flash',
      thinking: { type: 'enabled', budget_tokens: 1024 },
      messages: [
        { role: 'assistant', content: [{ type: 'thinking', thinking: 'prior' }, { type: 'tool_use', id: 'tu_1', name: 'f', input: {} }] },
        { role: 'assistant', content: [{ type: 'redacted_thinking', data: 'abc' }, { type: 'tool_use', id: 'tu_2', name: 'f', input: {} }] },
        { role: 'assistant', content: [{ type: 'text', text: 'plain answer' }] },
      ],
    }
    expect(ensureDeepseekAnthropicThinkingBlocks(withThinking)).toBe(withThinking)

    const disabled = {
      model: 'deepseek-flash',
      thinking: { type: 'disabled' },
      messages: [{ role: 'assistant', content: [{ type: 'tool_use', id: 'tu_1', name: 'f', input: {} }] }],
    }
    expect(ensureDeepseekAnthropicThinkingBlocks(disabled)).toBe(disabled)

    const effortNone = {
      model: 'deepseek-flash',
      output_config: { effort: 'none' },
      messages: [{ role: 'assistant', content: [{ type: 'tool_use', id: 'tu_1', name: 'f', input: {} }] }],
    }
    expect(ensureDeepseekAnthropicThinkingBlocks(effortNone)).toBe(effortNone)
  })

  it('clamps DeepSeek temperature to [0, 1.99]', () => {
    expect(clampDeepseekTemperature({ model: 'deepseek-flash', temperature: 2 }).temperature).toBe(1.99)
    expect(clampDeepseekTemperature({ model: 'deepseek-flash', temperature: 2.5 }).temperature).toBe(1.99)
    expect(clampDeepseekTemperature({ model: 'deepseek-flash', temperature: -0.3 }).temperature).toBe(0)
    const inRange = { model: 'deepseek-flash', temperature: 1.5 }
    expect(clampDeepseekTemperature(inRange)).toBe(inRange)
    const absent = { model: 'deepseek-flash' }
    expect(clampDeepseekTemperature(absent)).toBe(absent)
  })
})
