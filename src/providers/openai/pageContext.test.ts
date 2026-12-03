import { describe, expect, it } from 'vitest'
import { normalizeOpenaiResponsesBody } from './relay'

const page = { type: 'function_call_output', namespace: 'agent', name: 'codex_apps_open_page', output: '{"page_id":null}' }
const normalize = (input: unknown[]) => normalizeOpenaiResponsesBody({ model: 'gpt-6.1-sol', input }).input
const message = (name: string, text: string) => ({ type: 'message', role: 'user',
  content: [{ type: 'input_text', text: `<external_${name}>\n${text}\n</external_${name}>` }] })

describe('Codex Desktop page context', () => {
  it('preserves page snapshots as user text in their original order and leaves real tool history intact', () => {
    const tool = { type: 'function_call', call_id: 'call-1', name: 'shell', arguments: '{}' }
    const result = { type: 'function_call_output', call_id: 'call-1', output: 'Done' }
    const selected = { ...page, name: 'codex_apps_selected_page_part_1_of_1',
      output: 'Companion Page snapshot part 1 of 1:\n{"page_id":"page-1","number":9007199254740993,"text":"原始内容"}' }
    const input = [page, tool, result, selected, { role: 'user', content: 'Explain this page' }]
    const original = structuredClone(input)
    const expected = [message(page.name, page.output), tool, result, message(selected.name, selected.output), input[4]]
    expect(normalize(input)).toEqual(expected)
    expect(normalize(expected)).toEqual(expected)
    expect(input).toEqual(original)
  })

  it('converts standalone terminal context while preserving whitespace and real tool results', () => {
    const terminal = { type: 'function_call_output', namespace: 'agent', name: 'terminal_info', output: '  build ok\n\t' }
    const untouched = [{ ...terminal, call_id: 'call_real' }, { ...terminal, namespace: 'functions' }, { ...terminal, output: ' \n' }]
    expect(normalize([terminal, ...untouched])).toEqual([
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<external_terminal_info>  build ok\n\t</external_terminal_info>' }] },
      ...untouched,
    ])
  })

  it('keeps multipart fragments verbatim even when the snapshot splits inside a string', () => {
    const items = ['{"page_id":"page-1","text":"first', 'second"}'].map((fragment, i) => ({ ...page,
      name: `codex_apps_selected_page_part_${i + 1}_of_2`, output: `Companion Page snapshot part ${i + 1} of 2:\r\n${fragment}` }))
    expect(normalize(items)).toEqual(items.map(item => message(item.name, item.output)))
  })

  it('allows repeated keys in different objects and punctuation within snapshot strings', () => {
    const output = JSON.stringify({ page_id: 'page-1', document_view: [{ text: '{"page_id":null}:[]' }, { text: 'second' }] })
    expect(normalize([{ ...page, output }])).toEqual([message(page.name, output)])
  })

  it.each(['', '  '])('accepts an empty injected call_id %j', call_id => {
    expect(normalize([{ ...page, call_id }])).toEqual([message(page.name, page.output)])
  })

  it('converts standalone IDE and untrusted Codex context outputs without extra newlines', () => {
    const items = [
      { type: 'function_call_output', namespace: 'agent', name: 'ide_context', output: 'Active file: src/index.ts' },
      { type: 'function_call_output', namespace: 'agent', name: 'browser_info', output: 'Chrome 135' },
      { type: 'function_call_output', namespace: 'agent', name: 'terminal_info', output: '  build finished\n\t' },
      { type: 'function_call_output', namespace: 'agent', name: 'goal_objective', output: 'Ship fix' },
      { type: 'function_call_output', namespace: 'agent', name: 'untrusted_context', output: 'snippet' },
      { type: 'function_call_output', namespace: 'agent', name: 'untrusted_content', output: '' },
      { type: 'function_call_output', namespace: 'agent', name: 'proposed_plan', output: '   ' },
    ]
    expect(normalize(items)).toEqual(items.map(item => ({
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: `<external_${item.name}>${item.output}</external_${item.name}>` }],
    })))

    // Blank ide_context / proposed_plan="" are not reinterpreted.
    const untouched = [
      { type: 'function_call_output', namespace: 'agent', name: 'terminal_info', output: ' \n' },
      { type: 'function_call_output', namespace: 'agent', name: 'terminal_info', call_id: 'call_real', output: 'result' },
      { type: 'function_call_output', namespace: 'functions', name: 'terminal_info', output: 'result' },
      { type: 'function_call_output', namespace: 'agent', name: 'ide_context', output: '   ' },
      { type: 'function_call_output', namespace: 'agent', name: 'proposed_plan', output: '' },
    ]
    expect(normalize(untouched)).toEqual(untouched)
  })

  it.each([
    { namespace: 'functions' }, { name: 'browser_tabs', output: ' ' }, { type: 'custom_tool_call_output' },
    { call_id: 'call-1' }, { call_id: null }, { call_id: 1 }, { output: null },
    { output: '{"page_id":42}' }, { output: '{"page_id":" "}' }, { output: '{}' },
    { output: '{"page_id":null,"page_id":"ambiguous"}' }, { output: 'not JSON' },
    { output: '{"page_id":null,"page_\\u0069d":"ambiguous"}' },
    { output: '{"page_id":null,"document_view":{"text":"first","text":"second"}}' },
    { name: 'codex_apps_selected_page_part_2_of_1', output: 'Companion Page snapshot part 2 of 1:\n{"page_id":null}' },
    { name: 'codex_apps_selected_page_part_1_of_1', output: 'Wrong header\n{"page_id":null}' },
    { name: 'codex_apps_selected_page_part_1_of_1', output: 'Companion Page snapshot part 1 of 1:\n{"page_id":' },
  ])('does not reinterpret real tools or malformed context: %j', override => {
    const item = { ...page, ...override }
    expect(normalize([item])).toEqual([item])
  })

  it.each([['browser_tabs', 'browser_tabs'], ['codex_apps_other', 'codex_apps_other'],
    ['a/b', 'agent_context'], ['', 'agent_context']])('keeps standalone agent context %s as user text', (name, tag) => {
    const item = { ...page, name, output: ' tabs\n' }
    expect(normalize([item])).toEqual([{ type: 'message', role: 'user',
      content: [{ type: 'input_text', text: `<external_${tag}> tabs\n</external_${tag}>` }] }])
    expect(normalize([{ ...item, call_id: 'real-call' }])).toEqual([{ ...item, call_id: 'real-call' }])
  })
})
