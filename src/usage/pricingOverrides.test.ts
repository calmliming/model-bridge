import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parsePricingOverrides, reloadPricingOverrides, startPricingOverrideReload } from './pricingOverrides'
import { resolvePrice, resolveUsagePrice, estimateCost } from './pricing'
import { emptyUsage } from '../providers/types'

let directory: string
let file: string
const base = { input: 2, output: 4, cacheRead: 0.2, cacheWrite: 2.5 }

async function writeRules(rules: unknown[]) {
  await writeFile(file, JSON.stringify({ version: 1, rules }))
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'model-bridge-pricing-'))
  file = join(directory, 'prices.json')
  await writeRules([])
  await reloadPricingOverrides(file)
})
afterEach(async () => {
  vi.useRealTimers()
  await writeRules([])
  await reloadPricingOverrides(file)
  await rm(directory, { recursive: true, force: true })
})

describe('pricing override file', () => {
  it('inherits target prices and policies through aliases without losing named overrides', async () => {
    await writeRules([
      { provider: 'gemini', model: 'public', alias_of: 'alias', serviceTierMultipliers: { flex: 0.75 } },
      { provider: 'gemini', model: 'alias', alias_of: 'gemini-3.5-flash-lite' },
      { provider: 'gemini', model: 'gemini-3.5-flash-lite', serviceTierMultipliers: { priority: 2.5 } },
      { provider: 'openai', model: 'coding', alias_of: 'gpt-6-astra' },
    ])
    await reloadPricingOverrides(file)
    const usage = { ...emptyUsage(), serviceTier: 'priority', inputTokens: 1_000_000 }
    expect(estimateCost('gemini', 'public', usage)).toBe(0.75)
    expect(estimateCost('gemini', 'public', { ...usage, serviceTier: 'flex' })).toBe(0.225)
    expect(estimateCost('openai', 'coding', usage)).toBe(estimateCost('openai', 'gpt-6-astra', usage))
    await writeRules([{ provider: 'gemini', model: 'a', alias_of: 'b' }, { provider: 'gemini', model: 'b', alias_of: 'a' }])
    await expect(reloadPricingOverrides(file)).rejects.toThrow('cyclic')
    expect(estimateCost('gemini', 'public', usage)).toBe(0.75)
  })
  it('inherits Gemini max billing rules while keeping a more specific tier price', async () => {
    const provider = 'antigravity'
    const model = 'gemini-4-hydrogen'
    await writeRules([{ provider, model, price: base, serviceTierMultipliers: { priority: 2 } },
      { provider, model: model + '-high', price: { ...base, input: 11 } }])
    await reloadPricingOverrides(file)
    expect(resolvePrice(provider, model + '-max')).toMatchObject(base)
    expect(resolveUsagePrice(provider, model + '-max', { ...emptyUsage(), serviceTier: 'priority' })?.input).toBe(4)
    expect(resolvePrice(provider, model + '-high')?.input).toBe(11)
  })
  it('uses the operator priority multiplier before the Gemini default', async () => {
    await writeRules([{ provider: 'gemini', model: 'gemini-4-carbon', serviceTierMultipliers: { priority: 2.5 } }])
    await reloadPricingOverrides(file)
    const usage = { ...emptyUsage(), inputTokens: 1_000_000, serviceTier: 'priority' }
    expect(estimateCost('gemini', 'gemini-4-carbon', usage, Date.UTC(2026, 11, 2))).toBe(10)
  })
  it('retains explicit long-context rules for native GPT-6.1 and Haiku 5.5', async () => {
    await writeRules([
      { provider: 'openai', model: 'gpt-6.1-*', longContext: { threshold: 10, inputMultiplier: 3, outputMultiplier: 4 } },
      { provider: 'claude', model: 'claude-haiku-5-5', longContext: null },
    ])
    await reloadPricingOverrides(file)
    expect(resolveUsagePrice('openai', 'gpt-6.1-sol', { ...emptyUsage(), inputTokens: 400_000 })).toMatchObject({ input: 6, output: 40 })
    expect(resolveUsagePrice('openai', 'gpt-6.1-terra', { ...emptyUsage(), inputTokens: 400_000 })).toMatchObject({ input: 3, output: 20 })
    expect(resolveUsagePrice('claude', 'claude-haiku-5-5', { ...emptyUsage(), inputTokens: 400_000 })).toMatchObject({ input: 0.1, output: 0.5 })
  })
  it('applies service tier and context factors to an explicit 12h rate with free 30m writes', async () => {
    const rule = { provider: 'sub2api', model: 'gpt-6.1-terra' }
    const usage = { ...emptyUsage(), cacheCreateTokens: 1_000_000, cacheCreate12hTokens: 250_000, serviceTier: 'fast' }
    await writeRules([{ ...rule, price: { ...base, input: 0, cacheWrite: 0, cacheWrite12h: 3 } }])
    await reloadPricingOverrides(file)
    expect(estimateCost(rule.provider, rule.model, usage)).toBe(3)
    await writeRules([{ ...rule, price: { ...base, cacheWrite12h: 0 } }])
    await reloadPricingOverrides(file)
    expect(estimateCost(rule.provider, rule.model, usage)).toBe(7.5)
    await writeRules([{ ...rule, price: base }])
    await reloadPricingOverrides(file)
    expect(estimateCost(rule.provider, rule.model, usage)).toBe(10)
  })
  it('supports supplier image-request and resolution-specific video prices', async () => {
    await writeRules([
      { provider: 'grsai', model: 'gpt-image-2', price: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, imageRequest: 0.01 } },
      { provider: 'grsai', model: 'minimax-h3', price: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, videoSecond480: 0.02, videoSecond768: 0.03, videoSecond1080: 0.04 } },
    ])
    await reloadPricingOverrides(file)
    expect(estimateCost('grsai', 'gpt-image-2', { ...emptyUsage(), imageCount: 1 })).toBe(0.01)
    expect(estimateCost('grsai', 'minimax-h3', { ...emptyUsage(), videoSeconds: 5, videoResolution: '1080p' })).toBe(0.2)
  })
  it('prefers exact overrides over wildcard rules and built-in prices', async () => {
    await writeRules([
      { provider: 'openai', model: 'gpt-*', price: base },
      { provider: 'openai', model: 'gpt-6-astra', price: { ...base, input: 3 } },
    ])
    await reloadPricingOverrides(file)
    expect(resolvePrice('openai', 'gpt-6-astra')?.input).toBe(3)
    expect(resolvePrice('openai', 'gpt-5.4')?.input).toBe(2)
    expect(resolvePrice('sub2api', 'gpt-6-astra')?.input).toBe(10)
  })
  it('keeps the last valid prices after a malformed reload', async () => {
    await writeRules([{ provider: 'openai', model: 'gpt-6-astra', price: base }])
    await reloadPricingOverrides(file)
    await writeFile(file, '{ incomplete')
    await expect(reloadPricingOverrides(file)).rejects.toThrow()
    expect(resolvePrice('openai', 'gpt-6-astra')).toEqual(base)
  })
  it('rejects negative prices, duplicate rules, and misspelled fields', () => {
    const encode = (rules: unknown[]) => JSON.stringify({ version: 1, rules })
    const rule = { provider: 'openai', model: 'gpt-6-astra', price: base }
    expect(() => parsePricingOverrides(encode([{ ...rule, price: { ...base, input: -1 } }]))).toThrow()
    expect(() => parsePricingOverrides(encode([rule, rule]))).toThrow('duplicate')
    expect(() => parsePricingOverrides(encode([{ ...rule, pricing: base }]))).toThrow()
  })
  it('reloads changed files periodically and drains a pending reload on stop', async () => {
    vi.useFakeTimers()
    const stop = await startPricingOverrideReload(file)
    try {
      await writeRules([{ provider: 'openai', model: 'gpt-6-astra', price: base }])
      await vi.advanceTimersByTimeAsync(30_000)
    } finally { await stop() }
    expect(resolvePrice('openai', 'gpt-6-astra')).toEqual(base)
  })
  it('supports explicit tier and reasoning prices with opt-out from long-context multipliers', async () => {
    await writeRules([{ provider: 'openai', model: 'gpt-6-astra', price: base,
      longContext: null, serviceTierMultipliers: { priority: 1, ultrafast: 3 },
      effortPrices: { high: { ...base, output: 6 } },
    }])
    await reloadPricingOverrides(file)
    const usage = { ...emptyUsage(), inputTokens: 300_000, outputTokens: 100,
      serviceTier: 'ultrafast', reasoningEffort: 'high' }
    expect(resolveUsagePrice('openai', 'gpt-6-astra', usage)).toMatchObject({ input: 6, output: 18 })
    expect(estimateCost('openai', 'gpt-6-astra', usage)).toBe(1.8018)
  })
})

describe('Astra default billing', () => {
  it('includes cached tokens when checking the long-context threshold', () => {
    const atBoundary = { ...emptyUsage(), inputTokens: 172_000, cacheReadTokens: 100_000 }
    expect(resolveUsagePrice('openai', 'gpt-6-astra', atBoundary)).toMatchObject({ input: 10, output: 50, cacheRead: 1 })
    expect(resolveUsagePrice('openai', 'gpt-6-astra', { ...atBoundary, cacheCreateTokens: 1 }))
      .toMatchObject({ input: 20, output: 75, cacheRead: 2, cacheWrite: 25 })
  })
  it('uses the actual upstream tier and combines it with the long-context rate once', () => {
    const usage = { ...emptyUsage(), inputTokens: 300_000, outputTokens: 100, serviceTier: 'priority' }
    expect(estimateCost('openai', 'gpt-6-astra', usage)).toBe(12.015)
    expect(estimateCost('openai', 'gpt-6-astra', { ...usage, serviceTier: 'default' })).toBe(6.0075)
    expect(estimateCost('sub2api', 'gpt-6-astra', usage)).toBe(12.015)
  })
})


it('preserves explicit Grok 4.7 price and context overrides', async () => {
  await writeRules([{ provider: 'grok', model: 'grok-4.7', price: base, longContext: null }])
  await reloadPricingOverrides(file)
  expect(resolveUsagePrice('grok', 'grok-4.7', { ...emptyUsage(), inputTokens: 300_000 })).toEqual(base)
})
