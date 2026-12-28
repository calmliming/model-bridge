import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
}))

vi.mock('../db/index', () => ({
  pool: { query: mocks.query },
}))

import { initPricing, loadPricing, resolvePrice } from './pricing'

describe('one-time seed corrections', () => {
  it('corrects only the old seeded gpt-6 Luna cache price under a new version flag', async () => {
    mocks.query.mockReset()
    mocks.query.mockResolvedValue({ rows: [] })
    await initPricing()
    const calls = mocks.query.mock.calls as Array<[string, unknown[]?]>
    const luna = calls.find(([sql, values]) => sql.startsWith('UPDATE model_pricing') && values?.[1] === 'gpt-6-luna')
    // to (input, output, cacheWrite, cacheRead) then the exact old tuple to match.
    expect(luna?.[1]).toEqual(['openai', 'gpt-6-luna', 0.1, 0.5, 0.125, 0.01, 0.1, 0.5, 0.125, 0.05])
    expect(calls.some(([sql]) => sql.includes("'pricing_seed_v9'"))).toBe(true)
    expect(calls.some(([sql, values]) => sql.includes('INSERT INTO model_pricing') && values?.[2] === 'gpt-6.1-sol' && values?.[6] === 0.1)).toBe(true)
    // New discoverable models get exact rows at their own list price.
    const seeded = (model: string) => calls.find(([sql, values]) => sql.includes('INSERT INTO model_pricing') && values?.[2] === model)?.[1]
    expect(seeded('claude-fable-5-2')?.slice(3, 7)).toEqual([8, 40, 10, 0.2])
    expect(seeded('claude-opus-5-6')?.slice(3, 7)).toEqual([4, 20, 5, 0.2])
    expect(seeded('claude-sonnet-5-6')?.slice(3, 7)).toEqual([2, 10, 2.5, 0.1])
    expect(seeded('glm-4.6v-flash')?.slice(3, 7)).toEqual([0, 0, 0, 0])
    expect(seeded('mimo-v2.5')).toBeUndefined()
    expect(seeded('mimo-v2.5-pro')).toBeUndefined()
    expect(seeded('mimo-v2.6-pro-ultraspeed')?.slice(3, 7)).toEqual([4.35, 8.7, 0, 0.036])
    expect(seeded('qwen3.8-flash')?.slice(3, 7)).toEqual([0.112, 0.378, 0, 0.014])
    expect(seeded('glm-5.3-flashx')?.slice(3, 7)).toEqual([0.28, 0.98, 0, 0.0798])
    expect(seeded('kimi-k2.7-code-highspeed')?.slice(3, 7)).toEqual([1.82, 7.56, 0, 0.364])
    expect(seeded('gpt-6.2-astra')?.slice(3, 7)).toEqual([8, 40, 10, 0.4])
    for (const provider of ['openai', 'sub2api']) {
      const [sql, row] = calls.find(([statement, values]) => statement.includes('INSERT INTO model_pricing') &&
        values?.[1] === provider && values?.[2] === 'gpt-6.3-astra') ?? []
      expect(sql).toContain('lower(model) = $3')
      expect(row?.slice(3, 8)).toEqual([8, 40, 10, 0.4, 8])
    }
    expect(seeded('gpt-6.2-sol')?.slice(3, 7)).toEqual([2, 10, 2.5, 0.1])
    expect(seeded('qwen4-max')?.slice(3, 7)).toEqual([1.4, 4.2, 1.75, 0.07])
    for (const provider of ['minimax', 'sub2api']) {
      const [sql, row] = calls.find(([statement, values]) => statement.includes('INSERT INTO model_pricing') &&
        values?.[1] === provider && values?.[2] === 'minimax-m4') ?? []
      expect(sql).toContain('lower(model) = $3')
      expect(row?.slice(3, 7)).toEqual([0.8, 3.1, 0, 0.05])
    }
    expect(seeded('MiniMax-H3-Image')?.slice(3, 7)).toEqual([2.3, 0, 0, 0])
    expect(seeded('MiniMax-H3-Image-Highspeed')?.slice(3, 7)).toEqual([2.3, 0, 0, 0])
  })
})

function priceRow(model: string, input: number, output: number, cacheRead: number, provider = 'deepseek') {
  return {
    provider,
    model,
    input_price: input,
    output_price: output,
    cache_write_price: 0,
    cache_read_price: cacheRead,
    image_input_price: 0,
    image_output_price: 0,
  }
}

describe('scheduled database price overrides', () => {
  it('inherits a Hydrogen max price from its base unless the exact card exists', async () => {
    const base = priceRow('gemini-4-hydrogen', 9, 19, 0.8, 'antigravity')
    mocks.query.mockResolvedValueOnce({ rows: [base] })
    await loadPricing()
    expect(resolvePrice('antigravity', 'gemini-4-hydrogen-max')).toMatchObject({ input: 9, output: 19 })
    mocks.query.mockResolvedValueOnce({ rows: [base, priceRow('gemini-4-hydrogen-max', 11, 23, 0.9, 'antigravity')] })
    await loadPricing()
    expect(resolvePrice('antigravity', 'gemini-4-hydrogen-max')).toMatchObject({ input: 11, output: 23 })
  })
  it('protects Flash-Lite and uses named route prices only when an exact card is missing', async () => {
    mocks.query.mockResolvedValue({ rows: [
      priceRow('gemini-3.5-flash', 1, 2, 0.2, 'gemini'),
      priceRow('gemini-helium', 4, 5, 0.2, 'antigravity'),
      priceRow('gemini-3.1-pro-preview', 6, 7, 0.3, 'antigravity'),
      priceRow('gemini-2.5-flash-thinking', 8, 9, 0.4, 'antigravity'),
      priceRow('gemini-2.5-flash', 10, 12, 0.6, 'antigravity'),
    ] })
    await loadPricing()
    expect(resolvePrice('gemini', 'gemini-3.5-flash-lite')).toMatchObject({ input: 0.3, output: 2.5 })
    expect(resolvePrice('antigravity', 'gemini-4-helium-eap')?.input).toBe(4)
    expect(resolvePrice('antigravity', 'gemini-pro-agent')?.input).toBe(6)
    expect(resolvePrice('antigravity', 'models/gemini-2.5-flash-thinking')?.input).toBe(8)
  })
  it('isolates new cards from stale family rows, preserves exact overrides and restores matching cache TTLs', async () => {
    mocks.query.mockResolvedValue({ rows: [
      priceRow('claude-opus-5', 9, 33, 1, 'claude'),
      priceRow('claude-sonnet-5-6', 7, 27, 2, 'claude'),
      priceRow('glm', 1, 2, 0.5, 'sub2api'),
      priceRow('glm-4.6v-flashx', 0.5, 1, 0, 'sub2api'),
      priceRow('kimi-k2.7-code', 1, 5, 0.1, 'sub2api'),
      { ...priceRow('kimi-k3', 3, 15, 0.3, 'sub2api'), cache_write_price: 3 },
      { ...priceRow('claude-opus-5-6', 4, 20, 0.2, 'antigravity'), cache_write_price: 5 },
    ] })
    await loadPricing()
    expect(resolvePrice('claude', 'claude-opus-5.6')).toMatchObject({ input: 4, cacheWrite1h: 8 })
    expect(resolvePrice('claude', 'claude-opus-5')).toMatchObject({ input: 9 })
    expect(resolvePrice('claude', 'claude-sonnet-5.6-low')).toMatchObject({ input: 7 })
    expect(resolvePrice('claude', 'claude-sonnet-5')).toMatchObject({ input: 2 })
    expect(resolvePrice('antigravity', 'claude-opus-5-6-high')).toMatchObject({ input: 4, cacheWrite1h: 8 })
    expect(resolvePrice('sub2api', 'glm-4.6v-flash')).toMatchObject({ input: 0, output: 0 })
    expect(resolvePrice('sub2api', 'glm-4.6v-flashx')).toMatchObject({ input: 0.5 })
    expect(resolvePrice('sub2api', 'kimi-k2.7-code')).toMatchObject({ input: 1 })
    expect(resolvePrice('sub2api', 'kimi-k2.7-code-highspeed')).toMatchObject({ input: 1.9 })
    expect(resolvePrice('sub2api', 'k3')).toMatchObject({ input: 3, cacheWrite1h: 6 })
  })
  it.each(['openai', 'sub2api'])('respects GPT-6.3 Astra snapshot and custom rates before broader rows on %s', async provider => {
    const broad = priceRow('gpt', 1.25, 10, 0.125, provider)
    const model = 'gpt-6.3-astra'
    mocks.query.mockResolvedValue({ rows: [broad, priceRow('gpt-6.2-astra', 7, 35, 0.2, provider)] })
    await loadPricing()
    expect(resolvePrice(provider, model)).toMatchObject({ input: 8, output: 40, cacheWrite12h: 20 })
    mocks.query.mockResolvedValue({ rows: [broad, priceRow('GPT-6.3-ASTRA', 6, 30, 0.3, provider),
      priceRow(model + '-2026-12-11', 5, 25, 0.25, provider)] })
    await loadPricing()
    expect(resolvePrice(provider, model + '-high')).toMatchObject({ input: 6, output: 30 })
    expect(resolvePrice(provider, model + '-2026-12-11-max')).toMatchObject({ input: 5, output: 25 })
    expect(resolvePrice(provider, model)).not.toHaveProperty('cacheWrite12h')
  })

  it.each(['minimax', 'sub2api'])('resolves the M4 price before a broad row and honors exact overrides on %s', async provider => {
    const broad = priceRow('minimax', 0.3, 1.2, 0.03, provider)
    mocks.query.mockResolvedValue({ rows: [broad] })
    await loadPricing()
    expect(resolvePrice(provider, 'MiniMax-M4')).toMatchObject({ input: 0.8, output: 3.1, cacheRead: 0.05 })
    expect(resolvePrice(provider, 'minimax/MiniMax-M4')).toMatchObject({ input: 0.8, output: 3.1, cacheRead: 0.05 })

    mocks.query.mockResolvedValue({ rows: [broad, priceRow('MiniMax-M4', 0.9, 3.2, 0.06, provider)] })
    await loadPricing()
    expect(resolvePrice(provider, 'minimax-m4')).toMatchObject({ input: 0.9, output: 3.2, cacheRead: 0.06 })
    expect(resolvePrice(provider, 'minimax/MiniMax-M4')).toMatchObject({ input: 0.9, output: 3.2, cacheRead: 0.06 })
    expect(resolvePrice(provider, 'MiniMax-M3')).toMatchObject({ input: 0.3, output: 1.2, cacheRead: 0.03 })
  })

  it('retains Fable and Mythos history when the 5.2 seed is loaded', async () => {
    mocks.query.mockResolvedValue({ rows: [{ ...priceRow('claude-fable-5-2', 8, 40, 0.2, 'claude'), cache_write_price: 10 }] })
    await loadPricing()
    expect(resolvePrice('claude', 'claude-fable-5-2')).toMatchObject({ input: 8, output: 40, cacheWrite1h: 16 })
    expect(resolvePrice('claude', 'claude-fable-5')).toMatchObject({ input: 10, cacheRead: 1 })
    expect(resolvePrice('claude', 'claude-fable-5-1')).toMatchObject({ input: 10, cacheRead: 0.25 })
    expect(resolvePrice('sub2api', 'claude-mythos-5-2')).toMatchObject({ input: 8, output: 40, cacheWrite1h: 16 })
  })
  it('seeds Haiku 5.5 without repricing older Haiku versions through substring matches', async () => {
    mocks.query.mockResolvedValue({ rows: [{ ...priceRow('haiku', 1, 5, 0.1, 'claude'), cache_write_price: 1.25 }] })
    await loadPricing()
    expect(resolvePrice('claude', 'claude-haiku-5-5')).toMatchObject({ input: 0.1, output: 0.5, cacheWrite: 0.125 })
    mocks.query.mockResolvedValue({ rows: [priceRow('claude-haiku-5-5', 0.1, 0.5, 0.01, 'claude')] })
    await loadPricing()
    expect(resolvePrice('claude', 'claude-haiku-4-5')).toMatchObject({ input: 1, output: 5 })
  })
  it('lets Argon and Carbon seed rows follow the schedule while retaining custom base and variant prices', async () => {
    const boundary = Date.parse('2026-12-01T00:00:00Z')
    mocks.query.mockResolvedValue({ rows: [
      priceRow('gemini-4-argon', 2, 10, 0.1, 'gemini'),
      priceRow('gemini-4-argon-cyber-permissive', 4, 20, 0.2, 'gemini'),
      priceRow('gemini-4-carbon', 2, 10, 0.1, 'gemini'),
      priceRow('gemini-4-carbon-cyber-permissive', 4, 20, 0.2, 'gemini'),
    ] })
    await loadPricing()
    expect(resolvePrice('gemini', 'gemini-4-argon', boundary)).toMatchObject({ input: 4, output: 20 })
    expect(resolvePrice('gemini', 'gemini-4-argon-high', boundary)).toMatchObject({ input: 4, output: 20 })
    expect(resolvePrice('gemini', 'gemini-4-carbon', boundary)).toMatchObject({ input: 4, output: 20 })
    expect(resolvePrice('gemini', 'gemini-4-carbon-high', boundary)).toMatchObject({ input: 4, output: 20 })
    mocks.query.mockResolvedValue({ rows: [
      priceRow('gemini-4-argon', 9, 19, 0.9, 'gemini'),
      priceRow('gemini-4-argon-high', 10, 20, 1, 'gemini'),
      priceRow('gemini-4-carbon', 9, 19, 0.9, 'gemini'),
      priceRow('gemini-4-carbon-high', 10, 20, 1, 'gemini'),
    ] })
    await loadPricing()
    expect(resolvePrice('gemini', 'gemini-4-argon-medium', boundary)).toMatchObject({ input: 9, output: 19 })
    expect(resolvePrice('gemini', 'gemini-4-argon-high', boundary)).toMatchObject({ input: 10, output: 20 })
    expect(resolvePrice('gemini', 'gemini-4-argon-cyber-permissive', boundary - 1)).toMatchObject({ input: 4, output: 20 })
    expect(resolvePrice('gemini', 'gemini-4-carbon-medium', boundary)).toMatchObject({ input: 9, output: 19 })
    expect(resolvePrice('gemini', 'gemini-4-carbon-high', boundary)).toMatchObject({ input: 10, output: 20 })
    expect(resolvePrice('gemini', 'gemini-4-carbon-cyber-permissive', boundary - 1)).toMatchObject({ input: 4, output: 20 })
  })
  it('keeps Hydrogen pricing independent from broad flash rows and honors custom base and xhigh overrides', async () => {
    mocks.query.mockResolvedValue({ rows: [priceRow('gemini-flash', 0.1, 0.2, 0.01, 'gemini')] })
    await loadPricing()
    expect(resolvePrice('gemini', 'gemini-4-hydrogen')).toMatchObject({ input: 1.5, output: 7.5, cacheRead: 0.075 })
    expect(resolvePrice('gemini', 'gemini-4-hydrogen-xhigh')).toMatchObject({ input: 1.5, output: 7.5, cacheRead: 0.075 })
    mocks.query.mockResolvedValue({ rows: [
      priceRow('gemini-4-hydrogen', 2.2, 11, 0.11, 'gemini'),
      priceRow('gemini-4-hydrogen-xhigh', 3.3, 15, 0.15, 'gemini'),
    ] })
    await loadPricing()
    expect(resolvePrice('gemini', 'gemini-4-hydrogen-high')).toMatchObject({ input: 2.2, output: 11, cacheRead: 0.11 })
    expect(resolvePrice('gemini', 'gemini-4-hydrogen-xhigh')).toMatchObject({ input: 3.3, output: 15, cacheRead: 0.15 })
  })
  it('keeps Image 2.5 pricing independent from old broad image rows', async () => {
    mocks.query.mockResolvedValue({ rows: [{ ...priceRow('gpt-image-2', 1, 2, 0.1, 'openai'), image_input_price: 1, image_output_price: 2 }] })
    await loadPricing()
    expect(resolvePrice('openai', 'gpt-image-2.5-flare')).toMatchObject({ input: 5, imageInput: 8, imageCacheRead: 2, imageOutput: 30 })
  })
  it('keeps Image 2.6 prices independent while honoring exact operator overrides', async () => {
    mocks.query.mockResolvedValue({ rows: [{ ...priceRow('gpt-image-2', 1, 2, 0.1, 'openai'), image_input_price: 1, image_output_price: 2 }] })
    await loadPricing()
    for (const model of ['gpt-image-2.6-flare', 'gpt-image-2.6-sunburst']) {
      expect(resolvePrice('openai', model)).toMatchObject({ input: 5, imageInput: 8, imageCacheRead: 2, imageOutput: 30 })
    }
    mocks.query.mockResolvedValue({ rows: [{ ...priceRow('gpt-image-2.6-flare', 9, 0, 1, 'openai'), image_input_price: 10, image_output_price: 40 }] })
    await loadPricing()
    expect(resolvePrice('openai', 'gpt-image-2.6-flare')).toMatchObject({ input: 9, imageInput: 10, imageOutput: 40, imageCacheRead: 2 })
  })
  it('bills gemini-3.7-flash at the promo rate and switches over in 2027', async () => {
    // The seeded row holds the promo tuple, which isManagedScheduledDefault
    // recognises, so resolvePrice discards it and falls through to the built-in
    // tier. The assertions in pricing.test.ts run without a database and so
    // cover only that built-in tier — this is the path that proves the row is
    // seeded and skipped rather than honoured.
    mocks.query.mockResolvedValue({ rows: [priceRow('gemini-3.7-flash', 0.75, 3.75, 0.075, 'gemini')] })
    await loadPricing()
    expect(resolvePrice('gemini', 'gemini-3.7-flash', Date.parse('2026-09-14T14:00:00+08:00')))
      .toMatchObject({ input: 0.75, output: 3.75, cacheRead: 0.075 })
    expect(resolvePrice('gemini', 'gemini-3.7-flash', Date.parse('2027-06-01T00:00:00+08:00')))
      .toMatchObject({ input: 1.5, output: 7.5, cacheRead: 0.15 })
  })

  it('updates seeded Flash and Pro prices without freezing new Flash at its seed rate', async () => {
    mocks.query.mockResolvedValue({ rows: [
      priceRow('deepseek-flash', 0.15, 0.6, 0.003),
      priceRow('deepseek-v4-flash', 0.14, 0.28, 0.0028),
      priceRow('deepseek-v4-pro', 0.435, 0.87, 0.003625),
    ] })
    await loadPricing()
    for (const model of ['deepseek-flash', 'deepseek-v4-flash']) {
      expect(resolvePrice('deepseek', model, Date.parse('2026-09-14T14:00:00+08:00')))
        .toMatchObject({ input: 0.3, output: 1.2, cacheRead: 0.006 })
    }
    expect(resolvePrice('deepseek', 'deepseek-v4-pro', Date.parse('2026-09-14T11:59:59+08:00')))
      .toMatchObject({ input: 1.32, output: 3.96 })
    expect(resolvePrice('deepseek', 'deepseek-v4-pro', Date.parse('2026-09-16T14:00:00+08:00')))
      .toMatchObject({ input: 1.32, output: 3.96, cacheRead: 0.044 })
    expect(resolvePrice('deepseek', 'deepseek-v4-pro', Date.parse('2026-09-16T12:30:00+08:00')))
      .toMatchObject({ input: 0.66, output: 1.98, cacheRead: 0.022 })
  })

  it('preserves custom prices through the Flash launch and canceled Pro retirement', async () => {
    mocks.query.mockResolvedValue({ rows: [
      priceRow('deepseek-flash', 0.5, 2, 0.05),
      priceRow('deepseek-v4-pro', 2, 4, 0.2),
    ] })
    await loadPricing()
    expect(resolvePrice('deepseek', 'deepseek-flash', Date.parse('2026-09-10T14:00:00+08:00')))
      .toMatchObject({ input: 0.5, output: 2, cacheRead: 0.05 })
    expect(resolvePrice('deepseek', 'deepseek-v4-pro', Date.parse('2026-09-14T14:00:00+08:00')))
      .toMatchObject({ input: 2, output: 4, cacheRead: 0.2 })
  })
  it('does not bill Astra at the generic GPT fallback on an existing database', async () => {
    mocks.query.mockResolvedValue({ rows: [priceRow('gpt', 1.25, 10, 0.125, 'openai')] })
    await loadPricing()
    expect(resolvePrice('openai', 'gpt-6-astra')).toMatchObject({ input: 10, output: 50, cacheWrite: 12.5 })
  })
  it('does not bill GPT-6.1 Sol at the generic GPT fallback before its seed row exists', async () => {
    mocks.query.mockResolvedValue({ rows: [priceRow('gpt', 1.25, 10, 0.125, 'openai'), priceRow('gpt-6-sol', 2, 10, 0.2, 'openai')] })
    await loadPricing()
    for (const model of ['gpt-6.1-sol', 'gpt-6-1-sol', 'gpt-6.1-sol-high']) {
      expect(resolvePrice('openai', model)).toMatchObject({ input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.1 })
    }
    expect(resolvePrice('openai', 'gpt-6-sol')).toMatchObject({ cacheRead: 0.2 })
  })
  it('keeps an administrator-edited GPT-6.1 Sol row', async () => {
    mocks.query.mockResolvedValue({ rows: [priceRow('gpt-6.1-sol', 3, 12, 0.3, 'openai')] })
    await loadPricing()
    expect(resolvePrice('openai', 'gpt-6.1-sol')).toMatchObject({ input: 3, output: 12, cacheRead: 0.3 })
    expect(resolvePrice('openai', 'gpt-6.1-sol')).not.toHaveProperty('cacheWrite12h')
  })

  it('keeps GPT-6.2, Qwen4-Max, and MiniMax H3-Image overrides isolated from sibling models', async () => {
    mocks.query.mockResolvedValue({
      rows: [
        priceRow('gpt-6.2-sol', 2.5, 11, 0.25, 'openai'),
        priceRow('qwen3.8-max', 0.5, 2, 0.05, 'qwen'),
        priceRow('MiniMax-H3-Image', 4, 0, 0, 'minimax'),
      ],
    })
    await loadPricing()

    expect(resolvePrice('openai', 'gpt-6.2-sol')).toMatchObject({ input: 2.5, output: 11, cacheRead: 0.25 })
    expect(resolvePrice('openai', 'gpt-6.2-astra')).toMatchObject({ input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10, cacheWrite12h: 20 })
    expect(resolvePrice('openai', 'gpt-6.1-sol')).toMatchObject({ input: 2, output: 10, cacheRead: 0.1 })

    expect(resolvePrice('qwen', 'qwen3.8-max')).toMatchObject({ input: 0.5, output: 2, cacheRead: 0.05 })
    expect(resolvePrice('qwen', 'qwen4-max')).toMatchObject({
      input: 1.4,
      output: 4.2,
      cacheRead: 0.07,
      cacheWrite: 1.75,
      cacheWrite1h: 2.8,
    })

    expect(resolvePrice('minimax', 'MiniMax-H3-Image')).toMatchObject({ input: 4, output: 0 })
    expect(resolvePrice('minimax', 'MiniMax-H3-Image-Highspeed')).toMatchObject({
      input: 2.3,
      output: 0,
      imageInput: 3,
      imageOutput: 7.6,
    })

    mocks.query.mockResolvedValue({
      rows: [priceRow('qwen4-max', 1.8, 5.4, 0.09, 'qwen')],
    })
    await loadPricing()
    expect(resolvePrice('qwen', 'qwen4-max')).toMatchObject({ input: 1.8, output: 5.4, cacheRead: 0.09 })
    expect(resolvePrice('qwen', 'qwen3.8-max')).toMatchObject({ input: 1.68, output: 5.04, cacheRead: 0.21 })
  })
  const peakTime = Date.parse('2026-08-24T01:00:00Z')

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('does not let official seed rows mask the dynamic schedule', async () => {
    mocks.query.mockResolvedValue({
      rows: [
        priceRow('deepseek-v4-flash', 0.14, 0.28, 0.0028),
        priceRow('deepseek-v4-pro', 0.435, 0.87, 0.003625),
        priceRow('deepseek-reasoner', 0.42, 0.84, 0.0035),
      ],
    })
    await loadPricing()

    expect(resolvePrice('deepseek', 'deepseek-v4-flash', peakTime)).toMatchObject({
      input: 0.44,
      output: 1.32,
    })
    expect(resolvePrice('deepseek', 'deepseek-v4-pro', peakTime)).toMatchObject({
      input: 1.32,
      output: 3.96,
    })
    expect(resolvePrice('deepseek', 'deepseek-reasoner', peakTime)).toMatchObject({
      input: 0.44,
      output: 1.32,
    })
  })

  it('keeps administrator-edited rows as fixed overrides', async () => {
    mocks.query.mockResolvedValue({
      rows: [priceRow('deepseek-v4-pro', 2, 4, 0.2)],
    })
    await loadPricing()

    expect(resolvePrice('deepseek', 'deepseek-v4-pro', peakTime)).toMatchObject({
      input: 2,
      output: 4,
      cacheRead: 0.2,
    })
  })

  it('does not let a broad Codex row mask the dedicated Spark price', async () => {
    mocks.query.mockResolvedValue({
      rows: [priceRow('gpt-5.3-codex', 1.5, 12, 0.15, 'openai')],
    })
    await loadPricing()

    expect(resolvePrice('openai', 'gpt-5.3-codex-spark')).toMatchObject({
      input: 1.75,
      output: 14,
      cacheRead: 0.175,
    })
  })

  it('does not bill paid faster lanes at their cheaper sibling rows', async () => {
    mocks.query.mockResolvedValue({
      rows: [
        priceRow('mimo-v2.6-pro', 0.435, 0.87, 0.0036, 'xiaomi'),
        priceRow('glm-5.3-flash', 0.112, 0.392, 0.0322, 'zhipu'),
        priceRow('kimi-k2.7-code', 0.91, 3.78, 0.182, 'kimi'),
      ],
    })
    await loadPricing()

    expect(resolvePrice('xiaomi', 'mimo-v2.6-pro-ultraspeed')).toMatchObject({ input: 4.35, output: 8.7, cacheRead: 0.036 })
    expect(resolvePrice('zhipu', 'glm-5.3-flashx')).toMatchObject({ input: 0.28, output: 0.98, cacheRead: 0.0798 })
    expect(resolvePrice('kimi', 'kimi-k2.7-code-highspeed')).toMatchObject({ input: 1.82, output: 7.56, cacheRead: 0.364 })
    // The sibling rows themselves still apply.
    expect(resolvePrice('xiaomi', 'mimo-v2.6-pro')).toMatchObject({ input: 0.435 })
  })

  it('prices K3.1 independently of K3 and reads cache-write rates for existing default K3 rows', async () => {
    mocks.query.mockResolvedValue({ rows: [
      priceRow('kimi-k3', 2.8, 14, 0.28, 'kimi'),
      { ...priceRow('kimi-k3.1-pro', 1.82, 9.52, 0.182, 'kimi'), cache_write_price: 1.82 },
    ] })
    await loadPricing()
    expect(resolvePrice('kimi', 'kimi-k3')).toMatchObject({ cacheWrite: 2.8, cacheWrite1h: 5.6 })
    expect(resolvePrice('kimi', 'kimi-k3.1-pro')).toMatchObject({ input: 1.82, output: 9.52, cacheWrite1h: 3.64 })
    expect(resolvePrice('kimi', 'kimi-k3.1-pro-highspeed')).toMatchObject({ input: 3.64, output: 19.04 })
  })

  it('keeps an administrator-edited faster-lane row', async () => {
    mocks.query.mockResolvedValue({ rows: [priceRow('glm-5.3-flashx', 0.5, 1.5, 0.1, 'zhipu')] })
    await loadPricing()
    expect(resolvePrice('zhipu', 'glm-5.3-flashx')).toMatchObject({ input: 0.5, output: 1.5, cacheRead: 0.1 })
  })

  it('does not let seeded Gemini rows freeze the promotional price', async () => {
    mocks.query.mockResolvedValue({
      rows: [
        priceRow('gemini-3.8-flash', 0.75, 3.75, 0.075, 'gemini'),
        priceRow('flash', 1.5, 7.5, 0.15, 'gemini'),
      ],
    })
    await loadPricing()

    expect(resolvePrice('gemini', 'gemini-3.8-flash', Date.parse('2026-12-31T23:59:59.999Z')))
      .toMatchObject({ input: 0.75, output: 3.75, cacheRead: 0.075 })
    expect(resolvePrice('gemini', 'gemini-3.8-flash', Date.parse('2027-01-01T00:00:00Z')))
      .toMatchObject({ input: 1.5, output: 7.5, cacheRead: 0.15 })
  })

  it('keeps administrator-edited Gemini prices as fixed overrides', async () => {
    mocks.query.mockResolvedValue({
      rows: [priceRow('gemini-3.8-flash', 2, 8, 0.2, 'gemini')],
    })
    await loadPricing()

    expect(resolvePrice('gemini', 'gemini-3.8-flash', Date.parse('2026-09-03T00:00:00Z')))
      .toMatchObject({ input: 2, output: 8, cacheRead: 0.2 })
  })

  it('does not let the Opus 5.5 row capture the shorter Opus 5 name', async () => {
    // Regression: resolvePrice's substring pass matches bidirectionally
    // (dbModel.includes(model)) and prefers the longest key, so a seeded
    // "claude-opus-5-5" row also matches a plain "claude-opus-5" request and
    // silently under-bills it 5 → 4. The fix is an exact `claude-opus-5` seed
    // row, which wins in the exact-match pass before the substring pass runs.
    // This row set is what a freshly seeded database actually contains.
    mocks.query.mockResolvedValue({
      rows: [
        priceRow('opus', 5, 25, 0.5, 'claude'),
        priceRow('claude-opus-5', 5, 25, 0.5, 'claude'),
        priceRow('claude-opus-5-5', 4, 20, 0.2, 'claude'),
      ],
    })
    await loadPricing()

    expect(resolvePrice('claude', 'claude-opus-5')).toMatchObject({
      input: 5,
      output: 25,
      cacheRead: 0.5,
    })
    expect(resolvePrice('claude', 'claude-opus-5-5')).toMatchObject({
      input: 4,
      output: 20,
      cacheRead: 0.2,
    })
    // A sibling we did not seed keeps resolving through the generic "opus" row.
    expect(resolvePrice('claude', 'claude-opus-4-8')).toMatchObject({ input: 5, output: 25 })
  })

  it('prevents generic glm and gemini rows from masking glm-5.4 and gemini-nano-banana-3 while honoring exact overrides', async () => {
    mocks.query.mockResolvedValue({
      rows: [
        priceRow('glm', 0.84, 3.36, 0.21, 'zhipu'),
        priceRow('gemini', 2, 10, 0.2, 'gemini'),
      ],
    })
    await loadPricing()
    expect(resolvePrice('zhipu', 'glm-5.4')).toMatchObject({ input: 1.12, output: 3.92, cacheRead: 0.28 })
    expect(resolvePrice('gemini', 'gemini-nano-banana-3')).toMatchObject({
      input: 1.5,
      output: 7.5,
      imageInput: 1.5,
      imageOutput: 30,
    })

    mocks.query.mockResolvedValue({
      rows: [
        priceRow('glm', 0.84, 3.36, 0.21, 'zhipu'),
        priceRow('glm-5.4', 2.0, 6.0, 0.5, 'zhipu'),
        priceRow('gemini-nano-banana-3', 3.0, 9.0, 0, 'gemini'),
      ],
    })
    await loadPricing()
    expect(resolvePrice('zhipu', 'glm-5.4')).toMatchObject({ input: 2.0, output: 6.0, cacheRead: 0.5 })
    expect(resolvePrice('gemini', 'gemini-nano-banana-3')).toMatchObject({ input: 3.0, output: 9.0 })
  })

  it('isolates Gemini 4 Neon, Gemini Helium, MiniMax-M4-Highspeed, and MiniMax-M3.1-Flash from generic rows while honoring overrides', async () => {
    mocks.query.mockResolvedValue({
      rows: [
        priceRow('gemini', 2, 10, 0.2, 'gemini'),
        priceRow('pro', 2, 12, 0.2, 'gemini'),
        priceRow('MiniMax-M3', 0.3, 1.2, 0.06, 'minimax'),
        priceRow('minimax-m4', 0.8, 3.1, 0.05, 'minimax'),
      ],
    })
    await loadPricing()
    expect(resolvePrice('gemini', 'gemini-4-neon-xhigh')).toMatchObject({ input: 3, output: 15, cacheRead: 0.15 })
    expect(resolvePrice('gemini', 'gemini-helium-minimal')).toMatchObject({ input: 1.5, output: 7.5, cacheRead: 0.075 })
    expect(resolvePrice('minimax', 'MiniMax-M4-Highspeed')).toMatchObject({ input: 1.6, output: 6.2, cacheRead: 0.1 })
    expect(resolvePrice('minimax', 'MiniMax-M3.1-Flash')).toMatchObject({ input: 0.15, output: 0.6, cacheRead: 0.015 })

    mocks.query.mockResolvedValue({
      rows: [
        priceRow('gemini-4-neon', 3.5, 16, 0.2, 'gemini'),
        priceRow('gemini-helium', 1.8, 8, 0.1, 'gemini'),
        priceRow('minimax-m4-highspeed', 2.0, 7.0, 0.12, 'minimax'),
        priceRow('minimax-m3.1-flash', 0.2, 0.8, 0.02, 'minimax'),
      ],
    })
    await loadPricing()
    expect(resolvePrice('gemini', 'gemini-4-neon-xhigh')).toMatchObject({ input: 3.5, output: 16, cacheRead: 0.2 })
    expect(resolvePrice('gemini', 'gemini-helium-minimal')).toMatchObject({ input: 1.8, output: 8, cacheRead: 0.1 })
    expect(resolvePrice('minimax', 'MiniMax-M4-Highspeed')).toMatchObject({ input: 2.0, output: 7.0, cacheRead: 0.12 })
    expect(resolvePrice('minimax', 'MiniMax-M3.1-Flash')).toMatchObject({ input: 0.2, output: 0.8, cacheRead: 0.02 })
  })
})
