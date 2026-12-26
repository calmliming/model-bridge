import { createHash } from 'node:crypto'
import { isAllowedModel, isGroupModelAllowed } from '../keys/modelAllowlist'
import { mapRequestedModel } from '../keys/modelMapping'
import { PROVIDER_IDS, type ProviderId } from './types'
import type { CatalogModel } from './modelCatalog'
import { NATIVE_IMAGE_MODELS } from './openai/imageModels'
import { GPT63_ASTRA, GPT63_EFFORTS, isRetiredOpenAISubscriptionModel, parseGpt63Astra } from './openai/models'
import { isForwardableDeepseekModel } from './deepseek/converter'
import { isRetiredXiaomiModel } from './xiaomi/converter'
import { GRSAI_MODELS } from './grsai/models'
import { publicModelProvider } from './publicIdentity'
import { CLAUDE_56, CLAUDE_56_EFFORTS, CLAUDE_FABLE_52, CLAUDE_OPUS_56, CLAUDE_SONNET_56 } from './claude/models'
import { isKimiK31Model, KIMI_K31_PRO, KIMI_K31_PRO_BARE, KIMI_K31_PRO_HIGHSPEED, KIMI_K31_PRO_HIGHSPEED_BARE } from './kimi/models'
import { isMiniMaxImageModel, MINIMAX_IMAGE_MODELS } from './minimax/images'

export interface ModelDiscoveryKey {
  allowedProviders: readonly string[] | null
  allowedModels: string[] | null
  modelMappings?: Record<string, string> | null
  groupAllowedModels?: string[] | null
  providerModels?: Partial<Record<ProviderId, string[]>>
  catalogModels?: Partial<Record<ProviderId, Record<string, CatalogModel>>>
  miniMaxVision?: ReadonlySet<string>
}

export interface ModelItem extends CatalogModel {
  id: string
  object: 'model'
  created: number
  owned_by: string
  type: 'model'
  display_name: string
}

export interface GeminiModelItem {
  name: string
  version: string
  displayName: string
  supportedGenerationMethods: string[]
}

const CREATED_AT = 1_704_067_200

// Curated per-provider model lists surfaced by GET /v1/models. This is a
// discovery/display list only — actual relaying passes body.model through
// untouched, so a model missing here can still be called directly (unless a
// key pins an exact allowedModels allow-list). Keep the current flagship of
// each tier here; pricing.ts resolves any other version via substring tiers.
// Native upstreams each surface their own tier flagships.
const NATIVE_MODELS: Record<Exclude<ProviderId, 'sub2api' | 'antigravity' | 'grsai'>, string[]> = {
  claude: [CLAUDE_FABLE_52, CLAUDE_OPUS_56, CLAUDE_SONNET_56, 'claude-opus-5-5', 'claude-fable-5-1', 'claude-opus-5', 'claude-opus-4-8', 'claude-sonnet-5-5', 'claude-sonnet-5', 'claude-haiku-5-5', 'claude-haiku-4-5', 'claude-fable-5'],
  openai: [
    GPT63_ASTRA,
    'gpt-6.2-astra',
    'gpt-6.2-sol',
    'gpt-6.1-terra',
    'gpt-6.1-sol',
    'gpt-6-astra',
    'gpt-6-sol',
    'gpt-6-luna',
    'gpt-5.6-sol',
    'gpt-5.6-terra',
    'gpt-5.6-luna',
    // gpt-5.4 / gpt-5.4-mini (2026-08-31), gpt-5.3-codex and gpt-5.3-codex-spark
    // (2026-09-14) left ChatGPT-signed-in Codex; gpt-5.5 follows on 2026-10-14.
    // GPT-5.5 remains in the shared source for aggregator discovery; the native
    // filter below rejects it after mappings. Historical pricing stays intact.
    'gpt-5.5',
    'gpt-image-2',
    ...NATIVE_IMAGE_MODELS
  ],
  gemini: [
    'gemini-4-carbon',
    'gemini-4-neon',
    'gemini-helium',
    'gemini-4-hydrogen',
    'gemini-4-argon',
    'gemini-3.8-flash',
    'gemini-3.7-flash',
    'gemini-3.6-flash',
    'gemini-3.1-pro-preview',
    'gemini-3.5-flash',
    'gemini-3.5-flash-lite',
    'gemini-3-flash',
    'gemini-3.1-pro-preview-customtools',
    'gemini-3.1-flash-lite-image',
    'gemini-3.1-flash-image-preview',
    'gemini-3-pro-image-preview',
    'gemini-nano-banana-3'
  ],
  deepseek: ['deepseek-flash', 'deepseek-v4-pro'],
  // MiMo V2.5 is retired (see isRetiredXiaomiModel); V2.6 replaces it.
  xiaomi: ['mimo-v2.6-pro', 'mimo-v2.6-flash', 'mimo-v2.6-pro-ultraspeed'],
  zhipu: [
    'glm-5.4', 'glm-5.3', 'glm-5.3-flash', 'glm-5.3-flashx', 'glm-5.3-flashx-legal', 'glm-5.2',
    'glm-4.6v', 'glm-4.6v-flash', 'glm-4.6v-flashx', 'glm-4.5v', 'glm-4.5-airx', 'glm-4-32b-0414-128k',
  ],
  qwen: ['qwen4-max', 'qwen3.8-max', 'qwen3.8-flash', 'qwen3.7-plus', 'qwen3.7-flash'],
  // Kimi Code exposes the K3 model under short aliases as well as the
  // provider-qualified name. Keep them discoverable so a Composite-style key
  // can route the same identifiers that Sub2API v0.1.183 accepts.
  kimi: [
    KIMI_K31_PRO,
    KIMI_K31_PRO_HIGHSPEED,
    KIMI_K31_PRO_BARE,
    KIMI_K31_PRO_HIGHSPEED_BARE,
    'kimi-k3',
    'kimi-k2.7-code',
    'kimi-k2.7-code-highspeed',
    'kimi-k2.6',
    'k3',
    'k3-256k',
    'kimi-code/k3',
  ],
  minimax: [
    'MiniMax-M4',
    'MiniMax-M4-Highspeed',
    'MiniMax-M3.1-Flash',
    'MiniMax-M3',
    'MiniMax-M2.7',
    'MiniMax-M2.7-highspeed',
    'MiniMax-M2.5',
    ...MINIMAX_IMAGE_MODELS,
  ],
  grok: ['grok-4.7', 'grok-4.6', 'grok-4.5', 'grok-4.3', 'grok-build-0.1']
}

const DEFAULT_MODELS: Record<ProviderId, string[]> = {
  ...NATIVE_MODELS,
  grsai: GRSAI_MODELS,
  // Claude API availability does not imply availability in Antigravity.
  antigravity: [...NATIVE_MODELS.gemini, ...NATIVE_MODELS.claude.filter(model => model !== CLAUDE_FABLE_52 && !CLAUDE_56.test(model))],
  // Use the native provider lists as a fallback for the aggregator. Discovery
  // filters out MiniMax image models, which have their own Images routes.
  sub2api: [...new Set(Object.values(NATIVE_MODELS).flat())]
}

function inferProvider(model: string): ProviderId | null {
  const lower = model.toLowerCase()
  if (lower === 'minimax-h3' || lower === 'gpt-image-2-vip' || lower === 'gpt-image-2.5' || lower === 'gpt-image-2.6') return 'grsai'
  if (lower.startsWith('claude-')) return 'claude'
  if (lower.startsWith('gpt-') || lower.startsWith('o1') || lower.startsWith('o3') || parseGpt63Astra(lower)) return 'openai'
  if (lower.startsWith('gemini-')) return 'gemini'
  if (lower.startsWith('deepseek-')) return 'deepseek'
  if (lower.startsWith('mimo-')) return 'xiaomi'
  if (lower.startsWith('glm-')) return 'zhipu'
  if (lower.startsWith('qwen')) return 'qwen'
  if (lower.startsWith('kimi') || lower.startsWith('moonshot') || lower === 'k3' || lower === 'k3-256k' || lower === 'kimi-code/k3' || isKimiK31Model(lower))
    return 'kimi'
  if (lower.startsWith('minimax-')) return 'minimax'
  if (lower.startsWith('grok')) return 'grok'
  return null
}

/** Exposes the same model-prefix inference used by model discovery routes. */
export function inferProviderForModel(model: string): ProviderId | null {
  return inferProvider(model)
}

function displayName(model: string): string {
  if (model === CLAUDE_OPUS_56) return 'Claude Opus 5.6'
  if (model === CLAUDE_SONNET_56) return 'Claude Sonnet 5.6'
  return model
    .split('-')
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
}

function providerScope(key: ModelDiscoveryKey, requested?: ProviderId): ProviderId[] {
  const allowed = (key.allowedProviders ?? PROVIDER_IDS).filter((provider): provider is ProviderId =>
    PROVIDER_IDS.includes(provider as ProviderId)
  )
  if (!requested) return allowed
  return allowed.includes(requested) ? [requested] : []
}

function exactAllowedModelEntries(key: ModelDiscoveryKey): string[] {
  return [...(key.allowedModels ?? []), ...(key.groupAllowedModels ?? [])]
    .map((model) => model.trim())
    .filter((model) => model && !model.includes('*'))
}

function exactMappingSources(key: ModelDiscoveryKey): Array<{ from: string; to: string }> {
  return Object.entries(key.modelMappings ?? {})
    .map(([from, to]) => ({ from: from.trim(), to: to.trim() }))
    .filter((entry) => entry.from && entry.to && !entry.from.includes('*'))
}

function includeCustomAllowedModels(ids: string[], key: ModelDiscoveryKey, providers: ProviderId[], requested?: ProviderId): void {
  for (const model of exactAllowedModelEntries(key)) {
    if (!isAllowedModel(model, key.allowedModels)) continue
    if (ids.includes(model)) continue
    if (
      providers.includes('sub2api') ||
      (providers.includes('antigravity') && ['gemini', 'claude'].includes(inferProvider(mapRequestedModel(model, key.modelMappings)) ?? ''))
    ) {
      ids.push(model)
      continue
    }
    const inferred = inferProvider(mapRequestedModel(model, key.modelMappings))
    if (providers.includes('grsai') && GRSAI_MODELS.includes(mapRequestedModel(model, key.modelMappings))) { ids.push(model); continue }
    if (inferred) {
      if (providers.includes(inferred) && (!requested || requested === inferred)) ids.push(model)
      continue
    }
    if (requested || providers.length === 1) ids.push(model)
  }
}

function includeMappedModels(ids: string[], key: ModelDiscoveryKey, providers: ProviderId[], requested?: ProviderId): void {
  for (const { from, to } of exactMappingSources(key)) {
    if (ids.includes(from)) continue
    if (!isAllowedModel(from, key.allowedModels) && !isAllowedModel(to, key.allowedModels)) continue
    if (providers.includes('sub2api') || (providers.includes('antigravity') && ['gemini', 'claude'].includes(inferProvider(to) ?? ''))) {
      ids.push(from)
      continue
    }
    const provider = inferProvider(to)
    if (providers.includes('grsai') && GRSAI_MODELS.includes(to)) { ids.push(from); continue }
    if (provider) {
      if (providers.includes(provider) && (!requested || requested === provider)) ids.push(from)
      continue
    }
    if (requested || providers.length === 1) ids.push(from)
  }
}

export function isProviderAllowed(provider: ProviderId, key: ModelDiscoveryKey): boolean {
  return providerScope(key, provider).length > 0
}

/**
 * Providers whose upstream catalog may still list names the relay rejects or
 * the provider has retired. Applied after mappings and custom entries, using
 * the provider that handles the request. Aggregator routes and explicit routes
 * to other providers keep their own rules.
 */
const CATALOG_MODEL_FILTERS: Partial<Record<ProviderId, (model: string) => boolean>> = {
  openai: (model) => {
    const effort = parseGpt63Astra(model)?.effort
    return !isRetiredOpenAISubscriptionModel(model) && (!effort || GPT63_EFFORTS.includes(effort))
  },
  deepseek: isForwardableDeepseekModel,
  xiaomi: (model) => !isRetiredXiaomiModel(model)
}

export function listModelIdsForKey(key: ModelDiscoveryKey, requested?: ProviderId): string[] {
  const providers = providerScope(key, requested)
  const ids: string[] = []
  for (const provider of providers) {
    for (const model of [
      ...(key.providerModels?.[provider] ?? DEFAULT_MODELS[provider]),
      ...Object.keys(key.catalogModels?.[provider] ?? {})
    ]) {
      const target = mapRequestedModel(model, key.modelMappings)
      if (provider === 'sub2api' && isMiniMaxImageModel(target)) continue
      const targetProvider = inferProvider(target)
      if (provider === 'antigravity' && targetProvider && !['gemini', 'claude'].includes(targetProvider)) continue
      if (provider !== 'sub2api' && provider !== 'antigravity' && provider !== 'grsai' && targetProvider && !providers.includes(targetProvider)) continue
      if (isAllowedModel(model, key.allowedModels) && !ids.includes(model)) ids.push(model)
    }
  }
  includeMappedModels(ids, key, providers, requested)
  includeCustomAllowedModels(ids, key, providers, requested)
  return ids.filter((model) => {
    if (!isGroupModelAllowed(model, key.groupAllowedModels)) return false
    const target = mapRequestedModel(model, key.modelMappings)
    if (isMiniMaxImageModel(target) && !providers.includes('minimax')) return false
    const aggregator = providers.length === 1 && ['sub2api', 'antigravity'].includes(providers[0]!)
      ? providers[0]
      : undefined
    const routeProvider = requested ?? aggregator ?? inferProvider(target)
    const filter = routeProvider ? CATALOG_MODEL_FILTERS[routeProvider] : undefined
    return !filter || filter(target)
  })
}

export function listOpenAIStyleModels(key: ModelDiscoveryKey, requested?: ProviderId): ModelItem[] {
  const providers = providerScope(key, requested)
  return listModelIdsForKey(key, requested).map((id) => {
    const target = mapRequestedModel(id, key.modelMappings)
    const routeProvider = requested ?? (providers.length === 1 ? providers[0] : inferProvider(target))
    const astra = routeProvider === 'openai' ? parseGpt63Astra(target) : null
    const catalog = routeProvider ? key.catalogModels?.[routeProvider] : undefined
    const capability = catalog?.[target] ?? (astra ? catalog?.[astra.model] : undefined)
    // Respect explicit account capabilities. Third-party gateways can have
    // different audio support and must declare it themselves.
    const levels = astra?.effort ? [astra.effort] : GPT63_EFFORTS
    const claude56 = routeProvider === 'claude' && CLAUDE_56.test(target)
    const vision = (routeProvider === 'minimax' && key.miniMaxVision?.has(target.toLowerCase())) ||
      (routeProvider === 'zhipu' && /^glm-4\.[56]v(?:$|-)/i.test(target))
    return {
      ...(claude56 ? {
        context_window: 1_000_000,
        supported_reasoning_levels: CLAUDE_56_EFFORTS.map(effort => ({ effort, description: effort })),
      } : {}),
      ...(vision || claude56 ? { input_modalities: ['text', 'image'] } : {}),
      ...(astra && !capability ? { input_modalities: ['text', 'image', 'audio'] } : {}),
      ...capability,
      ...(astra && capability && !capability.service_tiers ? { service_tiers: [] } : {}),
      ...(astra && (!capability || astra.effort) ? {
        supported_reasoning_levels: levels.map(effort => ({ effort, description: effort })),
      } : {}),
      id,
      object: 'model',
      created: CREATED_AT,
      owned_by: publicModelProvider(routeProvider === 'grsai' ? 'grsai' : inferProvider(target) ?? requested ?? 'model-bridge', target),
      type: 'model',
      display_name: id === target ? (capability?.display_name ?? (id === GPT63_ASTRA ? 'GPT-6.3 Astra' : displayName(id))) : displayName(id)
    }
  })
}

export function listGeminiModels(key: ModelDiscoveryKey, provider: 'gemini' | 'sub2api' | 'antigravity' = 'gemini'): GeminiModelItem[] {
  return listModelIdsForKey(key, provider)
    .filter(
      (id) => provider === 'gemini' || provider === 'antigravity' || inferProvider(mapRequestedModel(id, key.modelMappings)) === 'gemini'
    )
    .map((id) => ({
      name: `models/${id}`,
      version: '001',
      displayName: displayName(id),
      supportedGenerationMethods: ['generateContent', 'streamGenerateContent']
    }))
}

/** Page the authorized catalog, never the raw upstream list. A changed list
 * invalidates old cursors so SDKs do not silently skip or repeat models. */
export function paginateGeminiModels(models: GeminiModelItem[], query: { pageSize?: unknown; pageToken?: unknown }) {
  const { pageSize, pageToken } = query
  if (pageSize != null && (typeof pageSize !== 'string' || !/^\d+$/.test(pageSize))) {
    return { error: 'pageSize must be a non-negative integer.' }
  }
  const size = Math.min(Number(pageSize) || 50, 1000)
  if (!pageToken && models.length <= size) return { models }
  const fingerprint = createHash('sha256').update(JSON.stringify([size, models.map(model => model.name)]))
    .digest('base64url').slice(0, 16)
  let start = 0
  if (pageToken != null && pageToken !== '') {
    const match = typeof pageToken === 'string' && /^([1-9]\d*)\.([\w-]{16})$/.exec(pageToken)
    if (!match || match[2] !== fingerprint || Number(match[1]) >= models.length || Number(match[1]) % size !== 0) {
      return { error: 'Invalid or expired pageToken. Restart from the first page.' }
    }
    start = Number(match[1])
  }
  const end = start + size
  return { models: models.slice(start, end), ...(end < models.length ? { nextPageToken: `${end}.${fingerprint}` } : {}) }
}
