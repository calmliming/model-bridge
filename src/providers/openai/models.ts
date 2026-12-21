import { ProviderRequestError } from '../requestError'

export const GPT63_ASTRA = 'gpt-6.3-astra'
export const GPT63_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']

/** Preserve pinned snapshots. Only known suffixes belong to the public model. */
export function parseGpt63Astra(model: unknown) {
  if (typeof model !== 'string') return null
  const match = /^(?:openai\/)?gpt-6[.-]3-astra(-\d{4}-\d{2}-\d{2})?(?:-(none|minimal|low|medium|high|xhigh|max)|-openai-compact)?$/i.exec(model.trim())
  if (!match) return null
  return { model: GPT63_ASTRA + (match[1] ?? ''), effort: match[2]?.toLowerCase() }
}

/** Resolve effort aliases before account selection so cooldowns use the forwarded ID. */
export function normalizeOpenAITextRequest(
  body: Record<string, unknown>,
  provider: 'openai' | 'sub2api',
  action: 'responses' | 'chat.completions',
): Record<string, unknown> {
  const target = parseGpt63Astra(body.model)
  if (!target) return provider === 'openai' ? normalizeTerraRequest(body) : body

  const reasoning = body.reasoning && typeof body.reasoning === 'object' && !Array.isArray(body.reasoning)
    ? body.reasoning as Record<string, unknown> : {}
  const efforts = [target.effort, reasoning.effort, body.reasoning_effort].filter(value => value != null)
  // Codex uses "disabled" for persistent reasoning. Do not add a default
  // effort to Responses requests using reasoning.experimental.persistent.
  if (efforts.some(value => typeof value !== 'string' || (!GPT63_EFFORTS.includes(value) && value !== 'disabled'))) {
    throw new ProviderRequestError('unsupported_reasoning_effort', 'GPT-6.3 Astra requires low, medium, high, xhigh or max for fixed reasoning effort.')
  }
  const persistent = (reasoning.experimental as { persistent?: unknown } | undefined)?.persistent
  if (persistent && efforts.length) {
    throw new ProviderRequestError('conflicting_reasoning_effort', 'Omit reasoning effort when using persistent reasoning.')
  }
  if (new Set(efforts).size > 1) {
    throw new ProviderRequestError('conflicting_reasoning_effort', 'Model alias and explicit reasoning efforts must agree.')
  }
  if (body.service_tier === 'ultrafast' || body.service_tier === 'flex') {
    throw new ProviderRequestError('unsupported_service_tier', 'GPT-6.3 Astra does not support Ultrafast or Flex. Use priority for Fast mode.')
  }
  const out: Record<string, unknown> = { ...body, model: target.model }
  if (efforts.length) {
    if (action === 'chat.completions') out.reasoning_effort = efforts[0]
    else {
      out.reasoning = { ...reasoning, effort: efforts[0] }
      delete out.reasoning_effort
    }
  }
  for (const field of ['temperature', 'top_p', 'top_logprobs', 'logprobs']) delete out[field]
  if (Array.isArray(out.include)) out.include = out.include.filter(value => value !== 'message.output_text.logprobs')
  return out
}

/** GPT-6.1 Sol in either published (`gpt-6.1-sol`) or dashed spelling, with optional suffixes. */
export function isGpt61SolModel(model: unknown): boolean {
  return typeof model === 'string' && /^gpt-6[.-]1-sol(?:$|-)/i.test(model.trim())
}

/** GPT-6.2 Sol in either published (`gpt-6.2-sol`) or dashed spelling, with optional suffixes. */
export function isGpt62SolModel(model: unknown): boolean {
  return typeof model === 'string' && /^gpt-6[.-]2-sol(?:$|-)/i.test(model.trim())
}

/** GPT-6.2 Astra in either published (`gpt-6.2-astra`) or dashed spelling, with optional suffixes. */
export function isGpt62AstraModel(model: unknown): boolean {
  return typeof model === 'string' && /^gpt-6[.-]2-astra(?:$|-)/i.test(model.trim())
}

/** GPT-6.2 family (Astra / Sol / bare) in dotted or dashed spelling. */
export function isGpt62Model(model: unknown): boolean {
  return typeof model === 'string' && /^(?:openai\/)?gpt-6[.-]2(?:-(?:astra|sol))?(?:$|-)/i.test(model.trim())
}

/** GPT-6.3 family (Astra / bare) in dotted or dashed spelling. */
export function isGpt63Model(model: unknown): boolean {
  return !!parseGpt63Astra(model) || (typeof model === 'string' && /^(?:openai\/)?gpt-6[.-]3(?:$|-)/i.test(model.trim()))
}

/** GPT-6.2/6.3 bill top-level instructions uncached; reusable defaults belong in an input developer prefix. */
export function usesCacheableCodexDeveloperPrefix(model: unknown): boolean {
  return isGpt62Model(model) || isGpt63Model(model)
}

/**
 * GPT-5 and every later generation are reasoning-only, and the Responses API
 * rejects temperature/top_p for them. Keyed on the generation number so new
 * families are covered without another edit; gpt-image-*, gpt-4.x and other
 * ids without a numeric generation of 5+ are not reasoning models.
 */
export function isOpenAIReasoningModel(model: unknown): boolean {
  if (typeof model !== 'string') return false
  const generation = /^gpt-(\d+)/i.exec(model.trim())
  return !!generation && Number(generation[1]) >= 5
}

/** Whether a converted Chat request may keep temperature/top_p. */
export function acceptsOpenAISamplingParams(model: unknown, reasoningEffort: unknown): boolean {
  if (!isOpenAIReasoningModel(model)) return true
  // GPT-6 Sol/Luna accept sampling controls when reasoning is turned off.
  return reasoningEffort === 'none' && typeof model === 'string' && (/^gpt-6-(?:sol|luna)(?:$|-)/i.test(model.trim()) || isGpt61TerraModel(model))
}

/** Retirement applies to ChatGPT subscription upstreams, not API-key gateways. */
export function isRetiredOpenAISubscriptionModel(model: string): boolean {
  return /^gpt-5[.-]5(?:$|-)/i.test(model.trim())
}

/** Called after key/group mappings and before acquiring an upstream account. */
export function validateOpenAISubscriptionModel(model: string): string {
  if (isRetiredOpenAISubscriptionModel(model)) {
    throw Object.assign(new Error('GPT-5.5 is no longer available through ChatGPT subscription accounts. Configure an explicit mapping to an available model or use an API-key upstream.'), {
      statusCode: 404, code: 'model_not_found',
    })
  }
  return model
}

/** Terra accepts disabled reasoning; both canonical spellings share pricing. */
export function isGpt61TerraModel(model: unknown): boolean {
  return typeof model === 'string' && /^gpt-6[.-]1-terra(?:$|-)/i.test(model.trim())
}

export function normalizeTerraRequest(body: Record<string, unknown>): Record<string, unknown> {
  if (!isGpt61TerraModel(body.model)) return body
  const out = { ...body }
  const alias = /^gpt-6[.-]1-terra(?:-(none|low|medium|high|xhigh|max))?$/i.exec(String(body.model).trim())
  const reasoning = body.reasoning && typeof body.reasoning === 'object' && !Array.isArray(body.reasoning) ? body.reasoning as Record<string, unknown> : {}
  const explicit = reasoning.effort ?? body.reasoning_effort
  const effort = explicit ?? alias?.[1]?.toLowerCase() ?? 'medium'
  if (typeof effort !== 'string' || !['none', 'low', 'medium', 'high', 'xhigh', 'max'].includes(effort)) {
    throw new ProviderRequestError('unsupported_reasoning_effort', 'Unsupported GPT-6.1 Terra reasoning effort')
  }
  if (alias?.[1] && explicit !== undefined && explicit !== alias[1].toLowerCase()) {
    throw new ProviderRequestError('conflicting_reasoning_effort', 'Model alias and explicit reasoning effort disagree')
  }
  if (alias) out.model = 'gpt-6.1-terra'
  if (Array.isArray(body.messages)) out.reasoning_effort = effort
  else out.reasoning = { ...reasoning, effort }
  if (effort !== 'none') for (const key of ['temperature', 'top_p', 'top_logprobs', 'logprobs']) delete out[key]
  return out
}
