export const CLAUDE_FABLE_52 = 'claude-fable-5-2'
export const CLAUDE_FABLE_MYTHOS_52 = /^claude-(?:fable|mythos)-5[-.]2(?:$|-)/i
export const CLAUDE_OPUS_56 = 'claude-opus-5-6'
export const CLAUDE_SONNET_56 = 'claude-sonnet-5-6'
export const CLAUDE_56 = /^claude-(opus|sonnet)-5[-.]6(?:$|[-:])/i
export const CLAUDE_56_EFFORTS: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max']

/** Pricing also sees provider-qualified names and Antigravity tier aliases. */
export function canonicalClaude56(model: string): typeof CLAUDE_OPUS_56 | typeof CLAUDE_SONNET_56 | null {
  const id = model.slice(model.lastIndexOf('/') + 1).trim().replace(/^(?:global\.)?anthropic\./i, '')
  const match = CLAUDE_56.exec(id)
  return match ? (match[1]!.toLowerCase() === 'opus' ? CLAUDE_OPUS_56 : CLAUDE_SONNET_56) : null
}
