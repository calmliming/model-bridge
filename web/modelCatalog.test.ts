import { describe, expect, it } from 'vitest'
import { MODEL_CATALOG, PROVIDERS, resolveModelPrice, withAutoSurfacedModels } from './src/catalog/modelCatalog'

function model(id: string) {
  const found = MODEL_CATALOG.find((item) => item.id === id)
  if (!found) throw new Error(`missing model fixture: ${id}`)
  return found
}

describe('DeepSeek catalog pricing schedule', () => {
  it('exposes V4.1 Flash as multimodal and retires the old Flash cards', () => {
    expect(model('deepseek-flash')).toMatchObject({
      name: 'DeepSeek V4.1 Flash',
      provider: 'deepseek',
      context: '1M',
      categories: expect.arrayContaining(['multimodal'])
    })
    expect(MODEL_CATALOG.some((item) => ['deepseek-v4-flash', 'deepseek-v4-flash-vision-exp'].includes(item.id))).toBe(false)
  })

  it('shows the previous price before the schedule takes effect', () => {
    expect(resolveModelPrice(model('deepseek-v4-pro'), Date.parse('2026-08-22T15:59:59.999Z'))).toMatchObject({
      inputPrice: 0.435,
      outputPrice: 0.87,
      cacheReadPrice: 0.003625,
      period: null
    })
  })

  it('shows current off-peak and peak prices using UTC windows', () => {
    expect(resolveModelPrice(model('deepseek-v4-pro'), Date.parse('2026-08-22T16:00:00Z'))).toMatchObject({
      inputPrice: 0.66,
      outputPrice: 1.98,
      cacheReadPrice: 0.022,
      period: 'off-peak'
    })
    expect(resolveModelPrice(model('deepseek-v4-pro'), Date.parse('2026-08-24T06:00:00Z'))).toMatchObject({
      inputPrice: 1.32,
      outputPrice: 3.96,
      cacheReadPrice: 0.044,
      period: 'peak'
    })
  })

  it('shows Beijing weekends as off-peak even during UTC peak hours', () => {
    expect(resolveModelPrice(model('deepseek-flash'), Date.parse('2026-09-12T02:00:00Z'))).toMatchObject({
      inputPrice: 0.15,
      outputPrice: 0.6,
      cacheReadPrice: 0.003,
      period: 'off-peak'
    })
  })

  it('shows Flash prices while keeping Pro prices after the canceled retirement', () => {
    expect(resolveModelPrice(model('deepseek-flash'), Date.parse('2026-09-10T14:00:00+08:00'))).toMatchObject({
      inputPrice: 0.3,
      outputPrice: 1.2,
      cacheReadPrice: 0.006,
      period: 'peak'
    })
    const canceledRetirement = Date.parse('2026-09-14T12:00:00+08:00')
    expect(resolveModelPrice(model('deepseek-v4-pro'), canceledRetirement - 1)).toMatchObject({ inputPrice: 1.32, outputPrice: 3.96, period: 'peak' })
    expect(resolveModelPrice(model('deepseek-v4-pro'), canceledRetirement)).toMatchObject({
      inputPrice: 0.66,
      outputPrice: 1.98,
      cacheReadPrice: 0.022,
      period: 'off-peak'
    })
    expect(resolveModelPrice(model('deepseek-v4-pro'), canceledRetirement + 2 * 60 * 60_000)).toMatchObject({
      inputPrice: 1.32,
      outputPrice: 3.96,
      cacheReadPrice: 0.044,
      period: 'peak'
    })
  })
})

describe('current provider model catalog', () => {
  it('lists Claude 5.6 and separates free GLM vision from FlashX', () => {
    expect(model('claude-opus-5-6')).toMatchObject({ context: '1M', inputPrice: 4, outputPrice: 20, cacheReadPrice: 0.2 })
    expect(model('claude-sonnet-5-6')).toMatchObject({ context: '1M', inputPrice: 2, outputPrice: 10, cacheReadPrice: 0.1 })
    expect(model('glm-4.6v-flash')).toMatchObject({ inputPrice: 0, outputPrice: 0, cacheReadPrice: 0 })
    expect(model('glm-4.6v-flashx')).toMatchObject({ inputPrice: 0.04, outputPrice: 0.4, cacheReadPrice: 0.004 })
  })
  it('shows Haiku 5.5, Hydrogen, and scheduled Argon/Carbon pricing consistently with the backend', () => {
    expect(model('claude-haiku-5-5')).toMatchObject({ context: '1M', inputPrice: 0.1, outputPrice: 0.5, cacheReadPrice: 0.01 })
    expect(model('gemini-4-hydrogen')).toMatchObject({ context: '1M', inputPrice: 1.5, outputPrice: 7.5, cacheReadPrice: 0.075 })
    const cutoff = Date.parse('2026-12-01T00:00:00Z')
    for (const id of ['gemini-4-argon', 'gemini-4-carbon']) {
      expect(resolveModelPrice(model(id), cutoff - 1)).toMatchObject({ inputPrice: 2, outputPrice: 10, cacheReadPrice: 0.1 })
      expect(resolveModelPrice(model(id), cutoff)).toMatchObject({ inputPrice: 4, outputPrice: 20, cacheReadPrice: 0.2 })
    }
  })
  it('lists media models once by manufacturer while keeping the public supply channel', () => {
    const media = MODEL_CATALOG.filter(model => model.channel === 'modelbridge')
    expect(media.map(model => model.id)).toEqual(['gpt-image-2', 'gpt-image-2-vip', 'gpt-image-2.5', 'gpt-image-2.6', 'gpt-image-2.5-flare', 'gpt-image-2.5-sunburst', 'minimax-h3'])
    expect(media.filter(model => model.image).every(model => model.provider === 'openai')).toBe(true)
    expect(model('gpt-image-2.6')).toMatchObject({ channel: 'modelbridge', context: '1K', imageRequestPrice: 0.0042, tags: expect.arrayContaining(['GIF']) })
    expect(model('minimax-h3').provider).toBe('minimax')
    expect(MODEL_CATALOG.filter(model => model.provider === 'openai')).toHaveLength(20)
    expect(MODEL_CATALOG.filter(model => model.provider === 'minimax')).toHaveLength(10)
    expect(MODEL_CATALOG).toHaveLength(95)
    const nativeImages = MODEL_CATALOG.filter(model => model.image && model.provider === 'openai' && !model.channel)
    expect(nativeImages.map(model => model.id)).toEqual(['gpt-image-2.6-flare', 'gpt-image-2.6-sunburst'])
    expect(nativeImages.every(model => model.imageRequestPrice == null && model.imageOutputPrice === 30 && model.imageCacheReadPrice === 2)).toBe(true)
    expect(model('MiniMax-H3-Image')).toMatchObject({
      provider: 'minimax',
      image: true,
      context: '1K–4K',
      inputPrice: 2.3,
      imageInputPrice: 1.5,
      imageOutputPrice: 3.8,
      badge: 'new',
    })
    expect(model('MiniMax-H3-Image-Highspeed')).toMatchObject({
      provider: 'minimax',
      image: true,
      context: '1K–4K',
      inputPrice: 2.3,
      imageInputPrice: 3,
      imageOutputPrice: 7.6,
      badge: 'new',
    })
    expect(MODEL_CATALOG.filter(model => model.image && model.provider === 'gemini')).toHaveLength(4)
    expect(model('gemini-nano-banana-3')).toMatchObject({
      provider: 'gemini',
      image: true,
      context: '1K/2K/4K/8K',
      inputPrice: 1.5,
      outputPrice: 7.5,
      imageInputPrice: 1.5,
      imageOutputPrice: 30,
    })
    expect(model('glm-5.4')).toMatchObject({
      provider: 'zhipu',
      context: '1M',
      inputPrice: 1.12,
      outputPrice: 3.92,
      cacheReadPrice: 0.28,
      categories: expect.arrayContaining(['multimodal']),
    })
    expect(model('gemini-4-neon')).toMatchObject({
      provider: 'gemini',
      context: '1M',
      inputPrice: 3,
      outputPrice: 15,
      cacheReadPrice: 0.15,
      badge: 'new',
    })
    expect(model('gemini-helium')).toMatchObject({
      provider: 'gemini',
      context: '1M',
      inputPrice: 1.5,
      outputPrice: 7.5,
      cacheReadPrice: 0.075,
      badge: 'new',
    })
    expect(model('MiniMax-M4')).toMatchObject({
      provider: 'minimax',
      context: '1M',
      inputPrice: 0.8,
      outputPrice: 3.1,
      cacheReadPrice: 0.05,
      badge: 'new',
    })
    expect(model('MiniMax-M4-Highspeed')).toMatchObject({
      provider: 'minimax',
      context: '1M',
      inputPrice: 1.6,
      outputPrice: 6.2,
      cacheReadPrice: 0.1,
      badge: 'new',
    })
    expect(model('MiniMax-M3.1-Flash')).toMatchObject({
      provider: 'minimax',
      context: '1M',
      inputPrice: 0.15,
      outputPrice: 0.6,
      cacheReadPrice: 0.015,
      badge: 'new',
    })
    // Price refreshes must not restore native snapshots or image aliases, but
    // discovering new text models should continue to work.
    const refreshed = withAutoSurfacedModels(Object.fromEntries([
      'gpt-image-2.5-flare-2026-09-08', 'gpt-image-2.5-sunburst-2026-09-08', 'gpt-image-3', 'gpt-new-text-model',
    ].map(id => [id, { inputPrice: 5, outputPrice: 30 }])))
    expect(refreshed.catalog.filter(model => model.id.startsWith('gpt-image-'))).toEqual([...nativeImages, ...media.filter(model => model.image)])
    expect(refreshed.autoSurfacedIds).toEqual(['gpt-new-text-model'])
    expect(Object.values(PROVIDERS).some(provider => provider.label === 'Model Bridge')).toBe(false)
    expect(JSON.stringify({ models: MODEL_CATALOG, providers: PROVIDERS })).not.toMatch(/grsai|第三方供应商/i)
    expect(new Set(MODEL_CATALOG.map(model => model.id)).size).toBe(MODEL_CATALOG.length)
  })
  it('shows audio input for GPT-6.3 Astra and keeps earlier Astra and Sol prices', () => {
    expect(model('gpt-6.3-astra')).toMatchObject({
      audioInput: true,
      context: '1.05M',
      inputPrice: 8,
      outputPrice: 40,
      cacheReadPrice: 0.4,
      categories: expect.arrayContaining(['multimodal']),
      badge: 'new',
    })
    expect(model('gpt-6.2-astra')).toMatchObject({
      context: '1.05M', inputPrice: 8, outputPrice: 40, cacheReadPrice: 0.4,
      categories: expect.arrayContaining(['multimodal']),
    })
    expect(model('gpt-6.2-astra').audioInput).toBeUndefined()
    expect(model('gpt-6.2-sol')).toMatchObject({
      context: '1.05M',
      inputPrice: 2,
      outputPrice: 10,
      cacheReadPrice: 0.1,
      categories: expect.arrayContaining(['multimodal']),
      badge: 'recommended',
    })
    expect(model('gpt-6-astra')).toMatchObject({
      context: '1.05M',
      inputPrice: 10,
      outputPrice: 50,
      cacheReadPrice: 1,
      categories: expect.arrayContaining(['multimodal'])
    })
  })
  it('shows the current Google and Qwen model families', () => {
    expect(model('gemini-3.8-flash')).toMatchObject({
      context: '1M',
      inputPrice: 0.75,
      outputPrice: 3.75,
      cacheReadPrice: 0.075,
      badge: 'recommended'
    })
    expect(model('gemini-3.7-flash')).toMatchObject({
      context: '1M',
      inputPrice: 0.75
    })
    expect(model('gemini-3.6-flash')).toMatchObject({ context: '1M' })
    expect(model('gemini-3.1-pro-preview')).toMatchObject({ context: '1M' })
    expect(model('qwen4-max')).toMatchObject({
      context: '1M',
      inputPrice: 1.4,
      outputPrice: 4.2,
      cacheReadPrice: 0.07,
      badge: 'recommended'
    })
    expect(model('qwen3.8-max')).toMatchObject({
      context: '1M',
      inputPrice: 1.68,
      outputPrice: 5.04,
      cacheReadPrice: 0.21
    })
    expect(model('qwen3.7-flash')).toMatchObject({ context: '1M' })
  })

  it('shows Claude Fable 5.2 and 5.1 with their reduced cache-read prices', () => {
    expect(model('claude-fable-5-2')).toMatchObject({
      context: '1M',
      inputPrice: 8,
      outputPrice: 40,
      cacheReadPrice: 0.2,
      badge: 'new'
    })
    expect(model('claude-fable-5-1')).toMatchObject({
      context: '1M',
      inputPrice: 10,
      outputPrice: 50,
      cacheReadPrice: 0.25
    })
    expect(model('claude-sonnet-5')).toMatchObject({
      inputPrice: 2,
      outputPrice: 10
    })
  })

  it('switches Gemini frontier Flash cards to standard pricing in 2027', () => {
    expect(resolveModelPrice(model('gemini-3.8-flash'), Date.parse('2027-01-01T00:00:00Z'))).toMatchObject({
      inputPrice: 1.5,
      outputPrice: 7.5,
      cacheReadPrice: 0.15
    })
    expect(resolveModelPrice(model('gemini-3.6-flash'), Date.parse('2026-12-31T23:59:59.999Z'))).toMatchObject({
      inputPrice: 0.75,
      outputPrice: 3.75,
      cacheReadPrice: 0.075
    })
  })

  it('shows current Xiaomi and GLM capabilities and context lengths', () => {
    expect(model('mimo-v2.6-pro')).toMatchObject({
      context: '1M',
      inputPrice: 0.435,
      outputPrice: 0.87,
      badge: 'recommended'
    })
    expect(model('mimo-v2.6-flash')).toMatchObject({
      context: '1M',
      inputPrice: 0.14,
      outputPrice: 0.28,
      categories: expect.arrayContaining(['multimodal'])
    })
    expect(model('mimo-v2.6-pro-ultraspeed')).toMatchObject({
      inputPrice: 4.35,
      outputPrice: 8.7,
      cacheReadPrice: 0.036
    })
    expect(model('glm-5.3')).toMatchObject({
      context: '1M',
      badge: 'recommended'
    })
    expect(model('glm-5.3-flash')).toMatchObject({
      context: '1M',
      categories: expect.arrayContaining(['multimodal'])
    })
    expect(model('glm-5.3-flashx')).toMatchObject({
      context: '1M',
      inputPrice: 0.28,
      outputPrice: 0.98,
      cacheReadPrice: 0.0798
    })
  })

  it('shows the faster or newer lanes at their own list prices', () => {
    expect(model('qwen3.8-flash')).toMatchObject({
      context: '1M',
      inputPrice: 0.112,
      outputPrice: 0.378,
      cacheReadPrice: 0.014,
      categories: expect.arrayContaining(['multimodal'])
    })
    expect(model('kimi-k2.7-code-highspeed')).toMatchObject({
      inputPrice: 1.82,
      outputPrice: 7.56,
      cacheReadPrice: 0.364
    })
    expect(model('grok-4.7')).toMatchObject({
      context: '500K',
      inputPrice: 2,
      outputPrice: 6,
      cacheReadPrice: 0.5
    })
  })

  it('does not advertise retired aliases, restricted models, or shut-down previews', () => {
    expect(MODEL_CATALOG.some((item) => item.id === 'deepseek-reasoner')).toBe(false)
    expect(MODEL_CATALOG.some((item) => item.id === 'claude-mythos-5-1')).toBe(false)
    expect(MODEL_CATALOG.some((item) => item.id === 'gemini-3-pro-preview')).toBe(false)
    // Gone from ChatGPT-signed-in Codex, or (MiMo V2.5) offline on 2026-10-21.
    for (const retired of ['gpt-5.4', 'gpt-5.4-mini', 'gpt-5.3-codex', 'gpt-5.3-codex-spark', 'mimo-v2.5-pro', 'mimo-v2.5']) {
      expect(MODEL_CATALOG.some((item) => item.id === retired)).toBe(false)
    }
  })
})
