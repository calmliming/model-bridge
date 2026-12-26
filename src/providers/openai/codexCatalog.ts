/**
 * Codex remote model catalog (`model_catalog_url`, Codex 0.156+).
 *
 * Codex fetches `<model_catalog_url>?client_version=<v>` with the provider's
 * API key and expects the same manifest the ChatGPT backend serves at
 * /backend-api/codex/models: `{ "models": [ { "slug": ..., ... } ] }`. The relay
 * proxies that manifest through one of its OpenAI OAuth accounts and keeps only
 * the models the caller's key and group may use, so the picker never offers a
 * model the gateway would reject.
 */

import { fetchWithConnectTimeout } from '../../http/upstream'
import { CODEX_BASE_INSTRUCTIONS, CODEX_ORIGINATOR, CODEX_USER_AGENT } from './constants'
import { createHash } from 'node:crypto'
import { mapRequestedModel, type ModelMappings } from '../../keys/modelMapping'
import { catalogTierId, normalizeModalities, type CatalogModel } from '../modelCatalog'
import { GPT63_EFFORTS, parseGpt63Astra } from './models'

const CODEX_MODELS_URL = 'https://chatgpt.com/backend-api/codex/models'
const MAX_MANIFEST_BYTES = 1 << 20
const CACHE_TTL_MS = 60_000
const CACHE_MAX_ENTRIES = 64

export class CodexCatalogError extends Error {
  constructor(message: string, readonly statusCode: number) {
    super(message)
  }
}

/** Codex sends its own semantic version; anything else is not a catalog request. */
export function codexClientVersion(value: unknown): string | null {
  return typeof value === 'string' && /^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(value) ? value : null
}

type Manifest = Record<string, unknown> & { models: unknown[] }

const cache = new Map<string, { manifest: Manifest; expiresAt: number }>()

function modelSlug(entry: unknown): string | null {
  const slug = entry && typeof entry === 'object' ? (entry as { slug?: unknown }).slug : undefined
  return typeof slug === 'string' && slug.trim() ? slug : null
}

/** Only the account and client version that supplied a usable catalog can reuse it. */
export function lastGoodCodexManifest(accountId: string, clientVersion: string): Manifest | undefined {
  return cache.get(`${accountId}:${clientVersion}`)?.manifest
}

async function boundedText(response: Response): Promise<string> {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > MAX_MANIFEST_BYTES) {
      await reader.cancel()
      throw new CodexCatalogError('Codex model catalog exceeds 1 MB', 502)
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString('utf8')
}

const inFlight = new Map<string, Promise<Manifest>>()

export function fetchCodexManifest(input: Parameters<typeof fetchManifest>[0]): Promise<Manifest> {
  const key = input.accountId + ':' + input.clientVersion
  const pending = inFlight.get(key)
  if (pending) return pending
  const work = fetchManifest(input).finally(() => inFlight.delete(key))
  inFlight.set(key, work)
  return work
}

/** Fetches (or reuses for 60s) the upstream manifest for one account and client version. */
async function fetchManifest(input: {
  accountId: string
  token: string
  chatgptAccountId?: string | null
  clientVersion: string
  now?: number
}): Promise<Manifest> {
  const now = input.now ?? Date.now()
  const key = `${input.accountId}:${input.clientVersion}`
  const cached = cache.get(key)
  if (cached && cached.expiresAt > now) return cached.manifest
  const headers: Record<string, string> = {
    authorization: `Bearer ${input.token}`,
    accept: 'application/json',
    'user-agent': CODEX_USER_AGENT,
    originator: CODEX_ORIGINATOR,
  }
  if (input.chatgptAccountId && /^[\w-]{1,200}$/.test(input.chatgptAccountId)) headers['ChatGPT-Account-ID'] = input.chatgptAccountId
  let response: Response
  try {
    response = await fetchWithConnectTimeout(
      `${CODEX_MODELS_URL}?${new URLSearchParams({ client_version: input.clientVersion })}`,
      { headers, signal: AbortSignal.timeout(15_000) },
    )
  } catch {
    throw new CodexCatalogError('Codex model catalog is unavailable', 503)
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined)
    throw new CodexCatalogError(`Codex model catalog upstream returned HTTP ${response.status}`, 502)
  }
  let manifest: unknown
  try {
    manifest = JSON.parse(await boundedText(response))
  } catch (err) {
    if (err instanceof CodexCatalogError) throw err
    throw new CodexCatalogError('Codex model catalog is not valid JSON', 502)
  }
  if (!manifest || typeof manifest !== 'object' || !Array.isArray((manifest as { models?: unknown }).models)) {
    throw new CodexCatalogError('Codex model catalog is not a valid manifest', 502)
  }
  const valid = manifest as Manifest
  if (!valid.models.some(modelSlug)) throw new CodexCatalogError('Codex model catalog has no usable models', 502)
  cache.delete(key)
  if (cache.size >= CACHE_MAX_ENTRIES) cache.delete(cache.keys().next().value!)
  cache.set(key, { manifest: valid, expiresAt: now + CACHE_TTL_MS })
  return valid
}

/** Keeps manifest entries whose slug the caller may use; other fields pass through. */
export function filterCodexManifest(manifest: Manifest, allowed: (model: string) => boolean): Manifest {
  return {
    ...manifest,
    models: manifest.models.filter(entry => {
      const slug = modelSlug(entry)
      return slug !== null && allowed(slug)
    }),
  }
}

/** Builds a Codex ModelInfo manifest from the gateway's already filtered discovery list. */
export function buildLocalCodexManifest(catalog: CatalogModel[], mappings?: ModelMappings | null): Manifest {
  const models = catalog.map((model, priority) => {
    const astra = parseGpt63Astra(mapRequestedModel(model.id, mappings))
    const tiers = model.service_tiers?.filter(tier => !astra || tier.id === 'priority') ??
      (astra ? [{ id: 'priority', name: 'Fast', description: 'Fast mode (2x)' }] : undefined)
    const levels = model.supported_reasoning_levels ?? [{ effort: 'medium', description: 'Medium' }]
    return {
      slug: model.id,
      display_name: model.display_name ?? model.id,
      description: null,
      default_reasoning_level: levels.find(level => level.effort === (astra ? 'low' : 'medium'))?.effort ?? levels[0]?.effort,
      supported_reasoning_levels: levels,
      shell_type: 'unified_exec',
      visibility: 'list',
      supported_in_api: true,
      priority,
      availability_nux: null,
      upgrade: null,
      base_instructions: CODEX_BASE_INSTRUCTIONS,
      model_messages: { instructions_template: CODEX_BASE_INSTRUCTIONS },
      supports_reasoning_summaries: true,
      default_reasoning_summary: 'auto',
      support_verbosity: false,
      default_verbosity: null,
      apply_patch_tool_type: null,
      web_search_tool_type: 'text',
      truncation_policy: { mode: 'bytes', limit: 10_000 },
      supports_parallel_tool_calls: !!astra,
      context_window: model.context_window ?? (astra ? 272_000 : undefined),
      max_context_window: model.max_context_window ?? model.context_window ?? (astra ? 872_000 : undefined),
      ...(tiers ? { service_tiers: tiers } : {}),
      experimental_supported_tools: [],
      input_modalities: model.input_modalities?.filter(value => value === 'text' || value === 'image' || value === 'audio') ?? ['text'],
    }
  })
  return { models, etag: createHash('sha256').update(JSON.stringify(models)).digest('hex') }
}

/** Project capabilities from the actual target before checking public-name policy. */
export function projectCodexManifest(manifest: Manifest, mappings: ModelMappings | null | undefined,
  allowed: (model: string, target: string) => boolean, shared?: Record<string, CatalogModel>): Manifest {
  const source = new Map<string, Record<string, unknown>>()
  for (const entry of manifest.models) {
    if (entry && typeof entry === 'object' && typeof (entry as { slug?: unknown }).slug === 'string') {
      const item = entry as Record<string, unknown> & { slug: string }
      const slug = item.slug.trim()
      const common = shared?.[slug]
      let projected = item
      if (Array.isArray(item.input_modalities)) {
        const modes = normalizeModalities(item.input_modalities)
        const input = common?.input_modalities ? modes.filter(mode => common.input_modalities!.includes(mode)) : modes
        projected = { ...projected, input_modalities: input }
      }
      if (Array.isArray(item.service_tiers) && (common || parseGpt63Astra(slug))) {
        const commonIds = common ? new Set(common.service_tiers?.map(tier => tier.id)) : undefined
        const astra = !!parseGpt63Astra(slug)
        const seen = new Set<string>()
        const tiers = item.service_tiers.filter(raw => {
          const id = catalogTierId(raw)
          if (!id || seen.has(id) || (astra && id !== 'priority') || (commonIds && !commonIds.has(id))) return false
          seen.add(id)
          return true
        })
        projected = { ...projected, service_tiers: tiers }
      }
      source.set(slug.toLowerCase(), projected)
    }
  }
  const names = [...source.values()].map(entry => String(entry.slug))
  names.push(...Object.keys(mappings ?? {}).filter(name => !name.includes('*')).map(name => name.trim()))
  const seen = new Set<string>()
  const models: unknown[] = []
  for (const name of names) {
    if (!name || seen.has(name.toLowerCase())) continue
    seen.add(name.toLowerCase())
    const target = mapRequestedModel(name, mappings)
    const astra = parseGpt63Astra(target)
    const entry = source.get(astra?.model ?? target.toLowerCase())
    if (!entry || !allowed(name, target)) continue
    if (astra?.effort) {
      if (!GPT63_EFFORTS.includes(astra.effort)) continue
      models.push({ ...entry, slug: name, display_name: name, default_reasoning_level: astra.effort,
        supported_reasoning_levels: [{ effort: astra.effort, description: astra.effort }] })
    } else {
      models.push(name === entry.slug ? entry : { ...entry, slug: name, display_name: name })
    }
  }
  const unchanged = models.length === manifest.models.length && models.every((entry, i) => entry === manifest.models[i])
  return { ...manifest, models, ...(!unchanged && typeof manifest.etag === 'string'
    ? { etag: createHash('sha256').update(JSON.stringify(models)).digest('hex') } : {}) }
}

/** Test helper. */
export function resetCodexCatalogCache(): void {
  cache.clear()
}
