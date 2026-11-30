import { describe, expect, it } from 'vitest'
import { mapModel, responsesToChatCompletions } from './converter'

describe('kimi mapModel', () => {
  it('passes through kimi* and moonshot* model names', () => {
    expect(mapModel('kimi-k3')).toBe('kimi-k3')
    expect(mapModel('kimi-k3[1m]')).toBe('kimi-k3[1m]')
    expect(mapModel('kimi-k2.7-code')).toBe('kimi-k2.7-code')
    expect(mapModel('moonshot-v1-128k')).toBe('moonshot-v1-128k')
  })

  it('maps Kimi Code K3 and K3.1 Pro aliases to canonical Moonshot identifiers', () => {
    expect(mapModel('k3')).toBe('kimi-k3')
    expect(mapModel('k3-256k')).toBe('kimi-k3')
    expect(mapModel('kimi-code/k3')).toBe('kimi-k3')
    expect(mapModel('k3.1-pro')).toBe('kimi-k3.1-pro')
    expect(mapModel('k3.1-pro-highspeed')).toBe('kimi-k3.1-pro-highspeed')
    expect(mapModel('kimi-code/k3.1-pro')).toBe('kimi-k3.1-pro')
    expect(mapModel('kimi-code/k3.1-pro-highspeed')).toBe('kimi-k3.1-pro-highspeed')
  })

  it('rewrites unknown / Codex model names to the flagship', () => {
    expect(mapModel('gpt-5.5')).toBe('kimi-k3')
    expect(mapModel('')).toBe('kimi-k3')
    expect(mapModel(undefined)).toBe('kimi-k3')
  })
})

describe('kimi responsesToChatCompletions', () => {
  it('maps instructions + string input into system/user messages', () => {
    const out = responsesToChatCompletions({
      model: 'kimi-k3',
      instructions: 'be terse',
      input: 'hello',
      stream: true,
    })
    expect(out.model).toBe('kimi-k3')
    expect(out.stream).toBe(true)
    expect(out.messages).toEqual([
      { role: 'system', content: 'be terse' },
      { role: 'user', content: 'hello' },
    ])
  })

  it('enforces uniform reasoning_content across assistant messages', () => {
    const out = responsesToChatCompletions({
      model: 'kimi-k3',
      input: [
        { type: 'reasoning', summary: [{ type: 'summary_text', text: 'think' }] },
        { type: 'message', role: 'assistant', content: 'with reasoning' },
        { type: 'message', role: 'assistant', content: 'without reasoning' },
      ],
    })
    const assistants = out.messages.filter((m) => m.role === 'assistant')
    expect(assistants).toHaveLength(2)
    expect(assistants[0]!.reasoning_content).toBe('think')
    // The second assistant must be backfilled so Kimi's all-or-nothing rule holds.
    expect(assistants[1]!.reasoning_content).toBe('')
  })

  it('merges assistant commentary following function_call into the tool-call turn before tool replies', () => {
    const out = responsesToChatCompletions({
      model: 'kimi-k3',
      input: [
        { type: 'function_call', call_id: 'call_1', name: 'read', arguments: { path: 'a.ts' } },
        { type: 'message', role: 'assistant', content: 'Inspecting files now.' },
        { type: 'function_call', call_id: 'call_2', name: 'read', arguments: '{"path":"b.ts"}' },
        { type: 'function_call_output', call_id: 'call_1', output: 'A' },
        { type: 'function_call_output', call_id: 'call_2', output: 'B' },
      ],
    })
    expect(out.messages).toEqual([
      {
        role: 'assistant',
        content: 'Inspecting files now.',
        tool_calls: [
          { id: 'call_1', type: 'function', function: { name: 'read', arguments: '{"path":"a.ts"}' } },
          { id: 'call_2', type: 'function', function: { name: 'read', arguments: '{"path":"b.ts"}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'call_1', content: 'A' },
      { role: 'tool', tool_call_id: 'call_2', content: 'B' },
    ])
  })

  it('preserves stop sequences when converting Responses to Chat Completions', () => {
    expect(responsesToChatCompletions({ model: 'kimi-k3', input: 'hi', stop: 'END' }).stop).toBe('END')
    expect(responsesToChatCompletions({ model: 'kimi-k3', input: 'hi', stop: ['\n', 'STOP'] }).stop).toEqual(['\n', 'STOP'])
  })
})
