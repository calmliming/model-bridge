import { describe, expect, it } from 'vitest'
import { parseChatCompletionUsage } from '../providers/openai/chat'
import { emptyUsage } from '../providers/types'
import { calculateUsageCost, estimateCost, resolvePrice, resolveUsagePrice } from './pricing'
import { usagePoints } from '../subscriptions/usageWindows'

describe('Sub2API v0.2.16 model pricing', () => {
  it.each(['claude', 'sub2api', 'antigravity'])('prices Haiku 5.5 and its long prompts on %s', provider => {
    const short = { ...emptyUsage(), inputTokens: 40_000, cacheReadTokens: 50_000, cacheCreateTokens: 10_000, outputTokens: 100 }
    for (const model of ['claude-haiku-5-5', 'claude-haiku-5.5']) {
      expect(resolveUsagePrice(provider, model, short)).toEqual({ input: 0.1, output: 0.5, cacheWrite: 0.125, cacheRead: 0.01 })
      expect(resolveUsagePrice(provider, model, { ...short, cacheReadTokens: 50_001 }))
        .toEqual({ input: 0.5, output: 2.5, cacheWrite: 0.625, cacheRead: 0.05 })
      expect(estimateCost(provider, model, short)).toBe(0.0058)
    }
    expect(resolvePrice(provider, 'claude-haiku-4-5')).toMatchObject({ input: 1, output: 5 })
  })
  it.each(['gemini', 'sub2api', 'antigravity'])('prices Argon and Carbon variants across the promo boundary on %s', provider => {
    const boundary = Date.parse('2026-12-01T00:00:00Z')
    for (const base of ['gemini-4-argon', 'gemini-4-carbon']) {
      for (const suffix of ['', '-high', '-low', '-medium', '-tiered']) {
        expect(resolvePrice(provider, `${base}${suffix}`, boundary - 1)).toMatchObject({ input: 2, output: 10, cacheRead: 0.1 })
        expect(resolvePrice(provider, `${base}${suffix}`, boundary)).toMatchObject({ input: 4, output: 20, cacheRead: 0.2 })
      }
      expect(resolvePrice(provider, `${base}-cyber-permissive`, boundary - 1)).toMatchObject({ input: 4, output: 20, cacheRead: 0.2 })
      const priority = { ...emptyUsage(), serviceTier: 'priority' }
      const regular = resolveUsagePrice(provider, base + '-high', priority, boundary)!
      expect(regular).toMatchObject({ input: 7.2, output: 36 })
      expect(regular.cacheRead).toBeCloseTo(0.36)
      expect(estimateCost(provider, base, { ...priority, inputTokens: 1_000_000 }, boundary)).toBe(7.2)
      expect(estimateCost(provider, base, { ...priority, inputTokens: 1_000_000 }, boundary - 1)).toBe(3.6)
      expect(resolveUsagePrice(provider, base, { ...emptyUsage(), inputTokens: 900_000 }, boundary - 1))
        .toMatchObject({ input: 2, output: 10 })
    }
  })
  it.each(['gemini', 'sub2api', 'antigravity'])('prices Hydrogen variants on %s', provider => {
    const dec = Date.parse('2026-12-01T00:00:00Z')
    const jan = Date.parse('2027-01-01T00:00:00Z')
    for (const suffix of ['', '-low', '-medium', '-high', '-xhigh', '-tiered']) {
      for (const atMs of [dec - 1, dec, jan]) {
        expect(resolvePrice(provider, `gemini-4-hydrogen${suffix}`, atMs))
          .toMatchObject({ input: 1.5, output: 7.5, cacheWrite: 0, cacheRead: 0.075 })
      }
    }
    expect(resolveUsagePrice(provider, 'gemini-4-hydrogen', { ...emptyUsage(), inputTokens: 900_000 }, jan))
      .toMatchObject({ input: 1.5, output: 7.5, cacheWrite: 0, cacheRead: 0.075 })
  })
})

describe('subscription metering precision', () => {
  it('counts a single cheap cache token before wallet rounding', () => {
    const time = Date.parse('2026-09-12T10:00:00+08:00')
    const usage = { ...emptyUsage(), cacheReadTokens: 1 }
    expect(estimateCost('deepseek', 'deepseek-flash', usage, time)).toBe(0)
    expect(usagePoints(calculateUsageCost('deepseek', 'deepseek-flash', usage, time))).toBe(0.000003)
    expect(usagePoints(calculateUsageCost('deepseek', 'deepseek-flash', { ...usage, cacheReadTokens: 1000 }, time)))
      .toBeCloseTo(1000 * usagePoints(calculateUsageCost('deepseek', 'deepseek-flash', usage, time)), 9)
  })
  it('uses the effective price for all token buckets without counting reasoning tokens twice', () => {
    const usage = { ...emptyUsage(), inputTokens: 1000, outputTokens: 100, reasoningTokens: 80, cacheCreateTokens: 200, cacheReadTokens: 500 }
    const price = resolveUsagePrice('claude', 'claude-sonnet-4', usage)!
    expect(calculateUsageCost('claude', 'claude-sonnet-4', usage))
      .toBeCloseTo((1000 * price.input + 100 * price.output + 200 * price.cacheWrite + 500 * price.cacheRead) / 1_000_000, 12)
  })
})

describe('DeepSeek V4.1 Flash pricing', () => {
  const launch = Date.parse('2026-09-10T12:00:00+08:00')
  const canceledRetirement = Date.parse('2026-09-14T12:00:00+08:00')
  const offPeak = { input: 0.15, output: 0.6, cacheWrite: 0, cacheRead: 0.003 }
  const peak = { input: 0.3, output: 1.2, cacheWrite: 0, cacheRead: 0.006 }

  it.each(['deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp', 'deepseek-chat', 'deepseek-reasoner'])(
    'prices %s and its Sub2API route at the new Flash rate',
    (model) => {
      for (const provider of ['deepseek', 'sub2api']) {
        expect(resolvePrice(provider, model, launch)).toEqual(offPeak)
        expect(resolvePrice(provider, model, Date.parse('2026-09-10T14:00:00+08:00'))).toEqual(peak)
        expect(resolvePrice(provider, model, Date.parse('2026-09-12T10:00:00+08:00'))).toEqual(offPeak)
      }
    }
  )

  it('preserves the old Flash rate before the price reduction', () => {
    expect(resolvePrice('deepseek', 'deepseek-v4-flash', launch - 1)).toMatchObject({ input: 0.44, output: 1.32, cacheRead: 0.014 })
    expect(resolvePrice('deepseek', 'deepseek-v4-flash', launch - 3 * 60 * 60_000 - 1)).toMatchObject({
      input: 0.22,
      output: 0.66,
      cacheRead: 0.007
    })
  })

  it('keeps V4 Pro pricing across the canceled retirement, including weekends', () => {
    for (const provider of ['deepseek', 'sub2api']) {
      expect(resolvePrice(provider, 'deepseek-v4-pro', canceledRetirement - 1)).toMatchObject({ input: 1.32, output: 3.96, cacheRead: 0.044 })
      expect(resolvePrice(provider, 'deepseek-v4-pro', canceledRetirement)).toEqual({ input: 0.66, output: 1.98, cacheWrite: 0, cacheRead: 0.022 })
      expect(resolvePrice(provider, 'deepseek-v4-pro', canceledRetirement + 2 * 60 * 60_000)).toEqual({ input: 1.32, output: 3.96, cacheWrite: 0, cacheRead: 0.044 })
      expect(resolvePrice(provider, 'deepseek-v4-pro', Date.parse('2026-09-19T10:00:00+08:00'))).toMatchObject({ input: 0.66, output: 1.98, cacheRead: 0.022 })
    }
  })

  it('charges input, output, and cache hits using the new USD prices', () => {
    const usage = {
      ...emptyUsage(),
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cacheReadTokens: 1_000_000
    }
    expect(estimateCost('deepseek', 'deepseek-flash', usage, launch)).toBeCloseTo(0.753)
    expect(estimateCost('deepseek', 'deepseek-v4-pro', usage, canceledRetirement)).toBeCloseTo(2.662)
    expect(estimateCost('deepseek', 'deepseek-v4-pro', usage, canceledRetirement + 2 * 60 * 60_000)).toBeCloseTo(5.324)
  })
})

// resolvePrice() returns the built-in tier before loadPricing() runs, so these
// exercise the pricing math without a database. They pin the gpt-5.6 family
// (Sol/Terra/Luna) list prices added for sub2api v0.1.146 parity.
// gpt-6 Sol/Luna (public 2026-09-16) are the gpt-5.6 tiers at a fraction of the
// price. Their ids contain neither "5.6" nor "5-6", so they depend on a
// dedicated gpt-6 branch — without it they fall through to the generic gpt-5
// tier (input 1.25) and under-bill every request.
describe('openai gpt-6 pricing', () => {
  it('charges each reported cache-write lifetime once and uses the flat rate without details', () => {
    const usage = { ...emptyUsage(), cacheCreateTokens: 100_000 }
    const cost = (tokens12h?: number) => estimateCost('openai', 'gpt-6.1-terra', { ...usage, cacheCreate12hTokens: tokens12h })
    expect(cost(0)).toBe(0.125)
    expect(cost(20_000)).toBe(0.15)
    expect(cost(100_000)).toBe(0.25)
    expect(cost()).toBe(0.125)
    expect(cost(100_001)).toBe(0.125)
  })

  it('prices the Sol flagship at 2 / 10, half of gpt-5.6 Sol', () => {
    expect(resolvePrice('openai', 'gpt-6-sol')).toMatchObject({
      input: 2,
      output: 10,
      cacheWrite: 2.5,
      cacheRead: 0.2
    })
  })

  it('prices the Luna budget tier at 0.1 / 0.5 with the official 0.01 cache read', () => {
    expect(resolvePrice('openai', 'gpt-6-luna')).toMatchObject({
      input: 0.1,
      output: 0.5,
      cacheWrite: 0.125,
      cacheRead: 0.01
    })
  })

  it('applies the official long-context step and tier factors to Sol and Luna', () => {
    const long = { ...emptyUsage(), inputTokens: 272_001, outputTokens: 10 }
    expect(resolveUsagePrice('openai', 'gpt-6-sol', long)).toEqual({ input: 4, output: 15, cacheWrite: 5, cacheWrite12h: 10, cacheRead: 0.4 })
    expect(resolveUsagePrice('sub2api', 'gpt-6-luna', long)).toMatchObject({ input: 0.2, output: 0.75 })
    const short = { ...emptyUsage(), inputTokens: 272_000 }
    expect(resolveUsagePrice('openai', 'gpt-6-sol', short)).toMatchObject({ input: 2, output: 10 })
    expect(resolveUsagePrice('openai', 'gpt-6-sol', { ...short, serviceTier: 'fast' })).toMatchObject({ input: 4, output: 20 })
    expect(resolveUsagePrice('openai', 'gpt-6-luna', { ...short, serviceTier: 'flex' })).toMatchObject({ input: 0.05, output: 0.25 })
    // The step is limited to the GPT-6 family.
    expect(resolveUsagePrice('openai', 'gpt-5.6-sol', long)).toMatchObject({ input: 5, output: 30 })
  })

  it('never lets gpt-6 fall through to the generic gpt-5 tier', () => {
    // The regression this guards: the gpt-5 base tier bills input at 1.25,
    // which is neither Sol's 2 nor Luna's 0.1.
    for (const model of ['gpt-6-sol', 'gpt-6-luna', 'gpt-6', 'gpt-6-sol-high']) {
      expect(resolvePrice('openai', model)).not.toMatchObject({ input: 1.25 })
    }
  })

  it('keeps gpt-6-astra on its own premium tier rather than Sol', () => {
    expect(resolvePrice('openai', 'gpt-6-astra')).toMatchObject({
      input: 10,
      output: 50
    })
  })

  it('defaults a bare gpt-6 to the Sol flagship rate', () => {
    expect(resolvePrice('openai', 'gpt-6')).toMatchObject({ input: 2, output: 10 })
  })

  it('routes gpt-6 through the sub2api provider too', () => {
    expect(resolvePrice('sub2api', 'gpt-6-luna')).toMatchObject({ input: 0.1, output: 0.5 })
  })

  it('does not disturb the gpt-5.6 tiers', () => {
    expect(resolvePrice('openai', 'gpt-5.6-sol')).toMatchObject({ input: 5, output: 30 })
    expect(resolvePrice('openai', 'gpt-5.6-luna')).toMatchObject({ input: 1, output: 6 })
  })
})

// GPT-6.1 Sol (public 2026-09-29): gpt-6 Sol's input/output with cached input
// halved to 0.10. "gpt-6.1-sol" has a "." after the 6, so it misses the gpt-6
// branch and previously fell to the generic gpt-5 tier (1.25 / 10, no cache write).
describe('openai gpt-6.1 sol pricing', () => {
  const sol61 = { input: 2, output: 10, cacheWrite: 2.5, cacheWrite12h: 5, cacheRead: 0.1 }

  it('prices both spellings and suffixed variants on the official card', () => {
    for (const provider of ['openai', 'sub2api']) {
      for (const model of ['gpt-6.1-sol', 'GPT-6.1-Sol', 'gpt-6-1-sol', 'gpt-6.1-sol-high']) {
        expect(resolvePrice(provider, model)).toEqual(sol61)
      }
    }
  })

  it('leaves gpt-6 Sol on its own cache-read rate', () => {
    expect(resolvePrice('openai', 'gpt-6-sol')).toMatchObject({ cacheRead: 0.2 })
  })

  it('exempts native subscription accounts while retaining the API long-context step', () => {
    const short = { ...emptyUsage(), inputTokens: 200_000, cacheReadTokens: 72_000, outputTokens: 1000 }
    expect(resolveUsagePrice('openai', 'gpt-6.1-sol', short)).toEqual(sol61)
    const long = { ...short, cacheReadTokens: 72_001 }
    expect(resolveUsagePrice('openai', 'gpt-6.1-sol', long)).toEqual(sol61)
    expect(resolveUsagePrice('sub2api', 'gpt-6.1-sol', long)).toEqual({ input: 4, output: 15, cacheWrite: 5, cacheWrite12h: 10, cacheRead: 0.2 })
  })

  it('applies the official Fast and Flex factors', () => {
    const usage = { ...emptyUsage(), inputTokens: 1000, outputTokens: 100 }
    expect(resolveUsagePrice('openai', 'gpt-6.1-sol', { ...usage, serviceTier: 'priority' })).toMatchObject({ input: 4, output: 20 })
    expect(resolveUsagePrice('openai', 'gpt-6.1-sol', { ...usage, serviceTier: 'fast' })).toMatchObject({ input: 4, output: 20 })
    expect(resolveUsagePrice('openai', 'gpt-6.1-sol', { ...usage, serviceTier: 'flex' })).toMatchObject({ input: 1, output: 5 })
  })
})

describe('GPT-6.3 Astra pricing', () => {
  const base = { input: 8, output: 40, imageInput: 8, cacheRead: 0.4, cacheWrite: 10, cacheWrite12h: 20 }
  const usage = { ...emptyUsage(), inputTokens: 270_000, cacheCreateTokens: 1000, cacheCreate12hTokens: 500,
    cacheReadTokens: 900, imageInputTokens: 100, outputTokens: 100 }
  it.each(['openai', 'sub2api'])('prices inputs, fixed effort, Fast and mixed cache retention on %s', provider => {
    for (const model of ['gpt-6.3-astra', 'gpt-6-3-astra-high', 'openai/GPT-6.3-ASTRA-2026-12-11-max']) {
      expect(resolveUsagePrice(provider, model, usage)).toMatchObject(base)
      expect(calculateUsageCost(provider, model, usage)).toBeCloseTo(2.18016, 6)
      for (const serviceTier of ['priority', 'fast']) {
        expect(resolveUsagePrice(provider, model, { ...usage, serviceTier })).toMatchObject({
          input: 16, output: 80, imageInput: 16, cacheRead: 0.8, cacheWrite: 20, cacheWrite12h: 40,
        })
      }
      expect(resolveUsagePrice(provider, model, { ...usage, serviceTier: 'ultrafast' })).toMatchObject(base)
    }
  })

  it('charges for long context only above 272K on the API-key route and exempts subscriptions', () => {
    const over = { ...usage, cacheReadTokens: 901 }
    const model = 'gpt-6.3-astra-2026-12-11'
    expect(resolveUsagePrice('openai', model, over)).toMatchObject(base)
    expect(resolveUsagePrice('sub2api', model, over)).toMatchObject({
      input: 16, output: 60, imageInput: 16, cacheRead: 0.8, cacheWrite: 20, cacheWrite12h: 40,
    })
    expect(resolveUsagePrice('sub2api', model, { ...over, serviceTier: 'priority' })).toMatchObject({ input: 32, output: 120 })
  })
})

describe('gpt-6.2 pricing', () => {
  it('prices gpt-6.2-astra and gpt-6.2-sol across dashed and suffixed spellings', () => {
    for (const model of ['gpt-6.2-astra', 'gpt-6-2-astra', 'gpt-6.2-astra-codex']) {
      expect(resolvePrice('openai', model)).toMatchObject({
        input: 8,
        output: 40,
        cacheRead: 0.4,
        cacheWrite: 10,
        cacheWrite12h: 20,
      })
    }
    for (const model of ['gpt-6.2-sol', 'gpt-6-2-sol', 'gpt-6.2-sol-2026-11-17']) {
      expect(resolvePrice('openai', model)).toMatchObject({
        input: 2,
        output: 10,
        cacheRead: 0.1,
        cacheWrite: 2.5,
        cacheWrite12h: 5,
      })
    }
  })

  it('exempts native openai subscriptions from >272K surcharge while charging sub2api 2x/1.5x', () => {
    const atBoundary = { ...emptyUsage(), inputTokens: 272_000, outputTokens: 100 }
    const overBoundary = { ...emptyUsage(), inputTokens: 272_001, outputTokens: 100 }
    expect(resolveUsagePrice('openai', 'gpt-6.2-astra', overBoundary)).toMatchObject({ input: 8, output: 40 })
    expect(resolveUsagePrice('openai', 'gpt-6.2-sol', overBoundary)).toMatchObject({ input: 2, output: 10 })

    expect(resolveUsagePrice('sub2api', 'gpt-6.2-astra', atBoundary)).toMatchObject({ input: 8, output: 40 })
    expect(resolveUsagePrice('sub2api', 'gpt-6.2-astra', overBoundary)).toMatchObject({
      input: 16,
      output: 60,
      cacheRead: 0.8,
      cacheWrite: 20,
      cacheWrite12h: 40,
    })
    expect(resolveUsagePrice('sub2api', 'gpt-6.2-sol', overBoundary)).toMatchObject({
      input: 4,
      output: 15,
      cacheRead: 0.2,
      cacheWrite: 5,
      cacheWrite12h: 10,
    })
  })

  it('applies Fast, Flex, and date-switched Ultrafast rates for GPT-6.2', () => {
    const usage = { ...emptyUsage(), inputTokens: 1000, outputTokens: 100 }
    expect(resolveUsagePrice('openai', 'gpt-6.2-astra', { ...usage, serviceTier: 'fast' })).toMatchObject({
      input: 16,
      output: 80,
      cacheRead: 0.8,
      cacheWrite: 20,
      cacheWrite12h: 40,
    })
    expect(resolveUsagePrice('openai', 'gpt-6.2-astra', { ...usage, serviceTier: 'priority' })).toMatchObject({
      input: 16,
      output: 80,
    })
    expect(resolveUsagePrice('openai', 'gpt-6.2-astra', { ...usage, serviceTier: 'flex' })).toMatchObject({
      input: 5,
      output: 25,
      cacheRead: 0.5,
      cacheWrite: 6.25,
      cacheWrite12h: 12.5,
    })

    expect(resolveUsagePrice('openai', 'gpt-6.2-sol', { ...usage, serviceTier: 'priority' })).toMatchObject({
      input: 4,
      output: 20,
      cacheRead: 0.2,
      cacheWrite: 5,
      cacheWrite12h: 10,
    })
    expect(resolveUsagePrice('openai', 'gpt-6.2-sol', { ...usage, serviceTier: 'flex' })).toMatchObject({
      input: 1,
      output: 5,
      cacheRead: 0.05,
      cacheWrite: 1.25,
      cacheWrite12h: 2.5,
    })

    // Pacific midnight is 08:00 UTC on March 1.
    const atCutoff = Date.parse('2027-03-01T08:00:00Z')
    const beforeCutoff = atCutoff - 1
    expect(resolveUsagePrice('openai', 'gpt-6.2-astra', { ...usage, serviceTier: 'ultrafast' }, beforeCutoff)).toMatchObject({
      input: 24,
      output: 120,
    })
    expect(resolveUsagePrice('openai', 'gpt-6.2-astra', { ...usage, serviceTier: 'ultrafast' }, atCutoff)).toMatchObject({
      input: 48,
      output: 240,
    })
    expect(resolveUsagePrice('openai', 'gpt-6.2-sol', { ...usage, serviceTier: 'ultrafast' }, beforeCutoff)).toMatchObject({
      input: 6,
      output: 30,
    })
    expect(resolveUsagePrice('openai', 'gpt-6.2-sol', { ...usage, serviceTier: 'ultrafast' }, atCutoff)).toMatchObject({
      input: 12,
      output: 60,
    })
  })
})

describe('openai gpt-5.6 pricing', () => {
  it('prices the Sol flagship at 5 / 30 with a 1.25× cache-write rate', () => {
    expect(resolvePrice('openai', 'gpt-5.6-sol')).toMatchObject({
      input: 5,
      output: 30,
      cacheWrite: 6.25,
      cacheRead: 0.5
    })
  })

  it('prices the Terra workhorse at 2.5 / 15 with a 1.25× cache-write rate', () => {
    expect(resolvePrice('openai', 'gpt-5.6-terra')).toMatchObject({
      input: 2.5,
      output: 15,
      cacheWrite: 3.125,
      cacheRead: 0.25
    })
  })

  it('prices the Luna budget tier at 1 / 6 with 1.25× write and 0.1× read rates', () => {
    expect(resolvePrice('openai', 'gpt-5.6-luna')).toMatchObject({
      input: 1,
      output: 6,
      cacheWrite: 1.25,
      cacheRead: 0.1
    })
  })

  it('leaves gpt-5.5 / gpt-5.4 cache writes unbilled (only 5.6 charges them)', () => {
    expect(resolvePrice('openai', 'gpt-5.5')).toMatchObject({
      input: 5,
      cacheWrite: 0
    })
    expect(resolvePrice('openai', 'gpt-5.4')).toMatchObject({
      input: 2.5,
      cacheWrite: 0
    })
  })

  it('defaults a bare gpt-5.6 to the Sol flagship rate', () => {
    expect(resolvePrice('openai', 'gpt-5.6')).toMatchObject({
      input: 5,
      output: 30
    })
  })

  it('still falls back to the gpt-5 base tier for other gpt versions', () => {
    expect(resolvePrice('openai', 'gpt-5.9')).toMatchObject({
      input: 1.25,
      output: 10
    })
  })

  it('uses the dedicated Codex Spark price card', () => {
    expect(resolvePrice('openai', 'gpt-5.3-codex-spark')).toMatchObject({
      input: 1.75,
      output: 14,
      cacheRead: 0.175
    })
    expect(resolvePrice('openai', 'gpt-5.3-codex-spark-high')).toMatchObject({
      input: 1.75,
      output: 14
    })
    expect(resolvePrice('sub2api', 'gpt-5.3-codex-spark')).toMatchObject({
      input: 1.75,
      output: 14,
      cacheRead: 0.175
    })
  })

  it('routes gpt-5.6 through the sub2api provider too', () => {
    expect(resolvePrice('sub2api', 'gpt-5.6-luna')).toMatchObject({
      input: 1,
      output: 6
    })
  })

  it('estimates cost from token usage (Luna: 1M in + 1M out = $7)', () => {
    const cost = estimateCost('openai', 'gpt-5.6-luna', {
      ...emptyUsage(),
      inputTokens: 1_000_000,
      outputTokens: 1_000_000
    })
    expect(cost).toBeCloseTo(7)
  })

  it('bills gpt-5.6 cache-write tokens at 1.25× input (Sol: 1M cache write = $6.25)', () => {
    const cost = estimateCost('openai', 'gpt-5.6-sol', {
      ...emptyUsage(),
      cacheCreateTokens: 1_000_000
    })
    expect(cost).toBeCloseTo(6.25)
  })
})

describe('grok (xAI) pricing', () => {
  it('prices the grok-4.5 flagship at 2 / 6 with a 0.3× cached-read rate', () => {
    expect(resolvePrice('grok', 'grok-4.5')).toMatchObject({
      input: 2,
      output: 6,
      cacheRead: 0.3
    })
  })

  it('prices grok-4.3 at 1.25 / 2.5', () => {
    expect(resolvePrice('grok', 'grok-4.3')).toMatchObject({
      input: 1.25,
      output: 2.5,
      cacheRead: 0.2
    })
  })

  it('prices the grok-build coding tier at 1 / 2', () => {
    expect(resolvePrice('grok', 'grok-build-0.1')).toMatchObject({
      input: 1,
      output: 2
    })
  })

  it('defaults a bare grok to the flagship rate', () => {
    expect(resolvePrice('grok', 'grok')).toMatchObject({ input: 2, output: 6 })
  })

  it('routes grok through the sub2api aggregator too', () => {
    expect(resolvePrice('sub2api', 'grok-4.3')).toMatchObject({
      input: 1.25,
      output: 2.5
    })
  })

  it('prices Grok 4.6 and its latest alias at the upstream cache-read rate', () => {
    expect(resolvePrice('grok', 'grok-4.6')).toMatchObject({
      input: 2,
      output: 6,
      cacheRead: 0.5
    })
    expect(resolvePrice('grok', 'grok-4.6-latest')).toMatchObject({
      input: 2,
      output: 6,
      cacheRead: 0.5
    })
    expect(resolvePrice('grok', 'grok-4.5')).toMatchObject({
      input: 2,
      output: 6,
      cacheRead: 0.3
    })
  })
})

describe('Kimi Code pricing', () => {
  it('prices the K2.7 Code highspeed lane at twice the standard K2 tier', () => {
    expect(resolvePrice('kimi', 'kimi-k2.7-code-highspeed')).toMatchObject({
      input: 1.82,
      output: 7.56,
      cacheRead: 0.364
    })
    expect(resolvePrice('kimi', 'kimi-k2.7-code')).toMatchObject({
      input: 0.91,
      output: 3.78,
      cacheRead: 0.182
    })
  })

  it('uses international rates only for Sub2API, including bare and qualified aliases', () => {
    for (const model of ['k3', 'k3-256k', 'kimi-code/k3', 'kimi-k3', 'kimi-k3[1m]']) {
      expect(resolvePrice('sub2api', model)).toMatchObject({ input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3, cacheWrite1h: 6 })
      expect(resolvePrice('kimi', model)).toMatchObject({ input: 2.8, output: 14, cacheWrite: 2.8, cacheWrite1h: 5.6 })
    }
    for (const model of ['k3.1-pro', 'kimi-code/k3.1-pro', 'kimi-k3.1-pro']) {
      expect(resolvePrice('kimi', model)).toEqual(resolvePrice('kimi', 'kimi-k3.1-pro'))
      expect(resolvePrice('kimi', model + '-highspeed')).toEqual(resolvePrice('kimi', 'kimi-k3.1-pro-highspeed'))
      expect(resolvePrice('sub2api', model)).toMatchObject({ input: 2, output: 10, cacheWrite: 2, cacheWrite1h: 4 })
      expect(resolvePrice('sub2api', model + '-highspeed')).toMatchObject({ input: 4, output: 20, cacheWrite: 4, cacheWrite1h: 8 })
    }
    expect(resolvePrice('sub2api', 'moonshot/kimi-k2.7-code')).toMatchObject({ input: 0.95, output: 4, cacheRead: 0.19 })
    expect(resolvePrice('sub2api', 'kimi-k2.7-code-highspeed')).toMatchObject({ input: 1.9, output: 8, cacheRead: 0.38 })
    expect(resolvePrice('sub2api', 'kimi-k2.6')).toMatchObject({ input: 0.95, output: 4, cacheRead: 0.16 })
  })
})

describe('Sub2API v0.2.32 price isolation', () => {
  it.each(['claude', 'antigravity', 'sub2api'])('bills both cache TTLs and doubles only Opus Fast on %s', provider => {
    const usage = { ...emptyUsage(), inputTokens: 600_000, outputTokens: 100_000, cacheReadTokens: 100_000,
      cacheCreateTokens: 200_000, cacheCreate1hTokens: 100_000 }
    for (const model of ['claude-opus-5-6', 'claude-opus-5.6-high', 'anthropic/claude-opus-5-6', 'global.anthropic.claude-opus-5-6']) {
      expect(estimateCost(provider, model, usage)).toBe(5.72)
      expect(estimateCost(provider, model, { ...usage, serviceTier: 'fast' })).toBe(11.44)
    }
    expect(estimateCost(provider, 'claude-sonnet-5.6-low', { ...usage, serviceTier: 'fast' })).toBe(2.86)
    expect(resolvePrice(provider, 'claude-opus-5')).toMatchObject({ input: 5, output: 25 })
  })
  it.each(['zhipu', 'sub2api'])('isolates GLM vision variants on %s', provider => {
    expect(estimateCost(provider, 'glm-4.6v-flash', { ...emptyUsage(), inputTokens: 1000000, outputTokens: 1000 })).toBe(0)
    expect(resolvePrice(provider, 'z-ai/glm-4.6v-flashx')).toMatchObject({ input: 0.04, output: 0.4, cacheRead: 0.004 })
    expect(resolvePrice(provider, 'GLM-4.6V')).toMatchObject({ input: 0.3, output: 0.9, cacheRead: 0.05 })
    expect(resolvePrice(provider, 'glm-4.5v')).toMatchObject({ input: 0.6, output: 1.8, cacheRead: 0.11 })
    expect(resolvePrice(provider, 'glm-5.3-flashx-legal')).toEqual(resolvePrice(provider, 'glm-5.3-flashx'))
  })
})

describe('current Claude pricing', () => {
  it('prices Opus 5.5 on its own tier, cheaper than Opus 5 on every axis', () => {
    expect(resolvePrice('claude', 'claude-opus-5-5')).toMatchObject({
      input: 4,
      output: 20,
      cacheWrite: 5,
      cacheRead: 0.2
    })
  })

  it('keeps Opus 5, Opus 4.8 and legacy Opus on their existing tiers', () => {
    // Opus 5.5 must not leak into these: the generic opus branch is the default
    // for everything that is not explicitly 5.5.
    for (const model of ['claude-opus-5', 'claude-opus-4-8']) {
      expect(resolvePrice('claude', model)).toMatchObject({ input: 5, output: 25, cacheRead: 0.5 })
    }
    // 4.1 and earlier stay on the legacy 15/75 rate.
    expect(resolvePrice('claude', 'claude-opus-4-1')).toMatchObject({ input: 15, output: 75 })
  })

  it('routes Opus 5.5 through sub2api at the same rate', () => {
    expect(resolvePrice('sub2api', 'claude-opus-5-5')).toMatchObject({ input: 4, output: 20 })
  })

  it('uses Fable 5.1 cache-read pricing without changing Fable 5', () => {
    expect(resolvePrice('claude', 'claude-fable-5-1')).toMatchObject({
      input: 10,
      output: 50,
      cacheWrite: 12.5,
      cacheRead: 0.25
    })
    expect(resolvePrice('claude', 'claude-fable-5')).toMatchObject({
      cacheRead: 1
    })
    expect(resolvePrice('sub2api', 'claude-fable-5-1')).toMatchObject({
      cacheRead: 0.25
    })
  })

  it('uses Sonnet 5 permanent pricing without repricing older Sonnet models', () => {
    expect(resolvePrice('claude', 'claude-sonnet-5')).toMatchObject({
      input: 2,
      output: 10,
      cacheWrite: 2.5,
      cacheRead: 0.2
    })
    expect(resolvePrice('claude', 'claude-sonnet-4-6')).toMatchObject({
      input: 3,
      output: 15
    })
  })
})

describe('current Google, Xiaomi, GLM, and Qwen pricing', () => {
  it('prices the current Gemini tiers', () => {
    const introductory = Date.parse('2026-09-03T00:00:00Z')
    expect(resolvePrice('gemini', 'gemini-3.8-flash', introductory)).toMatchObject({
      input: 0.75,
      output: 3.75,
      cacheRead: 0.075
    })
    expect(resolvePrice('gemini', 'gemini-3.7-flash', introductory)).toMatchObject({
      input: 0.75,
      output: 3.75,
      cacheRead: 0.075
    })
    expect(resolvePrice('gemini', 'gemini-3.6-flash', introductory)).toMatchObject({
      input: 0.75,
      output: 3.75,
      cacheRead: 0.075
    })
    expect(resolvePrice('gemini', 'gemini-3.1-pro-preview')).toMatchObject({
      input: 2,
      output: 12,
      cacheRead: 0.2
    })
    expect(resolvePrice('gemini', 'gemini-3.5-flash-lite')).toMatchObject({
      input: 0.3,
      output: 2.5,
      cacheRead: 0.03
    })
    expect(resolvePrice('gemini', 'gemini-3.5-flash')).toMatchObject({
      input: 1.5,
      output: 9,
      cacheRead: 0.15
    })
  })

  it('switches frontier Flash models to standard pricing after the promotion', () => {
    const standard = Date.parse('2027-01-01T00:00:00Z')
    expect(resolvePrice('gemini', 'gemini-3.8-flash', standard)).toMatchObject({
      input: 1.5,
      output: 7.5,
      cacheRead: 0.15
    })
    expect(resolvePrice('gemini', 'gemini-3.6-flash', standard)).toMatchObject({
      input: 1.5,
      output: 7.5,
      cacheRead: 0.15
    })
    expect(resolvePrice('gemini', 'gemini-3.7-flash', standard)).toMatchObject({
      input: 1.5,
      output: 7.5,
      cacheRead: 0.15
    })
  })

  it('prices MiMo V2.6 Pro and Flash, with UltraSpeed at 10x Pro', () => {
    expect(resolvePrice('xiaomi', 'mimo-v2.6-pro')).toMatchObject({
      input: 0.435,
      output: 0.87,
      cacheRead: 0.0036
    })
    expect(resolvePrice('xiaomi', 'mimo-v2.6-flash')).toMatchObject({
      input: 0.14,
      output: 0.28,
      cacheRead: 0.0028
    })
    // "ultraspeed" also contains "pro"; it must not fall into the Pro tier.
    for (const provider of ['xiaomi', 'sub2api']) {
      expect(resolvePrice(provider, 'mimo-v2.6-pro-ultraspeed')).toMatchObject({
        input: 4.35,
        output: 8.7,
        cacheRead: 0.036
      })
    }
  })

  it('prices the current GLM text and multimodal tiers', () => {
    expect(resolvePrice('zhipu', 'glm-5.3')).toMatchObject({
      input: 1.12,
      output: 3.92,
      cacheRead: 0.28
    })
    expect(resolvePrice('zhipu', 'glm-5.3-flash')).toMatchObject({
      input: 0.112,
      output: 0.392,
      cacheRead: 0.0322
    })
    // FlashX shares Flash's weights but is billed at ¥2 / ¥7 (cache-hit ¥0.57).
    for (const provider of ['zhipu', 'sub2api']) {
      expect(resolvePrice(provider, 'glm-5.3-flashx')).toMatchObject({
        input: 0.28,
        output: 0.98,
        cacheRead: 0.0798
      })
    }
    expect(resolvePrice('zhipu', 'glm-5.2')).toMatchObject({
      input: 1.12,
      output: 3.92,
      cacheRead: 0.28
    })
  })

  it('prices the current Qwen 3.8/3.7 tiers', () => {
    expect(resolvePrice('qwen', 'qwen3.8-max')).toMatchObject({
      input: 1.68,
      output: 5.04,
      cacheRead: 0.21
    })
    expect(resolvePrice('qwen', 'qwen3.7-plus')).toMatchObject({
      input: 0.28,
      output: 1.12,
      cacheRead: 0.056
    })
    expect(resolvePrice('qwen', 'qwen3.7-flash')).toMatchObject({
      input: 0.028,
      output: 0.112,
      cacheRead: 0.0056
    })
    // Qwen 3.8 Flash (¥0.8 / ¥2.7, cache-hit ¥0.1) is ~4x the 3.7 Flash tier.
    for (const model of ['qwen3.8-flash', 'qwen3-8-flash']) {
      expect(resolvePrice('qwen', model)).toMatchObject({
        input: 0.112,
        output: 0.378,
        cacheRead: 0.014
      })
    }
    // Qwen4-Max (¥10 / ¥30, cache-hit ¥0.5, 5m write ¥12.5, 1h write ¥20).
    for (const model of ['qwen4-max', 'qwen4-max-2026-11-15']) {
      expect(resolvePrice('qwen', model)).toMatchObject({
        input: 1.4,
        output: 4.2,
        cacheRead: 0.07,
        cacheWrite: 1.75,
        cacheWrite1h: 2.8,
      })
    }
  })

  it('charges the reported 5m and 1h write buckets at their respective Qwen4 rates', () => {
    const usage = parseChatCompletionUsage({ usage: {
      prompt_tokens: 1_000_000,
      completion_tokens: 0,
      prompt_tokens_details: {
        cache_write_tokens: 1_000_000,
        cache_creation: { ephemeral_5m_input_tokens: 500_000, ephemeral_1h_input_tokens: 500_000 },
      },
    } })
    expect(calculateUsageCost('qwen', 'qwen4-max', usage)).toBeCloseTo(2.275, 8)
  })

  it('routes the same current models through Sub2API pricing', () => {
    expect(resolvePrice('sub2api', 'gemini-3.8-flash', Date.parse('2026-09-03T00:00:00Z'))).toMatchObject({
      input: 0.75,
      output: 3.75
    })
    expect(resolvePrice('sub2api', 'mimo-v2.6-flash')).toMatchObject({
      input: 0.14,
      output: 0.28
    })
    expect(resolvePrice('sub2api', 'glm-5.3')).toMatchObject({
      input: 1.12,
      output: 3.92
    })
    expect(resolvePrice('sub2api', 'qwen3.8-max')).toMatchObject({
      input: 1.68,
      output: 5.04
    })
  })
})

describe('DeepSeek V4 pricing', () => {
  const beforeSchedule = Date.parse('2026-08-22T15:59:59.999Z')
  const scheduleStarts = Date.parse('2026-08-22T16:00:00Z')
  const peakStarts = Date.parse('2026-08-24T01:00:00Z')

  it('keeps the previous official rates until the schedule takes effect', () => {
    expect(resolvePrice('deepseek', 'deepseek-v4-flash', beforeSchedule)).toMatchObject({
      input: 0.14,
      output: 0.28,
      cacheRead: 0.0028
    })
    expect(resolvePrice('deepseek', 'deepseek-v4-pro', beforeSchedule)).toMatchObject({
      input: 0.435,
      output: 0.87,
      cacheRead: 0.003625
    })
  })

  it('switches to off-peak rates at the announced effective instant', () => {
    expect(resolvePrice('deepseek', 'deepseek-v4-flash', scheduleStarts)).toMatchObject({
      input: 0.22,
      output: 0.66,
      cacheRead: 0.007
    })
    expect(resolvePrice('deepseek', 'deepseek-v4-pro', scheduleStarts)).toMatchObject({
      input: 0.66,
      output: 1.98,
      cacheRead: 0.022
    })
  })

  it('uses peak rates during both official UTC windows', () => {
    expect(resolvePrice('deepseek', 'deepseek-v4-flash', peakStarts)).toMatchObject({
      input: 0.44,
      output: 1.32,
      cacheRead: 0.014
    })
    expect(resolvePrice('deepseek', 'deepseek-v4-pro', Date.parse('2026-08-24T06:00:00Z'))).toMatchObject({
      input: 1.32,
      output: 3.96,
      cacheRead: 0.044
    })
  })

  it('keeps the full Beijing weekend at off-peak rates', () => {
    expect(resolvePrice('deepseek', 'deepseek-v4-flash', Date.parse('2026-08-29T02:00:00Z'))).toMatchObject({
      input: 0.22,
      output: 0.66,
      cacheRead: 0.007
    })
    expect(resolvePrice('deepseek', 'deepseek-v4-pro', Date.parse('2026-08-30T07:00:00Z'))).toMatchObject({
      input: 0.66,
      output: 1.98,
      cacheRead: 0.022
    })
  })

  it('treats the end of each peak window as off-peak', () => {
    expect(resolvePrice('deepseek', 'deepseek-v4-flash', Date.parse('2026-08-24T04:00:00Z'))).toMatchObject({
      input: 0.22,
      output: 0.66
    })
    expect(resolvePrice('deepseek', 'deepseek-v4-pro', Date.parse('2026-08-24T10:00:00Z'))).toMatchObject({
      input: 0.66,
      output: 1.98
    })
  })

  it('prices legacy aliases and Sub2API DeepSeek models on the same schedule', () => {
    expect(resolvePrice('deepseek', 'deepseek-chat', peakStarts)).toMatchObject({ input: 0.44, output: 1.32 })
    expect(resolvePrice('deepseek', 'deepseek-reasoner', peakStarts)).toMatchObject({ input: 0.44, output: 1.32 })
    expect(resolvePrice('sub2api', 'deepseek-v4-pro', peakStarts)).toMatchObject({ input: 1.32, output: 3.96 })
  })

  it('estimates request cost with the rate active at the supplied timestamp', () => {
    const usage = {
      ...emptyUsage(),
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cacheReadTokens: 1_000_000
    }
    expect(estimateCost('deepseek', 'deepseek-v4-flash', usage, scheduleStarts)).toBe(0.887)
    expect(estimateCost('deepseek', 'deepseek-v4-flash', usage, peakStarts)).toBe(1.774)
  })
})

describe('OpenAI image pricing', () => {
  it('uses gpt-image-2 text and image token rates', () => {
    expect(resolvePrice('openai', 'gpt-image-2')).toMatchObject({
      input: 5,
      output: 10,
      cacheRead: 1.25,
      imageInput: 8,
      imageOutput: 30
    })
  })

  it('prices image tokens separately from text tokens', () => {
    expect(
      estimateCost('openai', 'gpt-image-2', {
        ...emptyUsage(),
        inputTokens: 1_000_000,
        outputTokens: 1_000_000,
        imageInputTokens: 1_000_000,
        imageOutputTokens: 1_000_000,
        imageModel: 'gpt-image-2'
      })
    ).toBe(53)
  })

  it('keeps Responses text on the main model and image output on the tool model', () => {
    expect(
      estimateCost('openai', 'gpt-5.4', {
        ...emptyUsage(),
        inputTokens: 1_000_000,
        imageOutputTokens: 1_000_000,
        imageModel: 'gpt-image-2'
      })
    ).toBe(32.5)
  })
})

describe('MiniMax pricing', () => {
  it.each(['minimax', 'sub2api'])('bills MiniMax M4 at its own input, output and cache rates on %s', provider => {
    for (const model of ['MiniMax-M4', 'minimax/MiniMax-M4']) {
      expect(resolvePrice(provider, model)).toEqual({ input: 0.8, output: 3.1, cacheRead: 0.05, cacheWrite: 0 })
      expect(calculateUsageCostForTest(provider, model, {
        ...emptyUsage(), inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 1_000_000, cacheCreateTokens: 1_000_000,
      })).toBeCloseTo(3.95, 8)
    }
  })

  it('prices native and aggregator models consistently', () => {
    expect(resolvePrice('minimax', 'MiniMax-M3')).toMatchObject({
      input: 0.3,
      output: 1.2,
      cacheRead: 0.06,
      cacheWrite: 0
    })
    expect(resolvePrice('sub2api', 'MiniMax-M3')).toEqual(resolvePrice('minimax', 'MiniMax-M3'))
    expect(resolvePrice('minimax', 'MiniMax-M2.7-highspeed')).toMatchObject({
      input: 0.6,
      output: 2.4,
      cacheRead: 0.06,
      cacheWrite: 0.375
    })
    expect(resolvePrice('minimax', 'MiniMax-M2.5')).toMatchObject({
      cacheRead: 0.03
    })
  })
  it('applies the >512K boundary including cache and only the actual priority tier', () => {
    const usage = {
      ...emptyUsage(),
      inputTokens: 500000,
      cacheReadTokens: 12000
    }
    expect(resolveUsagePrice('minimax', 'MiniMax-M3', usage)?.input).toBe(0.3)
    expect(
      resolveUsagePrice('minimax', 'MiniMax-M3', {
        ...usage,
        cacheReadTokens: 12001
      })?.input
    ).toBe(0.6)
    const price = resolveUsagePrice('sub2api', 'MiniMax-M3', {
      ...usage,
      cacheReadTokens: 12001,
      serviceTier: 'priority'
    })!
    expect(price.input).toBeCloseTo(0.9)
    expect(price.output).toBeCloseTo(3.6)
    expect(
      resolveUsagePrice('minimax', 'MiniMax-M2.7', {
        ...usage,
        serviceTier: 'priority'
      })?.input
    ).toBe(0.3)
  })

  it('prices MiniMax H3-Image and Highspeed from image token rates', () => {
    expect(resolvePrice('minimax', 'MiniMax-H3-Image')).toMatchObject({
      input: 2.3,
      output: 0,
      imageInput: 1.5,
      imageOutput: 3.8,
    })
    expect(resolvePrice('minimax', 'minimax-h3-image-highspeed')).toMatchObject({
      input: 2.3,
      output: 0,
      imageInput: 3,
      imageOutput: 7.6,
    })

    const usage = {
      ...emptyUsage(),
      inputTokens: 100_000,
      imageInputTokens: 200_000,
      imageOutputTokens: 500_000,
      imageCount: 1,
    }
    // Standard: 0.1 * $2.30 + 0.2 * $1.50 + 0.5 * $3.80 = 0.23 + 0.30 + 1.90 = $2.43
    expect(calculateUsageCostForTest('minimax', 'MiniMax-H3-Image', usage)).toBeCloseTo(2.43, 8)
    // Highspeed: 0.1 * $2.30 + 0.2 * $3.00 + 0.5 * $7.60 = 0.23 + 0.60 + 3.80 = $4.63
    expect(calculateUsageCostForTest('minimax', 'MiniMax-H3-Image-Highspeed', usage)).toBeCloseTo(4.63, 8)
  })
})

import { calculateUsageCost as calculateUsageCostForTest } from './pricing'


describe('Grok 4.7 official rates', () => {
  it.each(['grok', 'sub2api'])('applies the 200k input boundary including cached tokens for %s', provider => {
    const usage = { ...emptyUsage(), inputTokens: 199_999, cacheReadTokens: 1, outputTokens: 10 }
    expect(resolveUsagePrice(provider, 'grok-4.7', usage)).toMatchObject({ input: 2, output: 6, cacheRead: 0.5 })
    expect(resolveUsagePrice(provider, 'grok-4.7', { ...usage, cacheReadTokens: 2 })).toMatchObject({ input: 4, output: 12, cacheRead: 1 })
    expect(resolvePrice(provider, 'grok-4.5')).toMatchObject({ cacheRead: 0.3 })
  })

  it.each(['grok', 'sub2api'])(
    'prices Grok 4.7 Fast and Build Fast at $4 / $1 / $12 with a 1.5x >200k context multiplier on %s',
    provider => {
      const short = { ...emptyUsage(), inputTokens: 199_999, cacheReadTokens: 1, outputTokens: 10 }
      const long = { ...short, cacheReadTokens: 2 }
      for (const model of [
        'grok-4.7-fast',
        'grok-4.7-build-fast',
        'grok-4-7-fast',
        'grok-4-7-build-fast',
        'xai/grok-4.7-fast',
        'xai/grok-4.7-build-fast',
      ]) {
        expect(resolveUsagePrice(provider, model, short)).toMatchObject({
          input: 4,
          output: 12,
          cacheWrite: 0,
          cacheRead: 1,
          imageInput: 4,
        })
        expect(resolveUsagePrice(provider, model, long)).toMatchObject({
          input: 6,
          output: 18,
          cacheWrite: 0,
          cacheRead: 1.5,
          imageInput: 6,
        })
      }
    },
  )
})

it('charges Grok 4.7 image input tokens at the same context tier as text', () => {
  const usage = { ...emptyUsage(), inputTokens: 199_999, imageInputTokens: 2 }
  expect(resolveUsagePrice('grok', 'grok-4.7', usage)?.imageInput).toBe(4)
  expect(estimateCost('grok', 'grok-4.7', usage)).toBe(0.800004)
})

it('charges GPT-6 Astra and GPT-6.1 Sol Ultra Fast at 6x', () => {
  const usage = { ...emptyUsage(), inputTokens: 1_000_000, outputTokens: 1_000_000, serviceTier: 'ultrafast' }
  for (const provider of ['openai', 'sub2api']) {
    const solStd = resolveUsagePrice(provider, 'gpt-6.1-sol', { ...usage, serviceTier: undefined })!
    const solUltra = resolveUsagePrice(provider, 'gpt-6.1-sol', usage)!
    expect(solUltra.input).toBeCloseTo(solStd.input * 6, 8)
    expect(solUltra.output).toBeCloseTo(solStd.output * 6, 8)

    const astraStd = resolveUsagePrice(provider, 'gpt-6-astra', { ...usage, serviceTier: undefined })!
    const astraUltra = resolveUsagePrice(provider, 'gpt-6-astra', usage)!
    expect(astraUltra.input).toBeCloseTo(astraStd.input * 6, 8)
    expect(astraUltra.output).toBeCloseTo(astraStd.output * 6, 8)
  }
})

describe('Sub2API v0.2.30-v0.2.31 model pricing', () => {
  it.each(['gemini', 'antigravity', 'sub2api'])('prices gemini-nano-banana-3 on %s with or without models/ prefix', provider => {
    for (const model of ['gemini-nano-banana-3', 'models/gemini-nano-banana-3']) {
      expect(resolvePrice(provider, model)).toMatchObject({
        input: 1.5,
        output: 7.5,
        cacheWrite: 0,
        cacheRead: 0,
        imageInput: 1.5,
        imageOutput: 30,
      })
    }
    const cost = calculateUsageCostForTest(provider, 'gemini-nano-banana-3', {
      ...emptyUsage(),
      inputTokens: 1_000_000,
      outputTokens: 100_000,
      imageInputTokens: 500_000,
      imageOutputTokens: 200_000,
    })
    // 1.0 * 1.5 + 0.1 * 7.5 + 0.5 * 1.5 + 0.2 * 30 = 1.5 + 0.75 + 0.75 + 6.0 = 9.0
    expect(cost).toBeCloseTo(9.0, 8)
  })

  it.each(['zhipu', 'sub2api'])('prices glm-5.4 at the same flagship tier as glm-5.3 on %s', provider => {
    expect(resolvePrice(provider, 'glm-5.4')).toEqual(resolvePrice(provider, 'glm-5.3'))
    expect(resolvePrice(provider, 'glm-5.4')).toMatchObject({
      input: 1.12,
      output: 3.92,
      cacheRead: 0.28,
    })
  })

  it.each(['gemini', 'antigravity', 'sub2api'])('prices Gemini 4 Neon and Gemini Helium with standard and 1.8x priority rates on %s', provider => {
    const priority = { ...emptyUsage(), serviceTier: 'priority' }
    for (const model of ['gemini-4-neon', 'gemini-4-neon-xhigh', 'models/gemini-4-neon', 'gemini-neon']) {
      expect(resolvePrice(provider, model)).toMatchObject({ input: 3, output: 15, cacheWrite: 0, cacheRead: 0.15 })
      const prio = resolveUsagePrice(provider, model, priority)!
      expect(prio.input).toBeCloseTo(5.4, 8)
      expect(prio.output).toBeCloseTo(27, 8)
      expect(prio.cacheRead).toBeCloseTo(0.27, 8)
    }
    for (const model of ['gemini-helium', 'gemini-helium-minimal', 'gemini-helium-xhigh', 'models/gemini-helium', 'gemini-4-helium']) {
      expect(resolvePrice(provider, model)).toMatchObject({ input: 1.5, output: 7.5, cacheWrite: 0, cacheRead: 0.075 })
      const prio = resolveUsagePrice(provider, model, priority)!
      expect(prio.input).toBeCloseTo(2.7, 8)
      expect(prio.output).toBeCloseTo(13.5, 8)
      expect(prio.cacheRead).toBeCloseTo(0.135, 8)
    }
  })

  it.each(['minimax', 'sub2api'])('prices MiniMax-M4, MiniMax-M4-Highspeed, and MiniMax-M3.1-Flash flat across 1M context on %s', provider => {
    const longContext = { ...emptyUsage(), inputTokens: 600_000, outputTokens: 1000 }
    expect(resolveUsagePrice(provider, 'MiniMax-M4', longContext)).toMatchObject({ input: 0.8, output: 3.1, cacheRead: 0.05, cacheWrite: 0 })
    expect(resolveUsagePrice(provider, 'MiniMax-M4-Highspeed', longContext)).toMatchObject({ input: 1.6, output: 6.2, cacheRead: 0.1, cacheWrite: 0 })
    expect(resolveUsagePrice(provider, 'MiniMax-M3.1-Flash', longContext)).toMatchObject({ input: 0.15, output: 0.6, cacheRead: 0.015, cacheWrite: 0 })
  })
})

describe('Gemini Flash-Lite and native grounding', () => {
  it.each(['gemini', 'sub2api', 'antigravity'])('applies 1.8x to the served priority tier on %s', provider => {
    const model = 'models/gemini-3.5-flash-lite'
    const usage = { ...emptyUsage(), inputTokens: 1_000_000, outputTokens: 1_000_000 }
    expect(estimateCost(provider, model, usage)).toBe(2.8)
    expect(estimateCost(provider, model, { ...usage, serviceTier: 'priority' })).toBe(5.04)
    expect(estimateCost(provider, model, { ...emptyUsage(), cacheReadTokens: 1_000_000, serviceTier: 'priority' })).toBe(0.054)
  })
  it('adds search separately from priority and excludes images or other providers', () => {
    const usage = { ...emptyUsage(), geminiSearch: { count: 2, pricePer1k: 14 }, serviceTier: 'priority' }
    expect(estimateCost('gemini', 'gemini-4-neon', usage)).toBe(0.028)
    expect(estimateCost('gemini', 'gemini-4-neon', { ...usage, imageCount: 1 })).toBe(0)
    expect(estimateCost('sub2api', 'gemini-4-neon', usage)).toBe(0)
  })
})

it('prices a Responses tool separately from main text, including zero outputs and token-only mode', () => {
  const price = { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, imageRequest: 0.2, imageOutput: 20 }
  const usage = { ...emptyUsage(), imageTool: true, imageOutputTokens: 10_000, inputTokens: 100_000, imageCount: 2 }
  const cost = (imageBillingMode: 'tokens' | 'both' | 'per_image', count = 2) =>
    calculateUsageCost('openai', 'gpt-6.3-astra', { ...usage, imageBillingMode, imageCount: count }, undefined, price)
  expect(cost('tokens')).toBeCloseTo(0.3)
  expect(cost('per_image')).toBeCloseTo(0.5)
  expect(cost('both')).toBeCloseTo(0.7)
  expect(cost('per_image', 0)).toBeCloseTo(0.1)
  expect(calculateUsageCost('openai', 'gpt-image-2', { ...usage, imageTool: false, imageCount: 0,
    imageBillingMode: 'per_image' }, undefined, price)).toBe(0)
})
