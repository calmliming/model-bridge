import { describe, expect, it } from 'vitest'
import { mergeCatalogModels, parseModelCatalog, readCatalogSnapshot } from './modelCatalog'
import { listOpenAIStyleModels } from './modelDiscovery'

describe('model catalog capability normalization', () => {
  it('reads Codex manifests and compatible lists without exposing unrelated fields', () => {
    const models = parseModelCatalog({ models: [{ slug: 'gpt-new', display_name: 'New model', context_window: 100000, max_context_window: 200000,
      input_modalities: ['text', 'image', 'secret'], supported_reasoning_levels: [{ effort: 'high', description: 'High' }], token: 'private', instructions: 'not a capability' },
      { slug: 'hidden', visibility: 'hide' }, { slug: 'unavailable', supported_in_api: false }] })
    expect(models).toEqual([{ id: 'gpt-new', display_name: 'New model', context_window: 100000, max_context_window: 200000,
      input_modalities: ['text', 'image'], supported_reasoning_levels: [{ effort: 'high', description: 'High' }] }])
    expect(parseModelCatalog({ data: [{ id: 'namespace/model' }, { id: 'namespace/model' }] })).toEqual([{ id: 'namespace/model' }])
    expect(readCatalogSnapshot({ modelCatalog: { version: 1, sourceKey: 'source', syncedAt: 10, models } }, 'source')?.models).toEqual(models)
    expect(readCatalogSnapshot({ modelCatalog: { version: 1, sourceKey: 'old', syncedAt: 10, models } }, 'new')).toBeNull()
  })
  it('normalizes MIME inputs and intersects service tiers by id without leaking private fields', () => {
    const [a, b] = parseModelCatalog({ data: [
      { id: 'a', input_modalities: [' TEXT/PLAIN ', 'text', 'image/png', 'audio/wav', 'audio/mpeg', 'application/json'],
        service_tiers: [{ id: 'priority', name: 'Fast', internal: 1 }, { id: 'ultrafast' }, { id: 'priority' }] },
      { id: 'b', input_modalities: ['text', 'image/jpeg'], service_tiers: [{ id: 'priority', name: 'Faster' }] },
    ] })
    expect(a!.input_modalities).toEqual(['text', 'image', 'audio'])
    const merged = mergeCatalogModels(a!, { ...b!, id: 'a' })
    expect(merged.input_modalities).toEqual(['text', 'image'])
    expect(merged.service_tiers).toEqual([{ id: 'priority', name: 'Fast' }])
    expect(mergeCatalogModels(a!, { id: 'a' }).service_tiers).toEqual([])
    expect(mergeCatalogModels({ id: 'a' }, a!).service_tiers).toEqual([])
  })

  it('does not add a default Fast tier to an observed Astra with no declared tiers', () => {
    const id = 'gpt-6.3-astra'
    const models = listOpenAIStyleModels({ allowedProviders: ['openai'], allowedModels: null, providerModels: { openai: [id] },
      catalogModels: { openai: { [id]: { id } } } }, 'openai')
    expect(models[0]?.service_tiers).toEqual([])
  })
  it('distinguishes a valid empty catalog from an invalid response', () => {
    expect(parseModelCatalog({ data: [] })).toEqual([])
    expect(() => parseModelCatalog({ error: 'temporary failure' })).toThrow()
    expect(() => parseModelCatalog({ data: [{ id: '../private' }] })).toThrow()
    expect(() => parseModelCatalog({ data: Array(2001).fill({ id: 'model' }) })).toThrow()
  })
  it('does not overstate capabilities across accounts', () => {
    expect(mergeCatalogModels({ id: 'gpt-new', context_window: 200000, input_modalities: ['text', 'image'] },
      { id: 'gpt-new', context_window: 100000, input_modalities: ['text'] })).toMatchObject({ context_window: 100000, input_modalities: ['text'] })
    expect(mergeCatalogModels({ id: 'gpt-new', context_window: 200000 }, { id: 'gpt-new' })).not.toHaveProperty('context_window')
  })
  it('normalizes Google-style models/ prefixes without touching namespaces', () => {
    // Gemini / Antigravity 的 Code Assist 列表用 `models/xxx` 命名，relay 侧
    // 使用不带前缀的 id，目录必须归一化，否则调用 /v1/models 时对不上。
    expect(parseModelCatalog({ models: [{ name: 'models/gemini-2.5-pro', id: 'models/gemini-2.5-pro' }] }))
      .toEqual([{ id: 'gemini-2.5-pro' }])
    // `models/` 以外的斜杠是真实命名空间，必须原样保留。
    expect(parseModelCatalog({ data: [{ id: 'kimi-code/k3' }, { id: 'namespace/model' }] }))
      .toEqual([{ id: 'kimi-code/k3' }, { id: 'namespace/model' }])
  })
  it('applies key/group restrictions to dynamic models, aliases and capabilities', () => {
    const key = { allowedProviders: ['openai'], allowedModels: ['public'], groupAllowedModels: ['public'],
      modelMappings: { public: 'gpt-private' }, providerModels: { openai: ['gpt-private', 'gpt-other'] },
      catalogModels: { openai: { 'gpt-private': { id: 'gpt-private', context_window: 90000 } } } }
    expect(listOpenAIStyleModels(key)).toEqual([expect.objectContaining({ id: 'public', context_window: 90000 })])
    expect(listOpenAIStyleModels({ ...key, groupAllowedModels: [] })).toEqual([])
  })
  it('uses the routed provider’s capabilities when native and aggregator catalogs overlap', () => {
    const key = { allowedProviders: ['sub2api', 'openai'], allowedModels: ['gpt-shared'],
      catalogModels: { sub2api: { 'gpt-shared': { id: 'gpt-shared', context_window: 200000 } },
        openai: { 'gpt-shared': { id: 'gpt-shared', context_window: 100000 } } } }
    expect(listOpenAIStyleModels(key)[0]?.context_window).toBe(100000)
    expect(listOpenAIStyleModels(key, 'sub2api')[0]?.context_window).toBe(200000)
  })
})
