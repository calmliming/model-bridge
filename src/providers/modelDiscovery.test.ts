import { describe, expect, it } from 'vitest'
import { isProviderAllowed, listGeminiModels, listModelIdsForKey, listOpenAIStyleModels, paginateGeminiModels, type ModelDiscoveryKey } from './modelDiscovery'
const nativeImageModels = [
  'gpt-image-2.5-flare',
  'gpt-image-2.5-sunburst',
  'gpt-image-2.5-flare-2026-09-08',
  'gpt-image-2.5-sunburst-2026-09-08',
  'gpt-image-2.6-flare',
  'gpt-image-2.6-sunburst'
]

describe('model discovery', () => {
  it('discovers Claude 5.6 through permitted catalogs and keeps Antigravity account-scoped', () => {
    const ids = ['claude-opus-5-6', 'claude-sonnet-5-6']
    const key = { allowedProviders: ['claude'], allowedModels: null }
    const models = listOpenAIStyleModels(key)
    for (const id of ids) {
      const item = models.find(entry => entry.id === id)!
      expect(item).toMatchObject({ context_window: 1_000_000, input_modalities: ['text', 'image'] })
      expect(item.supported_reasoning_levels?.map(l => l.effort)).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
      expect(listModelIdsForKey({ ...key, allowedProviders: ['sub2api'] })).toContain(id)
      expect(listModelIdsForKey({ ...key, allowedProviders: ['antigravity'] })).not.toContain(id)
    }
    expect(listModelIdsForKey({ ...key, groupAllowedModels: [ids[0]!] })).toEqual([ids[0]])
  })
  it('defaults Gemini pages to 50 and caps requested page sizes at 1000', () => {
    const models = listGeminiModels({ allowedProviders: ['gemini'], allowedModels: null,
      providerModels: { gemini: Array.from({ length: 1001 }, (_, i) => 'gemini-' + i) } })
    expect(paginateGeminiModels(models, {})).toMatchObject({ models: models.slice(0, 50) })
    expect(paginateGeminiModels(models, { pageSize: '2000' })).toMatchObject({ models: models.slice(0, 1000) })
  })

  it('uses native Astra capabilities only as a fallback and preserves explicit upstream limits', () => {
    const model = 'gpt-6.3-astra'
    const key = { allowedProviders: ['openai'], allowedModels: [model] }
    const [item] = listOpenAIStyleModels(key)
    expect(item).toMatchObject({ id: model, display_name: 'GPT-6.3 Astra', input_modalities: ['text', 'image', 'audio'] })
    expect(item!.supported_reasoning_levels?.map(level => level.effort)).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    expect(listOpenAIStyleModels({ ...key, allowedProviders: ['sub2api'] })[0]).not.toHaveProperty('input_modalities')
    const catalogModels = { openai: { [model]: { id: model, input_modalities: ['text'] } } }
    expect(listOpenAIStyleModels({ ...key, catalogModels })[0]!.input_modalities).toEqual(['text'])
  })

  it('advertises Fable 5.2 and leaves Mythos 5.2 to account catalogs', () => {
    const key = { allowedProviders: ['claude'], allowedModels: null }
    expect(listModelIdsForKey(key, 'claude')).toContain('claude-fable-5-2')
    expect(listModelIdsForKey(key, 'claude')).not.toContain('claude-mythos-5-2')
    expect(listModelIdsForKey({ ...key, providerModels: { claude: ['claude-mythos-5-2'] } }, 'claude'))
      .toEqual(['claude-mythos-5-2'])
    expect(listModelIdsForKey({ ...key, allowedProviders: ['antigravity'] })).not.toContain('claude-fable-5-2')
  })

  it('filters GPT-5.5 from static, stale, custom and mapped native subscription catalogs', () => {
    const retired = ['gpt-5.5', 'GPT-5-5', 'gpt-5.5-2026-04-23']
    for (const requested of [undefined, 'openai'] as const) {
      expect(listModelIdsForKey({ allowedProviders: ['openai'], allowedModels: null }, requested)).not.toContain('gpt-5.5')
      expect(listModelIdsForKey({ allowedProviders: ['openai'], allowedModels: retired }, requested)).toEqual([])
      expect(listModelIdsForKey({ allowedProviders: ['openai'], allowedModels: null,
        providerModels: { openai: retired }, catalogModels: { openai: { 'gpt-5.5': { id: 'gpt-5.5' } } },
      }, requested)).toEqual([])
      expect(listModelIdsForKey({ allowedProviders: ['openai'], allowedModels: ['public'],
        modelMappings: { 'pub*': 'gpt-5.5' },
      }, requested)).toEqual([])
    }
  })

  it('evaluates GPT-5.5 retirement after exactly one model mapping', () => {
    const key = { allowedProviders: ['openai'], allowedModels: ['gpt-5.5', 'alias'],
      modelMappings: { 'gpt-5.5': 'gpt-6.1-sol', alias: 'gpt-5.5' } }
    expect(listModelIdsForKey(key)).toEqual(['gpt-5.5'])
    expect(listModelIdsForKey(key, 'openai')).toEqual(['gpt-5.5'])
    expect(listModelIdsForKey({ ...key, allowedProviders: ['openai', 'sub2api'] })).toEqual(['gpt-5.5'])
  })

  it('preserves GPT-5.5 on aggregator routes, including mixed keys using an explicit route', () => {
    expect(listModelIdsForKey({ allowedProviders: ['sub2api'], allowedModels: null })).toContain('gpt-5.5')
    const key = { allowedProviders: ['openai', 'sub2api'], allowedModels: ['gpt-5.5', 'alias'],
      modelMappings: { alias: 'gpt-5.5' } }
    expect(listModelIdsForKey(key)).toEqual([])
    expect(listModelIdsForKey(key, 'openai')).toEqual([])
    expect(listModelIdsForKey(key, 'sub2api')).toEqual(['gpt-5.5', 'alias'])
  })

  it.each<{ key: ModelDiscoveryKey; expected: string[] }>([
    { key: { allowedProviders: ['deepseek'], allowedModels: ['deepseek-typo'] }, expected: [] },
    { key: { allowedProviders: ['deepseek'], allowedModels: null, groupAllowedModels: ['deepseek-typo'] }, expected: [] },
    { key: { allowedProviders: ['deepseek'], allowedModels: null, modelMappings: { alias: 'deepseek-typo' } }, expected: ['deepseek-flash', 'deepseek-v4-pro'] },
    { key: { allowedProviders: ['deepseek'], allowedModels: null, modelMappings: { 'deepseek-v4-pro': 'deepseek-typo' } }, expected: ['deepseek-flash'] },
    { key: { allowedProviders: ['deepseek'], allowedModels: null, modelMappings: { 'deepseek-*': 'deepseek-typo' } }, expected: [] },
  ])('filters rejected targets from catalogs, mappings and explicit allowlists: %j', ({ key, expected }) => {
    for (const provider of [undefined, 'deepseek'] as const) {
      expect(listModelIdsForKey(key, provider)).toEqual(expected)
    }
  })

  it('checks mapped targets instead of rejecting valid aliases in the source catalog', () => {
    const key = {
      allowedProviders: ['deepseek'], allowedModels: null,
      providerModels: { deepseek: ['deepseek-custom'] },
      modelMappings: { 'deepseek-*': 'DeepSeek-FLASH[1M][1m]' },
    }
    expect(listModelIdsForKey(key)).toEqual(['deepseek-custom'])
    expect(listModelIdsForKey(key, 'deepseek')).toEqual(['deepseek-custom'])
  })

  it('keeps normalized long-context model names visible', () => {
    expect(listModelIdsForKey({
      allowedProviders: ['deepseek'], allowedModels: ['DeepSeek-FLASH[1M]'],
    })).toEqual(['DeepSeek-FLASH[1M]'])
  })

  it('applies native validation to mixed-provider keys but preserves aggregator passthrough', () => {
    const key = { allowedProviders: ['deepseek', 'sub2api'], allowedModels: ['deepseek-custom'] }
    expect(listModelIdsForKey(key)).toEqual([])
    expect(listModelIdsForKey(key, 'deepseek')).toEqual([])
    expect(listModelIdsForKey(key, 'sub2api')).toEqual(['deepseek-custom'])
    expect(listModelIdsForKey({ ...key, allowedProviders: ['sub2api'] })).toEqual(['deepseek-custom'])
  })

  it('preserves DeepSeek-looking names mapped to an allowed non-DeepSeek provider', () => {
    const key = {
      allowedProviders: ['deepseek', 'openai'], allowedModels: ['deepseek-custom'],
      providerModels: { deepseek: ['deepseek-custom'] },
      modelMappings: { 'deepseek-*': 'gpt-5.4' },
    }
    expect(listModelIdsForKey(key)).toEqual(['deepseek-custom'])
    expect(listModelIdsForKey(key, 'openai')).toEqual(['deepseek-custom'])
  })

  it('advertises V4.1 Flash while keeping explicit legacy names discoverable', () => {
    expect(
      listModelIdsForKey({
        allowedProviders: ['deepseek'],
        allowedModels: null
      })
    ).toEqual(['deepseek-flash', 'deepseek-v4-pro'])
    const legacy = ['deepseek-v4-flash', 'deepseek-v4-flash-vision-exp']
    expect(
      listModelIdsForKey({
        allowedProviders: ['deepseek'],
        allowedModels: legacy
      })
    ).toEqual(legacy)
  })
  it('never advertises a deepseek name the relay would reject', () => {
    // The account catalog syncs upstream /models wholesale, so names outside
    // the forwardable set can land here — listing them makes the gateway
    // advertise models it answers with a 400.
    const key = {
      allowedProviders: ['deepseek'],
      allowedModels: null,
      catalogModels: {
        deepseek: {
          'deepseek-v4.1-pro': { id: 'deepseek-v4.1-pro' },
          'deepseek-v4-flash-thinking': { id: 'deepseek-v4-flash-thinking' },
          'deepseek-v4-flash': { id: 'deepseek-v4-flash' },
          'deepseek-chat': { id: 'deepseek-chat' }
        }
      }
    }
    // Whitelisted names and the legacy aliases mapModel still resolves survive.
    expect(listModelIdsForKey(key)).toContain('deepseek-v4-flash')
    expect(listModelIdsForKey(key)).toContain('deepseek-chat')
    expect(listModelIdsForKey(key)).not.toContain('deepseek-v4.1-pro')
    expect(listModelIdsForKey(key)).not.toContain('deepseek-v4-flash-thinking')
  })

  it('never advertises a retired MiMo model the upstream catalog still lists', () => {
    // Xiaomi keeps V2.5 in /v1/models until it stops resolving on 2026-10-21,
    // and the account catalog replaces the static list wholesale.
    const key = {
      allowedProviders: ['xiaomi', 'sub2api'],
      allowedModels: null,
      providerModels: { xiaomi: ['mimo-v2.6-pro', 'mimo-v2.5-pro', 'mimo-v2.5', 'mimo-v2.5-tts'] },
      catalogModels: {
        xiaomi: { 'mimo-v2.6-flash': { id: 'mimo-v2.6-flash' }, 'MiMo-V2.5': { id: 'MiMo-V2.5' } }
      }
    }
    for (const requested of [undefined, 'xiaomi'] as const) {
      const models = listModelIdsForKey(key, requested)
      expect(models).toEqual(expect.arrayContaining(['mimo-v2.6-pro', 'mimo-v2.6-flash', 'mimo-v2.5-tts']))
      for (const retired of ['mimo-v2.5-pro', 'mimo-v2.5', 'MiMo-V2.5']) expect(models).not.toContain(retired)
    }
    // An alias whose target is retired is hidden too.
    expect(listModelIdsForKey({ ...key, modelMappings: { 'mimo-old': 'mimo-v2.5-pro' }, allowedModels: ['mimo-old'] })).toEqual([])
  })

  it('discovers cross-provider aliases under the mapped provider', () => {
    const key = {
      allowedProviders: ['openai'],
      allowedModels: ['deepseek-v4-pro'],
      modelMappings: { 'deepseek-v4-pro': 'gpt-5.4' }
    }
    expect(listModelIdsForKey(key, 'openai')).toEqual(['deepseek-v4-pro'])
    expect(listOpenAIStyleModels(key)[0]).toMatchObject({
      id: 'deepseek-v4-pro',
      owned_by: 'openai'
    })
  })

  it('hides both curated and custom aliases whose mapped provider is forbidden', () => {
    const key = {
      allowedProviders: ['deepseek'],
      allowedModels: ['deepseek-v4-pro', 'deepseek-custom'],
      modelMappings: {
        'deepseek-v4-pro': 'gpt-5.4',
        'deepseek-custom': 'gpt-5.4'
      }
    }
    expect(listModelIdsForKey(key)).toEqual([])
  })
  it('returns all default models for unrestricted keys', () => {
    const models = listModelIdsForKey({
      allowedProviders: null,
      allowedModels: null
    })
    expect(models).toEqual(
      expect.arrayContaining([
        'gpt-6.3-astra',
        'gpt-6.2-astra',
        'gpt-6.2-sol',
        'gpt-6.1-terra',
        'gpt-6.1-sol',
        'claude-fable-5-1',
        'claude-sonnet-5-5',
        'claude-sonnet-5',
        'gemini-3.8-flash',
        'gemini-3.7-flash',
        'gemini-3.6-flash',
        'mimo-v2.6-pro',
        'mimo-v2.6-flash',
        'mimo-v2.6-pro-ultraspeed',
        'glm-5.3',
        'glm-5.3-flashx',
        'qwen4-max',
        'qwen3.8-max',
        'qwen3.8-flash',
        'kimi-k2.7-code-highspeed',
        'MiniMax-H3-Image',
        'MiniMax-H3-Image-Highspeed',
        'deepseek-v4-pro'
      ])
    )
    // Retired for ChatGPT-signed-in Codex, or (MiMo V2.5) taken off the shelf
    // by Xiaomi: none of them may be advertised any more.
    for (const retired of ['gpt-5.5', 'gpt-5.4', 'gpt-5.4-mini', 'gpt-5.3-codex', 'gpt-5.3-codex-spark', 'mimo-v2.5-pro', 'mimo-v2.5']) {
      expect(models).not.toContain(retired)
    }
    expect(models).not.toEqual(
      expect.arrayContaining([
        'claude-mythos-5-1',
        'gemini-3-pro-preview',
        'glm-5.1',
        'qwen3-coder-plus',
        'deepseek-chat',
        'deepseek-reasoner'
      ])
    )
  })

  it('honors provider restrictions', () => {
    const key = { allowedProviders: ['openai'] as const, allowedModels: null }
    expect(isProviderAllowed('openai', key)).toBe(true)
    expect(isProviderAllowed('deepseek', key)).toBe(false)
    expect(listModelIdsForKey(key)).toEqual([
      'gpt-6.3-astra',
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
      'gpt-image-2',
      ...nativeImageModels
    ])
  })

  it('honors exact and wildcard model restrictions', () => {
    const key = {
      allowedProviders: null,
      allowedModels: ['gpt-*', 'deepseek-v4-pro']
    }
    expect(listModelIdsForKey(key)).toEqual([
      'gpt-6.3-astra',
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
      'gpt-image-2',
      ...nativeImageModels,
      'deepseek-v4-pro',
      'gpt-image-2-vip',
      'gpt-image-2.5',
      'gpt-image-2.6'
    ])
  })

  it('includes custom exact models when the provider can be inferred', () => {
    const key = { allowedProviders: null, allowedModels: ['gpt-custom'] }
    expect(listModelIdsForKey(key)).toEqual(['gpt-custom'])
  })

  it('only exposes limited-access Claude models when explicitly allowed', () => {
    const key = {
      allowedProviders: ['claude'] as const,
      allowedModels: ['claude-mythos-5-1']
    }
    expect(listModelIdsForKey(key)).toEqual(['claude-mythos-5-1'])
  })

  it('includes client-facing model mapping names', () => {
    const key = {
      allowedProviders: ['openai'] as const,
      allowedModels: null,
      modelMappings: { 'gpt-public': 'gpt-5.4' }
    }
    expect(listModelIdsForKey(key)).toEqual([
      'gpt-6.3-astra',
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
      'gpt-image-2',
      ...nativeImageModels,
      'gpt-public'
    ])
  })

  it('discovers MiniMax H3-Image variants through the native MiniMax routes', () => {
    const images = ['MiniMax-H3-Image', 'MiniMax-H3-Image-Highspeed']
    expect(listModelIdsForKey({ allowedProviders: ['minimax'], allowedModels: null })).toEqual([
      'MiniMax-M4', 'MiniMax-M4-Highspeed', 'MiniMax-M3.1-Flash',
      'MiniMax-M3', 'MiniMax-M2.7', 'MiniMax-M2.7-highspeed', 'MiniMax-M2.5',
      ...images,
    ])
    const sub2api = { allowedProviders: ['sub2api'], allowedModels: null }
    expect(listModelIdsForKey(sub2api)).toContain('MiniMax-M3')
    expect(listModelIdsForKey(sub2api).filter(model => images.includes(model))).toEqual([])

    const mixed = { ...sub2api, allowedProviders: ['sub2api', 'minimax'] }
    expect(listModelIdsForKey(mixed)).toEqual(expect.arrayContaining(images))
    expect(listModelIdsForKey(mixed, 'sub2api').filter(model => images.includes(model))).toEqual([])
  })

  it('excludes MiniMax image IDs and aliases from a synced Sub2API catalog', () => {
    const key = {
      allowedProviders: ['sub2api'], allowedModels: null,
      providerModels: { sub2api: ['MiniMax-M3', 'MiniMax-H3-Image'] },
      catalogModels: { sub2api: { 'MiniMax-H3-Image-Highspeed': { id: 'MiniMax-H3-Image-Highspeed' } } },
      modelMappings: { 'image-alias': 'MiniMax-H3-Image-Highspeed' },
    }
    expect(listModelIdsForKey(key)).toEqual(['MiniMax-M3'])
    expect(listModelIdsForKey({ ...key, allowedProviders: ['sub2api', 'minimax'] }, 'sub2api')).toEqual(['MiniMax-M3'])
  })

  it('discovers K3.1 Pro and keeps K3 aliases for Kimi-scoped keys', () => {
    const key = { allowedProviders: ['kimi'] as const, allowedModels: null }
    expect(listModelIdsForKey(key)).toEqual([
      'kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed', 'k3.1-pro', 'k3.1-pro-highspeed',
      'kimi-k3', 'kimi-k2.7-code', 'kimi-k2.7-code-highspeed', 'kimi-k2.6',
      'k3', 'k3-256k', 'kimi-code/k3',
    ])
  })

  it('returns Gemini API model objects', () => {
    const key = {
      allowedProviders: ['gemini'] as const,
      allowedModels: ['gemini-*']
    }
    expect(listGeminiModels(key)).toEqual([
      {
        name: 'models/gemini-4-carbon',
        version: '001',
        displayName: 'Gemini 4 Carbon',
        supportedGenerationMethods: ['generateContent', 'streamGenerateContent']
      },
      {
        name: 'models/gemini-4-neon',
        version: '001',
        displayName: 'Gemini 4 Neon',
        supportedGenerationMethods: ['generateContent', 'streamGenerateContent']
      },
      {
        name: 'models/gemini-helium',
        version: '001',
        displayName: 'Gemini Helium',
        supportedGenerationMethods: ['generateContent', 'streamGenerateContent']
      },
      {
        name: 'models/gemini-4-hydrogen',
        version: '001',
        displayName: 'Gemini 4 Hydrogen',
        supportedGenerationMethods: ['generateContent', 'streamGenerateContent']
      },
      {
        name: 'models/gemini-4-argon',
        version: '001',
        displayName: 'Gemini 4 Argon',
        supportedGenerationMethods: ['generateContent', 'streamGenerateContent']
      },
      {
        name: 'models/gemini-3.8-flash',
        version: '001',
        displayName: 'Gemini 3.8 Flash',
        supportedGenerationMethods: ['generateContent', 'streamGenerateContent']
      },
      {
        name: 'models/gemini-3.7-flash',
        version: '001',
        displayName: 'Gemini 3.7 Flash',
        supportedGenerationMethods: ['generateContent', 'streamGenerateContent']
      },
      {
        name: 'models/gemini-3.6-flash',
        version: '001',
        displayName: 'Gemini 3.6 Flash',
        supportedGenerationMethods: ['generateContent', 'streamGenerateContent']
      },
      {
        name: 'models/gemini-3.1-pro-preview',
        version: '001',
        displayName: 'Gemini 3.1 Pro Preview',
        supportedGenerationMethods: ['generateContent', 'streamGenerateContent']
      },
      {
        name: 'models/gemini-3.5-flash',
        version: '001',
        displayName: 'Gemini 3.5 Flash',
        supportedGenerationMethods: ['generateContent', 'streamGenerateContent']
      },
      {
        name: 'models/gemini-3.5-flash-lite',
        version: '001',
        displayName: 'Gemini 3.5 Flash Lite',
        supportedGenerationMethods: ['generateContent', 'streamGenerateContent']
      },
      {
        name: 'models/gemini-3-flash',
        version: '001',
        displayName: 'Gemini 3 Flash',
        supportedGenerationMethods: ['generateContent', 'streamGenerateContent']
      },
      {
        name: 'models/gemini-3.1-pro-preview-customtools',
        version: '001',
        displayName: 'Gemini 3.1 Pro Preview Customtools',
        supportedGenerationMethods: ['generateContent', 'streamGenerateContent']
      },
      ...[['gemini-3.1-flash-lite-image', 'Gemini 3.1 Flash Lite Image'], ['gemini-3.1-flash-image-preview', 'Gemini 3.1 Flash Image Preview'], ['gemini-3-pro-image-preview', 'Gemini 3 Pro Image Preview'], ['gemini-nano-banana-3', 'Gemini Nano Banana 3']].map(([id, name]) => ({ name: 'models/' + id, displayName: name, version: '001', supportedGenerationMethods: ['generateContent', 'streamGenerateContent'] }))
    ])
  })

  it('discovers glm-5.4, gemini-4-neon, gemini-helium, gemini-nano-banana-3, and MiniMax M4/M3.1 models', () => {
    expect(listModelIdsForKey({ allowedProviders: ['zhipu'], allowedModels: null })).toContain('glm-5.4')
    const geminiIds = listModelIdsForKey({ allowedProviders: ['gemini'], allowedModels: null })
    expect(geminiIds).toEqual(expect.arrayContaining(['gemini-4-neon', 'gemini-helium', 'gemini-nano-banana-3']))
    const minimaxIds = listModelIdsForKey({ allowedProviders: ['minimax'], allowedModels: null })
    expect(minimaxIds).toEqual(expect.arrayContaining(['MiniMax-M4', 'MiniMax-M4-Highspeed', 'MiniMax-M3.1-Flash']))
  })
})

describe('group model restrictions', () => {
  it('intersects group policy with key policy and filters aliases by their requested name', () => {
    const key = {
      allowedProviders: ['minimax'],
      allowedModels: ['MiniMax-M3', 'alias'],
      groupAllowedModels: ['minimax-*'],
      modelMappings: { alias: 'MiniMax-M3' }
    }
    expect(listModelIdsForKey(key)).toEqual(['MiniMax-M3'])
    expect(listModelIdsForKey({ ...key, groupAllowedModels: ['alias'] })).toEqual(['alias'])
    expect(listModelIdsForKey({ ...key, groupAllowedModels: [] })).toEqual([])
  })
  it('includes custom exact group entries without widening key restrictions', () => {
    expect(
      listModelIdsForKey({
        allowedProviders: ['minimax'],
        allowedModels: null,
        groupAllowedModels: ['MiniMax-custom']
      })
    ).toEqual(['MiniMax-custom'])
    expect(
      listModelIdsForKey({
        allowedProviders: ['minimax'],
        allowedModels: ['MiniMax-M3'],
        groupAllowedModels: ['MiniMax-custom']
      })
    ).toEqual([])
    expect(
      listModelIdsForKey({
        allowedProviders: ['sub2api'],
        allowedModels: null
      })
    ).toContain('MiniMax-M3')
    expect(
      listModelIdsForKey({
        allowedProviders: ['sub2api'],
        allowedModels: null,
        groupAllowedModels: ['MiniMax-custom']
      })
    ).toEqual(['MiniMax-custom'])
    expect(
      listModelIdsForKey({
        allowedProviders: ['sub2api'],
        allowedModels: null,
        groupAllowedModels: ['alias'],
        modelMappings: { alias: 'MiniMax-custom' }
      })
    ).toEqual(['alias'])
  })
})

it('lists Gemini models through Sub2API while retaining group restrictions', () => {
  const key = {
    allowedProviders: ['sub2api'],
    allowedModels: null,
    groupAllowedModels: ['gemini-3.8-*']
  }
  const models = listGeminiModels(key, 'sub2api')
  expect(models.map((x) => x.name)).toEqual(['models/gemini-3.8-flash'])
  expect(listGeminiModels(key)).toEqual([])
})
