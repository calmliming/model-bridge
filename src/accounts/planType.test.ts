import { describe, expect, it, vi } from 'vitest'

vi.mock('../db/index', () => ({ db: {}, pool: {} }))

import { antigravityPlanType, openAIPlanType } from './manager'

describe('openAIPlanType', () => {
  it('reads the ChatGPT plan claim stored under metadata.openai', () => {
    expect(openAIPlanType('openai', { openai: { planType: 'pro', chatgptAccountId: 'acct' } })).toBe('pro')
    expect(openAIPlanType('openai', { openai: { planType: ' plus ' } })).toBe('plus')
  })

  it('ignores other providers, missing claims and misplaced values', () => {
    expect(openAIPlanType('claude', { openai: { planType: 'pro' } })).toBeNull()
    expect(openAIPlanType('openai', { planType: 'pro' })).toBeNull()
    expect(openAIPlanType('openai', { openai: { planType: '' } })).toBeNull()
    expect(openAIPlanType('openai', null)).toBeNull()
  })
})

describe('antigravityPlanType', () => {
  it('prefers googlePaidTier over googleCurrentTier and maps g1-plus-tier to Plus', () => {
    expect(antigravityPlanType('antigravity', { googleCurrentTier: 'free-tier', googlePaidTier: 'g1-plus-tier' })).toBe('Plus')
    expect(antigravityPlanType('gemini', { googlePaidTier: 'g1-pro-tier' })).toBe('Pro')
    expect(antigravityPlanType('antigravity', { googleCurrentTier: 'free-tier' })).toBe('Free')
    expect(antigravityPlanType('openai', { googlePaidTier: 'g1-plus-tier' })).toBeNull()
  })
})
