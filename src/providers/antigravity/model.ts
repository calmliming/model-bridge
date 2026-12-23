import { antigravityThinking } from './thinking'
import { ProviderRequestError } from '../requestError'

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

/** Read before Gemini sanitization removes numeric budgets on newer models. */
export function antigravityThinkingLevel(body: Record<string, unknown>, model = ''): string {
  return antigravityThinking(body, model).level
}

const GEMINI_THINKING_TIER_SUFFIXES = ['-minimal', '-low', '-medium', '-high', '-xhigh', '-max', '-tiered'] as const

/** Strips a trailing Gemini thinking-tier suffix (e.g. `-high`, `-xhigh`), returning the base model and match flag. */
export function trimGeminiThinkingTierSuffix(model: string): { base: string; stripped: boolean } {
  const trimmed = model.trim()
  const lower = trimmed.toLowerCase()
  for (const suffix of GEMINI_THINKING_TIER_SUFFIXES) {
    if (lower.endsWith(suffix) && trimmed.length > suffix.length) {
      return { base: trimmed.slice(0, trimmed.length - suffix.length), stripped: true }
    }
  }
  return { base: trimmed, stripped: false }
}

function auditModel(id: string): string {
  return id.trim().toLowerCase().replace(/^models\//, '')
    .replace(/^(claude-(?:opus|sonnet)-5)\.6(?=$|-)/, '$1-6')
}

/** Permit a base model declaration for a requested thinking tier, never a different tier. */
export function upstreamModelsMatchForAudit(sentModel: string, responseModel: string): boolean {
  const sent = auditModel(sentModel)
  const response = auditModel(responseModel)
  if (sent === response) return true
  if (/^claude-(?:opus|sonnet)-5-6-(?:low|medium|high|xhigh|max)$/.test(sent)) {
    return sent.slice(0, sent.lastIndexOf('-')) === response
  }
  if (!sent.startsWith('gemini-')) return false
  const { base, stripped } = trimGeminiThinkingTierSuffix(sent)
  return stripped && base !== 'gemini' && response === base
}

/** Resolve only to variants observed for this account, honoring explicit mappings. */
export function resolveAntigravityModel(model: string, models: unknown, level = 'high', preserveModel = false, strict = false): string {
  if (preserveModel || !model.startsWith('gemini-') || trimGeminiThinkingTierSuffix(model).stripped || !Array.isArray(models)) return model
  const ids = new Set(models.map(item => object(item)?.id).filter((id): id is string => typeof id === 'string'))
  if (ids.has(model)) return model
  if (strict) {
    if (ids.has(`${model}-${level}`)) return `${model}-${level}`
    if (ids.has(`${model}-tiered`)) return `${model}-tiered`
    throw new ProviderRequestError('unsupported_reasoning_effort', `The account catalog has no ${level} thinking variant for ${model}`)
  }
  for (const suffix of new Set([level, 'high', 'medium', 'low', 'minimal', 'xhigh', 'tiered'])) {
    if (ids.has(`${model}-${suffix}`)) return `${model}-${suffix}`
  }
  return model
}
