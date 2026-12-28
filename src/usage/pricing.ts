import type { UsageData } from '../providers/types'
import { pool } from '../db/index'
import { resolvePricingOverride } from './pricingOverrides'
import { NATIVE_IMAGE_MODELS, isNativeImageModel } from '../providers/openai/imageModels'
import { GPT63_ASTRA, isGpt61SolModel, isGpt61TerraModel, isGpt62AstraModel, isGpt62SolModel, parseGpt63Astra } from '../providers/openai/models'
import { canonicalClaude56, CLAUDE_OPUS_56, CLAUDE_SONNET_56, CLAUDE_FABLE_52, CLAUDE_FABLE_MYTHOS_52 } from '../providers/claude/models'
import { canonicalKimiK31Model, isKimiK31Model, KIMI_K31_PRO, KIMI_K31_PRO_HIGHSPEED } from '../providers/kimi/models'
import {
  canonicalMiniMaxImageModel,
  isMiniMaxImageModel,
  MINIMAX_IMAGE_HIGHSPEED_MODEL,
  MINIMAX_IMAGE_MODEL,
} from '../providers/minimax/images'
import { roundUsd } from '../wallet/money'
import { GRSAI_IMAGE_PRICES, GRSAI_VIDEO_PRICES, GRSAI_MODELS } from '../providers/grsai/models'

/** USD price per 1M tokens, by model tier. */
export interface TierPrice {
  input: number
  output: number
  cacheWrite: number
  /** Anthropic 1h writes. An absent rate uses the regular cache-write price. */
  cacheWrite1h?: number
  /** OpenAI 12h writes. An absent rate uses the regular cache-write price. */
  cacheWrite12h?: number
  cacheRead: number
  /** USD per 1M image-input tokens, for GPT Image edits/variations. */
  imageInput?: number
  /** USD per 1M image-output tokens. */
  imageOutput?: number
  /** USD per 1M cached image-input tokens. */
  imageCacheRead?: number
  /** USD per generated image or per generated video second. */
  imageRequest?: number
  videoSecond480?: number
  videoSecond768?: number
  videoSecond1080?: number
}

// Fixed CNY→USD conversion for providers that only publish CNY list prices.
// Editable in the model_pricing table once an admin updates a row.
const CNY_TO_USD = 0.14

const cny = (yuan: number) => roundUsd(yuan * CNY_TO_USD)

// ---------------------------------------------------------------------------
// Anthropic (Claude) list prices (as of 2026-09-03).
//
// Opus 4.5 cut list prices to 5 / 25; Opus 4.1 (and earlier 4.0 / Claude 3
// Opus) stay on the old 15 / 75. We therefore price Opus per version instead
// of as a single flat tier — otherwise every opus-4-5+ request bills 3× high.
//
// Prompt caching: Anthropic offers two cache durations (5-min at 1.25x write,
// 1-hour at 2x write). We use the 5-min rate (1.25x) as the default, which
// matches most usage patterns. Cache reads are 0.1x input across all models.
// ---------------------------------------------------------------------------
const CLAUDE_OPUS_REDUCED: TierPrice = {
  input: 5,
  output: 25,
  cacheWrite: 6.25,
  cacheRead: 0.5
}
// Claude Opus 5.5 (public 2026-09-22) — first model of the 5.5 family. Same
// capability band as Fable 5.1 at a lower price: 20% under Opus 5 on
// input/output, and cache reads drop from 0.1x to 0.05x input ($0.20/MTok),
// a 60% cut. Cheaper on every axis, so it must NOT inherit CLAUDE_OPUS_REDUCED.
// https://www.anthropic.com/claude-opus-5-5
const CLAUDE_OPUS_55: TierPrice = {
  input: 4,
  output: 20,
  cacheWrite: 5,
  cacheRead: 0.2
}
const CLAUDE_OPUS_LEGACY: TierPrice = {
  input: 15,
  output: 75,
  cacheWrite: 18.75,
  cacheRead: 1.5
}
const CLAUDE_SONNET: TierPrice = {
  input: 3,
  output: 15,
  cacheWrite: 3.75,
  cacheRead: 0.3
}
// Anthropic made Sonnet 5's original $2/$10 introductory rate permanent on
// 2026-08-10. Older Sonnet generations remain on the generic $3/$15 tier.
const CLAUDE_SONNET_5: TierPrice = {
  input: 2,
  output: 10,
  cacheWrite: 2.5,
  cacheRead: 0.2
}
const CLAUDE_HAIKU: TierPrice = {
  input: 1,
  output: 5,
  cacheWrite: 1.25,
  cacheRead: 0.1
}
// Haiku 5.5: prompts above 100K use a uniform 5x step (including caches).
// https://platform.claude.com/docs/en/models/haiku-5-5/overview
const CLAUDE_HAIKU_55: TierPrice = { input: 0.1, output: 0.5, cacheWrite: 0.125, cacheRead: 0.01 }
const HAIKU_55_MODEL = /^claude-haiku-5[-.]5(?:$|-)/i
// Fable 5 (Mythos-class flagship) — Anthropic's most capable widely released
// model, priced above the Opus tier at 10 / 50. Claude Mythos 5 shares the
// same list price. Official pricing confirmed 2026-07-25.
const CLAUDE_FABLE: TierPrice = {
  input: 10,
  output: 50,
  cacheWrite: 12.5,
  cacheRead: 1
}
// Fable/Mythos 5.1 keeps the same base and cache-write prices, while cutting
// cache reads from 0.1x to 0.025x input ($0.25/MTok).
const CLAUDE_FABLE_51: TierPrice = {
  input: 10,
  output: 50,
  cacheWrite: 12.5,
  cacheRead: 0.25
}
// https://platform.claude.com/docs/en/models/fable-5-2/overview
const CLAUDE_FABLE_52_PRICE: TierPrice = {
  input: 8, output: 40, cacheWrite: 10, cacheWrite1h: 16, cacheRead: 0.2,
}
const CLAUDE_PRICE_PROVIDERS = new Set(['claude', 'sub2api', 'antigravity'])
const CLAUDE_56_PRICES = new Map<string, TierPrice>([
  [CLAUDE_OPUS_56, { ...CLAUDE_OPUS_55, cacheWrite1h: 8 }],
  [CLAUDE_SONNET_56, { ...CLAUDE_SONNET_5, cacheRead: 0.1, cacheWrite1h: 4 }],
])

/** True for Opus versions that still bill at the legacy 15/75 rate (4.1 and earlier). */
function isLegacyOpus(model: string): boolean {
  const m = model.toLowerCase()
  // Dash-versioned names: claude-opus-4-1 → [4,1], claude-opus-4-5 → [4,5].
  const v = m.match(/opus-(\d+)-(\d+)/)
  if (v) {
    const major = Number(v[1])
    const minor = Number(v[2])
    return major < 4 || (major === 4 && minor < 5)
  }
  // "claude-3-opus-…" is legacy; a bare/unknown "opus" defaults to current pricing.
  return /3-opus|opus-3/.test(m)
}

function claudePrice(model: string): TierPrice {
  const m = model.toLowerCase()
  if (CLAUDE_FABLE_MYTHOS_52.test(m)) return CLAUDE_FABLE_52_PRICE
  if (m.includes('fable') || m.includes('mythos')) {
    return /(?:fable|mythos)-5(?:-1|\.1)(?:$|-)/.test(m) ? CLAUDE_FABLE_51 : CLAUDE_FABLE
  }
  if (HAIKU_55_MODEL.test(m)) return CLAUDE_HAIKU_55
  if (m.includes('haiku')) return CLAUDE_HAIKU
  // Opus 5.5 must be checked before the generic opus branch below, which would
  // otherwise return the Opus 5 rate (5/25 vs the correct 4/20). isLegacyOpus
  // already excludes 5.5 (major 5 >= 4), so ordering here is purely about the
  // reduced tier.
  if (m.includes('opus') && /opus-5(?:-5|\.5)(?:$|-)/.test(m)) return CLAUDE_OPUS_55
  if (m.includes('opus')) return isLegacyOpus(m) ? CLAUDE_OPUS_LEGACY : CLAUDE_OPUS_REDUCED
  if (m.includes('sonnet-5')) return CLAUDE_SONNET_5
  return CLAUDE_SONNET
}

// ---------------------------------------------------------------------------
// OpenAI (ChatGPT / Codex) list prices, per 1M tokens (as of 2026-07-25).
//
// These feed estimateCost(), which charges the customer's wallet / subscription
// in recordUsage() — so they track the gpt-5.x list prices, not a flat rate.
//
// Note: gpt-5.6 introduced explicit prompt-cache billing at 1.25× input for
// cache writes and 0.1× input for cache reads. Earlier models (5.5, 5.4, 5.1)
// have cacheWrite: 0 (no separate write fee) but support cacheRead discounts.
// ---------------------------------------------------------------------------
const OPENAI_GPT55: TierPrice = {
  input: 5,
  output: 30,
  cacheWrite: 0,
  cacheRead: 0.5
}
const OPENAI_GPT54: TierPrice = {
  input: 2.5,
  output: 15,
  cacheWrite: 0,
  cacheRead: 0.25
}
const OPENAI_CODEX: TierPrice = {
  input: 1.5,
  output: 12,
  cacheWrite: 0,
  cacheRead: 0.15
}
// Codex Spark has its own official card (1.75 / 14 / 0.175), distinct from
// the regular Codex card; keep the check before the generic codex fallback.
const OPENAI_CODEX_SPARK: TierPrice = {
  input: 1.75,
  output: 14,
  cacheWrite: 0,
  cacheRead: 0.175
}
const OPENAI_MINI: TierPrice = {
  input: 0.25,
  output: 2,
  cacheWrite: 0,
  cacheRead: 0.025
}
// gpt-5 / gpt-5.1 base tier; also the fallback for unrecognised gpt-* / o* models.
const OPENAI_GPT5: TierPrice = {
  input: 1.25,
  output: 10,
  cacheWrite: 0,
  cacheRead: 0.125
}
// gpt-5.6 family (public 2026-07-09): Sol flagship, Terra workhorse, Luna
// budget. Sol/Terra carry the same input/output list prices as gpt-5.5 / gpt-5.4
// ("more capability at the same price"); Luna is a new low-cost 1/6 production
// tier. Output is 6× input across all three; cacheRead is the standard 0.1×
// input. gpt-5.6 bills cache writes at 1.25× the input rate (first OpenAI
// tier to charge for cache writes explicitly).
const OPENAI_GPT56_SOL: TierPrice = {
  input: 5,
  output: 30,
  cacheWrite: 6.25,
  cacheWrite12h: 12.5,
  cacheRead: 0.5
}
const OPENAI_GPT56_TERRA: TierPrice = {
  input: 2.5,
  output: 15,
  cacheWrite: 3.125,
  cacheWrite12h: 6.25,
  cacheRead: 0.25
}
const OPENAI_GPT56_LUNA: TierPrice = {
  input: 1,
  output: 6,
  cacheWrite: 1.25,
  cacheWrite12h: 2.5,
  cacheRead: 0.1
}
// gpt-6 Sol/Luna (public 2026-09-16). These are the gpt-5.6 Sol/Luna tiers at
// roughly half the price — and in Luna's case a tenth — rather than a new
// capability tier: Artificial Analysis measured Intelligence/Coding scores
// level with gpt-5.6 while cost per task fell ~50% (Sol) and ~60% (Luna).
// Cached input is 10% of input. Cache writes are 1.25× (30m) or 2.5× (12h).
// Deliberately its own constant so a later gpt-5.6 price change cannot
// silently move gpt-6 billing.
// https://developers.openai.com/api/docs/models/gpt-6-sol
// https://developers.openai.com/api/docs/models/gpt-6-luna
const OPENAI_GPT6_SOL: TierPrice = {
  input: 2,
  output: 10,
  cacheWrite: 2.5,
  cacheWrite12h: 5,
  cacheRead: 0.2
}
const OPENAI_GPT6_LUNA: TierPrice = {
  input: 0.1,
  output: 0.5,
  cacheWrite: 0.125,
  cacheWrite12h: 0.25,
  cacheRead: 0.01
}
// GPT-6.1 Sol (public 2026-09-29). Same input/output as gpt-6 Sol, but cached
// input halves to $0.10. The 30m and 12h write multipliers stay the same.
// https://developers.openai.com/api/docs/models/gpt-6.1-sol
// https://developers.openai.com/api/docs/models/gpt-6.1-terra
const OPENAI_GPT61_TERRA: TierPrice = { input: 1, output: 5, cacheWrite: 1.25, cacheWrite12h: 2.5, cacheRead: 0.05 }
const OPENAI_GPT61_SOL: TierPrice = {
  input: 2,
  output: 10,
  cacheWrite: 2.5,
  cacheWrite12h: 5,
  cacheRead: 0.1
}
// https://developers.openai.com/api/docs/models/gpt-6-astra (2026-09-07).
const OPENAI_ASTRA: TierPrice = {
  input: 10,
  output: 50,
  cacheWrite: 12.5,
  cacheWrite12h: 25,
  cacheRead: 1
}
// https://developers.openai.com/api/docs/models/gpt-6.3-astra
// Responses usage separates image inputs from the other input tokens.
const OPENAI_GPT63_ASTRA: TierPrice = {
  input: 8, imageInput: 8, output: 40, cacheWrite: 10, cacheWrite12h: 20, cacheRead: 0.4
}
// GPT-6.2 Astra & Sol (released 2026-11-17). Astra cuts input/output 20% to
// 8 / 40 with 0.40 cache read; Sol keeps 2 / 10 / 0.10. Ultrafast is 3x
// through 2027-02-28 and 6x from 2027-03-01 (Pacific time).
const OPENAI_GPT62_ASTRA: TierPrice = {
  input: 8,
  output: 40,
  cacheWrite: 10,
  cacheWrite12h: 20,
  cacheRead: 0.4
}
const OPENAI_GPT62_ASTRA_FLEX: TierPrice = {
  input: 5,
  output: 25,
  cacheWrite: 6.25,
  cacheWrite12h: 12.5,
  cacheRead: 0.5
}
const OPENAI_GPT62_SOL: TierPrice = {
  input: 2,
  output: 10,
  cacheWrite: 2.5,
  cacheWrite12h: 5,
  cacheRead: 0.1
}
const OPENAI_ULTRAFAST_STANDARD_AT = Date.parse('2027-03-01T00:00:00-08:00')
// Official Image 2.5/2.6 model cards, checked 2026-11-05. Independent of Image 2.
const OPENAI_IMAGE_25: TierPrice = {
  input: 5,
  output: 0,
  cacheWrite: 0,
  cacheRead: 1.25,
  imageInput: 8,
  imageCacheRead: 2,
  imageOutput: 30
}
const OPENAI_IMAGE_2: TierPrice = {
  input: 5,
  output: 10,
  cacheWrite: 0,
  cacheRead: 1.25,
  imageInput: 8,
  imageOutput: 30
}
const OPENAI_IMAGE_15: TierPrice = {
  input: 5,
  output: 10,
  cacheWrite: 0,
  cacheRead: 1.25,
  imageInput: 8,
  imageOutput: 32
}
const OPENAI_IMAGE_1: TierPrice = {
  input: 5,
  output: 0,
  cacheWrite: 0,
  cacheRead: 1.25,
  imageInput: 10,
  imageOutput: 40
}
const OPENAI_IMAGE_MINI: TierPrice = {
  input: 2,
  output: 0,
  cacheWrite: 0,
  cacheRead: 0.2,
  imageInput: 2.5,
  imageOutput: 8
}

function openaiPrice(model: string): TierPrice {
  if (parseGpt63Astra(model)) return OPENAI_GPT63_ASTRA
  if (isGpt62AstraModel(model)) return OPENAI_GPT62_ASTRA
  if (isGpt62SolModel(model) || /^gpt-6[.-]2(?:$|-)/i.test(model.trim())) return OPENAI_GPT62_SOL
  if (/^gpt-6-astra(?:$|-)/i.test(model)) return OPENAI_ASTRA
  // "gpt-6.1-sol" misses the gpt-6 branch below ("." after the 6), and the
  // dashed "gpt-6-1-sol" would hit it and bill the older cache-read rate.
  if (isGpt61TerraModel(model)) return OPENAI_GPT61_TERRA
  if (isGpt61SolModel(model)) return OPENAI_GPT61_SOL
  // gpt-6 Sol/Luna must be matched before the gpt-5.6 branch below: their ids
  // contain neither "5.6" nor "5-6", so without this they would fall all the
  // way through to the generic OPENAI_GPT5 tier and under-bill every request
  // (base input is 1.25 — under Sol's 2 and over Luna's 0.1, i.e. wrong either
  // way). A bare/unknown gpt-6 (excluding Astra, handled above) also resolves
  // to the flagship, mirroring how a bare "gpt-5.6" resolves to Sol.
  if (/^gpt-6(?:$|-)/i.test(model)) {
    const g6 = model.toLowerCase()
    if (g6.includes('luna')) return OPENAI_GPT6_LUNA
    return OPENAI_GPT6_SOL
  }
  const m = model.toLowerCase()
  if (isNativeImageModel(m)) return OPENAI_IMAGE_25
  if (m.startsWith('gpt-image-2')) return OPENAI_IMAGE_2
  if (m.startsWith('gpt-image-1.5')) return OPENAI_IMAGE_15
  if (m.startsWith('gpt-image-1-mini')) return OPENAI_IMAGE_MINI
  if (m.startsWith('gpt-image-1')) return OPENAI_IMAGE_1
  if (m.includes('codex-spark')) return OPENAI_CODEX_SPARK
  if (m.includes('codex')) return OPENAI_CODEX
  if (m.includes('mini') || m.includes('nano')) return OPENAI_MINI
  // gpt-5.6 family: luna (budget) / terra (workhorse) / sol (flagship, and the
  // default for a bare "gpt-5.6"). Checked before the 5.5/5.4 tiers below.
  if (m.includes('5.6') || m.includes('5-6')) {
    if (m.includes('luna')) return OPENAI_GPT56_LUNA
    if (m.includes('terra')) return OPENAI_GPT56_TERRA
    return OPENAI_GPT56_SOL
  }
  if (m.includes('5.5') || m.includes('5-5')) return OPENAI_GPT55
  if (m.includes('5.4') || m.includes('5-4')) return OPENAI_GPT54
  return OPENAI_GPT5
}

// ---------------------------------------------------------------------------
// Gemini list prices, per 1M tokens (verified against the live Google pricing
// page on 2026-09-03). Gemini 3.8/3.7/3.6 Flash share introductory pricing
// through 2026-12-31, then move to the published standard rate.
// ---------------------------------------------------------------------------
const GEMINI_3_FLASH: TierPrice = { input: 0.5, output: 3, cacheWrite: 0, cacheRead: 0.05 }
const GEMINI_31_PRO: TierPrice = {
  input: 2,
  output: 12,
  cacheWrite: 0,
  cacheRead: 0.2
}
const GEMINI_FRONTIER_FLASH_PROMO: TierPrice = {
  input: 0.75,
  output: 3.75,
  cacheWrite: 0,
  cacheRead: 0.075
}
const GEMINI_FRONTIER_FLASH_STANDARD: TierPrice = {
  input: 1.5,
  output: 7.5,
  cacheWrite: 0,
  cacheRead: 0.15
}
const GEMINI_FRONTIER_FLASH_STANDARD_AT = Date.parse('2027-01-01T00:00:00Z')
// Argon and Carbon Cyber have no introductory discount. Thinking variants share the base rate.
const GEMINI_ARGON_PROMO: TierPrice = { input: 2, output: 10, cacheWrite: 0, cacheRead: 0.1 }
const GEMINI_ARGON_STANDARD: TierPrice = { input: 4, output: 20, cacheWrite: 0, cacheRead: 0.2 }
const GEMINI_ARGON_STANDARD_AT = Date.parse('2026-12-01T00:00:00Z')
const GEMINI_4_MODEL = /^gemini-4-(?:argon|carbon)(?:$|-)/i
const GEMINI_4_CYBER_MODEL = /^gemini-4-(?:argon|carbon)-cyber-permissive(?:$|-)/i
const GEMINI_NEON: TierPrice = { input: 3, output: 15, cacheWrite: 0, cacheRead: 0.15 }
const NEON_MODEL = /^gemini-(?:4-)?neon(?:$|-)/i
const GEMINI_HYDROGEN: TierPrice = { input: 1.5, output: 7.5, cacheWrite: 0, cacheRead: 0.075 }
const HYDROGEN_MODEL = /^gemini-4-hydrogen(?:$|-)/i
const GEMINI_HELIUM: TierPrice = { input: 1.5, output: 7.5, cacheWrite: 0, cacheRead: 0.075 }
const HELIUM_MODEL = /^gemini-(?:4-)?helium(?:$|-)/i
const GEMINI_35_FLASH: TierPrice = {
  input: 1.5,
  output: 9,
  cacheWrite: 0,
  cacheRead: 0.15
}
const GEMINI_TIER_SUFFIX = /-(?:minimal|low|medium|high|xhigh|max|tiered)$/i
const FLASH_LITE_35_MODEL = /^gemini-3\.5-flash-lite(?:$|-(?:minimal|low|medium|high|xhigh|max|tiered)$)/i
function usesGeminiPriorityRates(model: string): boolean {
  return FLASH_LITE_35_MODEL.test(model) || GEMINI_4_MODEL.test(model) || NEON_MODEL.test(model) ||
    HYDROGEN_MODEL.test(model) || HELIUM_MODEL.test(model)
}
const GEMINI_35_FLASH_LITE: TierPrice = {
  input: 0.3,
  output: 2.5,
  cacheWrite: 0,
  cacheRead: 0.03
}
const GEMINI_25_PRO: TierPrice = {
  input: 1.25,
  output: 10,
  cacheWrite: 0,
  cacheRead: 0.125
}
const GEMINI_25_FLASH: TierPrice = {
  input: 0.3,
  output: 2.5,
  cacheWrite: 0,
  cacheRead: 0.03
}
const GEMINI_STALE_PRO: TierPrice = {
  input: 1.25,
  output: 10,
  cacheWrite: 0,
  cacheRead: 0.31
}
const GEMINI_STALE_FLASH: TierPrice = {
  input: 0.3,
  output: 2.5,
  cacheWrite: 0,
  cacheRead: 0.075
}

export function isGeminiImageModel(model: string): boolean {
  const normalized = model.trim().replace(/^models\//i, '')
  return /^gemini-(?:2\.5-flash|3(?:\.1)?-(?:pro|flash(?:-lite)?))-image/i.test(normalized) ||
    /^gemini-nano-banana-3(?:$|-)/i.test(normalized)
}
function geminiImagePrice(model: string): TierPrice {
  const normalized = model.trim().replace(/^models\//i, '')
  if (/^gemini-nano-banana-3(?:$|-)/i.test(normalized)) {
    return { input: 1.5, output: 7.5, cacheWrite: 0, cacheRead: 0, imageInput: 1.5, imageOutput: 30 }
  }
  const lite = /flash-lite-image/i.test(normalized), pro = /pro-image/i.test(normalized)
  const input = lite ? 0.25 : pro ? 2 : 0.5
  return { input, output: lite ? 1.5 : pro ? 12 : 3, cacheWrite: 0, cacheRead: 0, imageInput: input, imageOutput: lite ? 30 : pro ? 120 : 60 }
}
function geminiPrice(model: string, atMs: number): TierPrice {
  if (isGeminiImageModel(model)) return geminiImagePrice(model)
  const m = model.trim().toLowerCase().replace(/^models\//, '')
  if (NEON_MODEL.test(m)) return GEMINI_NEON
  if (HELIUM_MODEL.test(m)) return GEMINI_HELIUM
  if (HYDROGEN_MODEL.test(m)) return GEMINI_HYDROGEN
  if (GEMINI_4_MODEL.test(m)) {
    return GEMINI_4_CYBER_MODEL.test(m) || atMs >= GEMINI_ARGON_STANDARD_AT
      ? GEMINI_ARGON_STANDARD : GEMINI_ARGON_PROMO
  }
  if (/^gemini-3-flash(?:$|-)/.test(m)) return GEMINI_3_FLASH
  if (m.includes('2.5-pro')) return GEMINI_25_PRO
  if (m.includes('2.5-flash')) return GEMINI_25_FLASH
  if (m.includes('3.5-flash-lite')) return GEMINI_35_FLASH_LITE
  if (m.includes('3.5-flash')) return GEMINI_35_FLASH
  if (m.includes('flash')) {
    return atMs < GEMINI_FRONTIER_FLASH_STANDARD_AT ? GEMINI_FRONTIER_FLASH_PROMO : GEMINI_FRONTIER_FLASH_STANDARD
  }
  return GEMINI_31_PRO
}

// DeepSeek USD list prices per 1M tokens, including the 2026-09-10 Flash
// reduction. V4 Pro remains available at its own prices after 2026-09-14;
// DeepSeek canceled the announced retirement. Peak windows are 01:00-04:00 and
// 06:00-10:00 UTC on weekdays only; Beijing Saturday/Sunday is always
// off-peak. There is no separate cache-write fee.
type DeepseekTier = 'flash' | 'pro'
type DeepseekPricePeriod = 'pre-schedule' | 'off-peak' | 'peak'

// The upstream pricing note dates the change to 2026-08-23 in Beijing. Keep
// the instant explicit so historical usage rows continue to use the rate that
// was active when they were recorded.
const DEEPSEEK_SCHEDULE_EFFECTIVE_AT = Date.parse('2026-08-23T00:00:00+08:00')
// Historical cutoff assumption: the current public changelog gives only the
// release date. Keep the noon boundary explicit for later reconciliation.
const DEEPSEEK_V41_FLASH_EFFECTIVE_AT = Date.parse('2026-09-10T12:00:00+08:00')
const BEIJING_OFFSET_MS = 8 * 60 * 60_000
const DEEPSEEK_PEAK_WINDOWS_UTC: ReadonlyArray<readonly [number, number]> = [
  [1, 4],
  [6, 10]
]

const DEEPSEEK_PRE_SCHEDULE_TIERS: Record<DeepseekTier, TierPrice> = {
  flash: { input: cny(1), output: cny(2), cacheWrite: 0, cacheRead: cny(0.02) },
  pro: { input: 0.435, output: 0.87, cacheWrite: 0, cacheRead: 0.003625 }
}
const DEEPSEEK_STALE_PRO_PRICE: TierPrice = {
  input: 0.42,
  output: 0.84,
  cacheWrite: 0,
  cacheRead: 0.0035
}

const DEEPSEEK_SCHEDULED_TIERS: Record<Exclude<DeepseekPricePeriod, 'pre-schedule'>, Record<DeepseekTier, TierPrice>> = {
  'off-peak': {
    flash: { input: 0.22, output: 0.66, cacheWrite: 0, cacheRead: 0.007 },
    pro: { input: 0.66, output: 1.98, cacheWrite: 0, cacheRead: 0.022 }
  },
  peak: {
    flash: { input: 0.44, output: 1.32, cacheWrite: 0, cacheRead: 0.014 },
    pro: { input: 1.32, output: 3.96, cacheWrite: 0, cacheRead: 0.044 }
  }
}

// https://api-docs.deepseek.com/quick_start/pricing/ — official USD prices,
// not a conversion of the separately published CNY prices.
const DEEPSEEK_V41_FLASH_PRICES = {
  'off-peak': { input: 0.15, output: 0.6, cacheWrite: 0, cacheRead: 0.003 },
  peak: { input: 0.3, output: 1.2, cacheWrite: 0, cacheRead: 0.006 }
} satisfies Record<'off-peak' | 'peak', TierPrice>

function deepseekTier(model: string): DeepseekTier {
  const m = model.toLowerCase()
  // deepseek-flash, temporary V4 names, and legacy chat / reasoner aliases.
  if (m.includes('flash') || m.includes('chat') || m.includes('reasoner')) return 'flash'
  // deepseek-v4-pro
  return 'pro'
}

function deepseekPricePeriod(atMs: number): DeepseekPricePeriod {
  if (atMs < DEEPSEEK_SCHEDULE_EFFECTIVE_AT) return 'pre-schedule'
  // DeepSeek defines weekends by Beijing calendar day, not UTC day. A fixed
  // offset is correct here because China has no daylight-saving transitions.
  const beijingDay = new Date(atMs + BEIJING_OFFSET_MS).getUTCDay()
  if (beijingDay === 0 || beijingDay === 6) return 'off-peak'
  const hour = new Date(atMs).getUTCHours()
  return DEEPSEEK_PEAK_WINDOWS_UTC.some(([start, end]) => hour >= start && hour < end) ? 'peak' : 'off-peak'
}

function deepseekPrice(model: string, atMs: number): TierPrice {
  const tier = deepseekTier(model)
  const period = deepseekPricePeriod(atMs)
  if (period !== 'pre-schedule' && tier === 'flash' && atMs >= DEEPSEEK_V41_FLASH_EFFECTIVE_AT)
    return DEEPSEEK_V41_FLASH_PRICES[period]
  return period === 'pre-schedule' ? DEEPSEEK_PRE_SCHEDULE_TIERS[tier] : DEEPSEEK_SCHEDULED_TIERS[period][tier]
}

// Xiaomi MiMo overseas list prices (per 1M tokens). MiMo has no separate
// cache-write fee — cacheWrite is 0; cacheRead is the published cached-input
// price. These tiers cover the V2.6 Pro and Flash models.
// Pro UltraSpeed is the same Pro weights on a faster lane at 10× the Pro price.
const XIAOMI_TIERS: Record<'standard' | 'pro' | 'ultraspeed', TierPrice> = {
  standard: { input: 0.14, output: 0.28, cacheWrite: 0, cacheRead: 0.0028 },
  pro: { input: 0.435, output: 0.87, cacheWrite: 0, cacheRead: 0.0036 },
  ultraspeed: { input: 4.35, output: 8.7, cacheWrite: 0, cacheRead: 0.036 }
}

function xiaomiTier(model: string): keyof typeof XIAOMI_TIERS {
  // mimo-v2.6-pro-ultraspeed → ultraspeed (must precede the plain "pro" test);
  // mimo-v2.6-pro → pro; flash / omni → standard
  const m = model.toLowerCase()
  if (m.includes('ultraspeed')) return 'ultraspeed'
  return m.includes('pro') ? 'pro' : 'standard'
}

// Zhipu GLM list prices (per 1M tokens), quoted in CNY on the BigModel pricing
// page and converted to USD. GLM has no separate cache-write fee — cacheWrite
// is 0; cacheRead is the cache-hit input price. GLM-5.3 is the current 1M
// flagship; GLM-5.3-Flash is the low-cost native-multimodal tier and
// GLM-5.3-FlashX (2026-09-18) the same weights served at up to 200 tokens/s
// for ¥2 / ¥7 (cache-hit ¥0.57). Older tiers remain available for callers that
// explicitly request their model IDs.
const ZHIPU_TIERS: Record<'balanced' | 'legacy' | 'turbo' | 'flash53' | 'flashx53' | 'flagship', TierPrice> = {
  balanced: {
    input: cny(2),
    output: cny(8),
    cacheWrite: 0,
    cacheRead: cny(0.4)
  },
  legacy: {
    input: cny(6),
    output: cny(24),
    cacheWrite: 0,
    cacheRead: cny(1.5)
  },
  turbo: { input: cny(5), output: cny(22), cacheWrite: 0, cacheRead: cny(1.2) },
  flash53: {
    input: cny(0.8),
    output: cny(2.8),
    cacheWrite: 0,
    cacheRead: cny(0.23)
  },
  flashx53: { input: cny(2), output: cny(7), cacheWrite: 0, cacheRead: cny(0.57) },
  flagship: {
    input: cny(8),
    output: cny(28),
    cacheWrite: 0,
    cacheRead: cny(2)
  }
}

// Exact cards: Flash is free, but FlashX and the base model are both paid.
const GLM_EXACT_PRICES = new Map<string, TierPrice>([
  ['glm-4.5v', { input: 0.6, output: 1.8, cacheRead: 0.11, cacheWrite: 0 }],
  ['glm-4.6v', { input: 0.3, output: 0.9, cacheRead: 0.05, cacheWrite: 0 }],
  ['glm-4.6v-flash', { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }],
  ['glm-4.6v-flashx', { input: 0.04, output: 0.4, cacheRead: 0.004, cacheWrite: 0 }],
  ['glm-4.5-airx', { input: 1.1, output: 4.5, cacheRead: 0.22, cacheWrite: 0 }],
  ['glm-4-32b-0414-128k', { input: 0.1, output: 0.1, cacheRead: 0, cacheWrite: 0 }],
  ['glm-5.3-flashx-legal', ZHIPU_TIERS.flashx53],
])

function zhipuTier(model: string): keyof typeof ZHIPU_TIERS {
  const m = model.toLowerCase()
  if (m.includes('5.4')) return 'flagship'
  if (m.includes('5.3-flashx')) return 'flashx53'
  if (m.includes('5.3-flash')) return 'flash53'
  if (m.includes('5.3') || m.includes('5.2')) return 'flagship'
  if (m.includes('5-turbo') || m.includes('5v-turbo')) return 'turbo'
  if (m.includes('4.7')) return 'balanced'
  return 'legacy'
}

// Qwen (通义千问 / 阿里百炼) list prices (per 1M tokens), quoted in CNY on the
// Bailian pricing page and converted to USD. Qwen4-Max (2026-11) is ¥10 / ¥30
// with explicit/implicit cache read ¥0.5 and 5m/1h explicit cache writes at
// ¥12.5 / ¥20. Qwen 3.8 Max stays on ¥12 / ¥36 (¥1.5 cache-hit).
const QWEN_TIERS: Record<'max4' | 'max38' | 'plus37' | 'flash38' | 'flash37' | 'legacyCoder' | 'legacyMax' | 'legacyPlus', TierPrice> = {
  max4: {
    input: cny(10),
    output: cny(30),
    cacheWrite: cny(12.5),
    cacheWrite1h: cny(20),
    cacheRead: cny(0.5)
  },
  max38: {
    input: cny(12),
    output: cny(36),
    cacheWrite: 0,
    cacheRead: cny(1.5)
  },
  plus37: { input: cny(2), output: cny(8), cacheWrite: 0, cacheRead: cny(0.4) },
  flash38: { input: cny(0.8), output: cny(2.7), cacheWrite: 0, cacheRead: cny(0.1) },
  flash37: {
    input: cny(0.2),
    output: cny(0.8),
    cacheWrite: 0,
    cacheRead: cny(0.04)
  },
  legacyCoder: {
    input: cny(7.34),
    output: cny(36.7),
    cacheWrite: 0,
    cacheRead: cny(1.47)
  },
  legacyMax: {
    input: cny(2.4),
    output: cny(9.6),
    cacheWrite: 0,
    cacheRead: cny(0.48)
  },
  legacyPlus: {
    input: cny(0.8),
    output: cny(2),
    cacheWrite: 0,
    cacheRead: cny(0.16)
  }
}

function qwenTier(model: string): keyof typeof QWEN_TIERS {
  const m = model.toLowerCase()
  if (m.includes('coder')) return 'legacyCoder'
  if (m === 'qwen-max' || m.startsWith('qwen-max-')) return 'legacyMax'
  if (m === 'qwen-plus' || m.startsWith('qwen-plus-')) return 'legacyPlus'
  if (/qwen4[.-]max/.test(m)) return 'max4'
  if (/qwen3[.-]8-flash/.test(m)) return 'flash38'
  if (m.includes('flash')) return 'flash37'
  if (m.includes('plus')) return 'plus37'
  return 'max38'
}

// Kimi (月之暗面 / Moonshot) list prices (per 1M tokens), quoted in CNY on the
// platform.kimi.com prices converted to USD. The K3 family separates billed
// cache writes from uncached input. 5m writes cost the input rate, 1h writes
// cost twice that, and K2 does not report billable cache writes.
const KIMI_TIERS: Record<'k31' | 'k31Highspeed' | 'k3' | 'k2' | 'k2Highspeed', TierPrice> = {
  k31: { input: cny(13), output: cny(68), cacheWrite: cny(13), cacheWrite1h: cny(26), cacheRead: cny(1.3) },
  k31Highspeed: { input: cny(26), output: cny(136), cacheWrite: cny(26), cacheWrite1h: cny(52), cacheRead: cny(1.3) },
  k3: { input: cny(20), output: cny(100), cacheWrite: cny(20), cacheWrite1h: cny(40), cacheRead: cny(2) },
  k2: { input: cny(6.5), output: cny(27), cacheWrite: 0, cacheRead: cny(1.3) },
  k2Highspeed: { input: cny(13), output: cny(54), cacheWrite: 0, cacheRead: cny(2.6) }
}

// Sub2API bills these models using the international USD table. Keep the
// domestic Moonshot channel and its existing admin-edited cards independent.
const SUB2API_KIMI_PRICES = new Map<string, TierPrice>([
  [KIMI_K31_PRO, { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2, cacheWrite1h: 4 }],
  [KIMI_K31_PRO_HIGHSPEED, { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 4, cacheWrite1h: 8 }],
  ['kimi-k3', { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3, cacheWrite1h: 6 }],
  ['kimi-k2.7-code', { input: 0.95, output: 4, cacheRead: 0.19, cacheWrite: 0 }],
  ['kimi-k2.7-code-highspeed', { input: 1.9, output: 8, cacheRead: 0.38, cacheWrite: 0 }],
  ['kimi-k2.6', { input: 0.95, output: 4, cacheRead: 0.16, cacheWrite: 0 }],
])

function kimiTier(model: string): keyof typeof KIMI_TIERS {
  // kimi-k3 (incl. the kimi-k3[1m] 1M-context form) → flagship; the k2
  // highspeed lane → its own tier; everything else (kimi-k2.x, moonshot-v1-*)
  // → the cheaper k2 tier.
  const k31 = canonicalKimiK31Model(model)
  if (k31 === KIMI_K31_PRO) return 'k31'
  if (k31 === KIMI_K31_PRO_HIGHSPEED) return 'k31Highspeed'
  const m = model.toLowerCase()
  if (m.includes('k3')) return 'k3'
  return m.includes('highspeed') ? 'k2Highspeed' : 'k2'
}

// xAI (Grok) list prices per 1M tokens. No separate cache-write fee —
// cacheWrite is 0; cacheRead is the cached-input rate.
// https://docs.x.ai/developers/models/grok-4.7 (2026-09-26).
const GROK_47_FAST_MODEL = /^(?:xai\/)?grok-4[.-]7-(?:build-)?fast(?:$|-)/i
const GROK_47_MODEL = /^(?:xai\/)?grok-4[.-]7(?:$|-)/i
const GROK_47: TierPrice = { input: 2, output: 6, cacheWrite: 0, cacheRead: 0.5, imageInput: 2 }
const GROK_47_FAST: TierPrice = { input: 4, output: 12, cacheWrite: 0, cacheRead: 1, imageInput: 4 }
const GROK_46: TierPrice = {
  input: 2,
  output: 6,
  cacheWrite: 0,
  cacheRead: 0.5
}
const GROK_45: TierPrice = {
  input: 2,
  output: 6,
  cacheWrite: 0,
  cacheRead: 0.3
}
const GROK_43: TierPrice = {
  input: 1.25,
  output: 2.5,
  cacheWrite: 0,
  cacheRead: 0.2
}
const GROK_BUILD: TierPrice = {
  input: 1,
  output: 2,
  cacheWrite: 0,
  cacheRead: 0.2
}

function grokPrice(model: string): TierPrice {
  const m = model.toLowerCase()
  if (GROK_47_FAST_MODEL.test(m)) return GROK_47_FAST
  if (GROK_47_MODEL.test(m)) return GROK_47
  if (m.includes('build') || m.includes('code')) return GROK_BUILD
  if (m.includes('4.3') || m.includes('4-3')) return GROK_43
  if (m.includes('4.6') || m.includes('4-6')) return GROK_46
  // grok-4.5 flagship, and the default for a bare "grok".
  return GROK_45
}

// MiniMax public USD prices, verified against official paygo tables.
const MINIMAX_M4_MODEL = 'minimax-m4'
const MINIMAX_M4_PRICE: TierPrice = { input: 0.8, output: 3.1, cacheRead: 0.05, cacheWrite: 0 }
const MINIMAX_M4_HIGHSPEED_MODEL = 'minimax-m4-highspeed'
const MINIMAX_M4_HIGHSPEED_PRICE: TierPrice = { input: 1.6, output: 6.2, cacheRead: 0.1, cacheWrite: 0 }
const MINIMAX_M31_FLASH_MODEL = 'minimax-m3.1-flash'
const MINIMAX_M31_FLASH_PRICE: TierPrice = { input: 0.15, output: 0.6, cacheRead: 0.015, cacheWrite: 0 }
const MINIMAX_CANONICAL_MODELS = new Set([MINIMAX_M4_MODEL, MINIMAX_M4_HIGHSPEED_MODEL, MINIMAX_M31_FLASH_MODEL])

function normalizeMiniMaxId(model: string): string {
  return model.trim().toLowerCase().split('/').at(-1) ?? ''
}

function isMiniMaxM4(model: string): boolean {
  return normalizeMiniMaxId(model) === MINIMAX_M4_MODEL
}

function isMiniMaxM4Highspeed(model: string): boolean {
  return normalizeMiniMaxId(model) === MINIMAX_M4_HIGHSPEED_MODEL
}

function isMiniMaxM31Flash(model: string): boolean {
  return normalizeMiniMaxId(model) === MINIMAX_M31_FLASH_MODEL
}

function isMiniMaxDedicatedTextModel(model: string): boolean {
  return MINIMAX_CANONICAL_MODELS.has(normalizeMiniMaxId(model))
}

// H3-Image (2026-11) bills text input, image input and image output tokens.
const MINIMAX_H3_IMAGE: TierPrice = {
  input: 2.3,
  output: 0,
  cacheWrite: 0,
  cacheRead: 0,
  imageInput: 1.5,
  imageOutput: 3.8,
}
const MINIMAX_H3_IMAGE_HIGHSPEED: TierPrice = {
  input: 2.3,
  output: 0,
  cacheWrite: 0,
  cacheRead: 0,
  imageInput: 3,
  imageOutput: 7.6,
}

function minimaxPrice(model: string): TierPrice {
  if (isMiniMaxM4Highspeed(model)) return MINIMAX_M4_HIGHSPEED_PRICE
  if (isMiniMaxM4(model)) return MINIMAX_M4_PRICE
  if (isMiniMaxM31Flash(model)) return MINIMAX_M31_FLASH_PRICE
  const m = model.toLowerCase()
  if (isMiniMaxImageModel(m)) {
    return m.includes('highspeed') ? MINIMAX_H3_IMAGE_HIGHSPEED : MINIMAX_H3_IMAGE
  }
  const highspeed = m.endsWith('-highspeed')
  return {
    input: highspeed ? 0.6 : 0.3,
    output: highspeed ? 2.4 : 1.2,
    cacheRead: /^minimax-m(?:3|2\.7)(?:$|-)/.test(m) ? 0.06 : 0.03,
    // M3 has automatic read caching and no separately listed cache-write fee.
    cacheWrite: /^minimax-m3(?:$|-)/.test(m) ? 0 : 0.375
  }
}

function sub2apiPrice(model: string, atMs: number): TierPrice {
  const m = model.toLowerCase()
  const bare = m.startsWith('models/') ? m.slice(7) : m
  if (m.startsWith('claude-')) return claudePrice(model)
  if (m.startsWith('gpt-') || m.startsWith('o1') || m.startsWith('o3') || parseGpt63Astra(m)) return openaiPrice(model)
  if (bare.startsWith('gemini-')) return geminiPrice(model, atMs)
  if (m.startsWith('deepseek-')) return deepseekPrice(model, atMs)
  if (m.startsWith('mimo-')) return XIAOMI_TIERS[xiaomiTier(model)]
  if (m.startsWith('glm-')) return ZHIPU_TIERS[zhipuTier(model)]
  if (m.startsWith('qwen')) return QWEN_TIERS[qwenTier(model)]
  // Sub2API v0.1.182 accepts Kimi Code's bare Composite aliases. They are
  // still K3-tier requests and must not fall through to the Claude default
  // price when the relay preserves the original model name for auditing.
  if (m.startsWith('kimi') || m.startsWith('moonshot')) return KIMI_TIERS[kimiTier(m)]
  if (m.startsWith('minimax-') || isMiniMaxDedicatedTextModel(model)) return minimaxPrice(model)
  if (m.startsWith('grok') || m.startsWith('xai/grok')) return grokPrice(model)
  return CLAUDE_SONNET
}

/** Returns the built-in fallback price for a (provider, model) pair. */
function builtinPrice(provider: string, model: string, atMs: number): TierPrice | null {
  if (provider === 'grsai') {
    if (!GRSAI_MODELS.includes(model)) return null
    return { input: 0, output: 0, cacheWrite: 0, cacheRead: 0,
      ...(model === 'minimax-h3' ? { videoSecond480: GRSAI_VIDEO_PRICES['480p'], videoSecond768: GRSAI_VIDEO_PRICES['768p'], videoSecond1080: GRSAI_VIDEO_PRICES['1080p'] }
        : { imageRequest: GRSAI_IMAGE_PRICES[model] }) }
  }
  if (provider === 'claude') return claudePrice(model)
  if (provider === 'openai') return openaiPrice(model)
  if (provider === 'gemini') return geminiPrice(model, atMs)
  if (provider === 'antigravity') return model.toLowerCase().startsWith('claude-') ? claudePrice(model) : geminiPrice(model, atMs)
  if (provider === 'deepseek') return deepseekPrice(model, atMs)
  if (provider === 'xiaomi') return XIAOMI_TIERS[xiaomiTier(model)]
  if (provider === 'zhipu') return ZHIPU_TIERS[zhipuTier(model)]
  if (provider === 'qwen') return QWEN_TIERS[qwenTier(model)]
  if (provider === 'kimi') return KIMI_TIERS[kimiTier(model)]
  if (provider === 'minimax') return minimaxPrice(model)
  if (provider === 'grok') return grokPrice(model)
  if (provider === 'sub2api') return sub2apiPrice(model, atMs)
  return null
}

/**
 * Seed rows that initPricing() inserts into model_pricing on first boot.
 * Existing rows are never overwritten — admins can edit prices freely.
 *
 * Each discoverable model name (see modelDiscovery.DEFAULT_MODELS) gets an
 * exact row so resolvePrice()'s exact match wins; the generic tier rows
 * ("opus", "gpt", "flash", …) cover any other version a client sends.
 */
interface SeedRow {
  provider: string
  model: string
  price: TierPrice
}

// Resolve these cards before bidirectional substring matching, even on
// installations that have not yet seeded the current version's prices.
function dedicatedCard(provider: string, model: string): SeedRow | null {
  const claude = CLAUDE_PRICE_PROVIDERS.has(provider) && canonicalClaude56(model)
  if (claude) return { provider, model: claude, price: CLAUDE_56_PRICES.get(claude)! }
  if (provider !== 'sub2api' && provider !== 'zhipu') return null
  const segment = model.slice(model.lastIndexOf('/') + 1).trim().toLowerCase()
  const glm = GLM_EXACT_PRICES.get(segment)
  if (glm) return { provider, model: segment, price: glm }
  if (provider === 'zhipu') return null
  let id = canonicalKimiK31Model(segment) ?? segment
  if (id === 'k3' || id === 'k3-256k' || id === 'kimi-k3[1m]') id = 'kimi-k3'
  if (id === 'kimi-for-coding') id = 'kimi-k2.6'
  if (id === 'kimi-for-coding-highspeed') id = 'kimi-k2.7-code-highspeed'
  const price = SUB2API_KIMI_PRICES.get(id)
  return price ? { provider, model: id, price } : null
}

const SEED_ROWS: SeedRow[] = [
  ...[...CLAUDE_PRICE_PROVIDERS].flatMap(provider => Array.from(CLAUDE_56_PRICES, ([model, price]) => ({ provider, model, price }))),
  ...['zhipu', 'sub2api'].flatMap(provider => Array.from(GLM_EXACT_PRICES, ([model, price]) => ({ provider, model, price }))),
  ...['gemini-3.1-flash-lite-image', 'gemini-3.1-flash-image-preview', 'gemini-3-pro-image-preview', 'gemini-nano-banana-3'].map(model => ({ provider: 'gemini', model, price: geminiImagePrice(model) })),
  ...GRSAI_MODELS.map(model => ({ provider: 'grsai', model, price: builtinPrice('grsai', model, Date.now())! })),
  // Claude — generic tiers + the legacy Opus 4.1 exception.
  { provider: 'claude', model: 'opus', price: CLAUDE_OPUS_REDUCED },
  // Exact rows for the discoverable Opus models. Without them they rely on the
  // generic "opus" row through resolvePrice's substring pass, which matches
  // bidirectionally and prefers the longest key — so the more specific
  // "claude-opus-5-5" row would capture a plain "claude-opus-5" request and
  // under-bill it 5 → 4. An exact row wins before that pass runs.
  { provider: 'claude', model: 'claude-opus-5', price: CLAUDE_OPUS_REDUCED },
  { provider: 'claude', model: 'claude-opus-4-8', price: CLAUDE_OPUS_REDUCED },
  { provider: 'claude', model: 'claude-opus-5-5', price: CLAUDE_OPUS_55 },
  { provider: 'claude', model: 'claude-opus-4-1', price: CLAUDE_OPUS_LEGACY },
  { provider: 'claude', model: 'sonnet', price: CLAUDE_SONNET },
  { provider: 'claude', model: 'claude-sonnet-5', price: CLAUDE_SONNET_5 },
  { provider: 'claude', model: 'haiku', price: CLAUDE_HAIKU },
  { provider: 'claude', model: 'claude-haiku-4-5', price: CLAUDE_HAIKU },
  { provider: 'claude', model: 'claude-haiku-5-5', price: CLAUDE_HAIKU_55 },
  { provider: 'claude', model: 'fable', price: CLAUDE_FABLE },
  { provider: 'claude', model: 'claude-fable-5-1', price: CLAUDE_FABLE_51 },
  { provider: 'claude', model: CLAUDE_FABLE_52, price: CLAUDE_FABLE_52_PRICE },
  // OpenAI — exact rows for the discoverable models + generic fallbacks.
  { provider: 'openai', model: GPT63_ASTRA, price: OPENAI_GPT63_ASTRA },
  { provider: 'openai', model: 'gpt-6.2-astra', price: OPENAI_GPT62_ASTRA },
  { provider: 'openai', model: 'gpt-6.2-sol', price: OPENAI_GPT62_SOL },
  { provider: 'openai', model: 'gpt-6-astra', price: OPENAI_ASTRA },
  { provider: 'openai', model: 'gpt-6.1-terra', price: OPENAI_GPT61_TERRA },
  { provider: 'openai', model: 'gpt-6.1-sol', price: OPENAI_GPT61_SOL },
  { provider: 'openai', model: 'gpt-6-sol', price: OPENAI_GPT6_SOL },
  { provider: 'openai', model: 'gpt-6-luna', price: OPENAI_GPT6_LUNA },
  { provider: 'openai', model: 'gpt-5.6-sol', price: OPENAI_GPT56_SOL },
  { provider: 'openai', model: 'gpt-5.6-terra', price: OPENAI_GPT56_TERRA },
  { provider: 'openai', model: 'gpt-5.6-luna', price: OPENAI_GPT56_LUNA },
  { provider: 'openai', model: 'gpt-image-2', price: OPENAI_IMAGE_2 },
  ...NATIVE_IMAGE_MODELS.map((model) => ({
    provider: 'openai',
    model,
    price: OPENAI_IMAGE_25
  })),
  { provider: 'openai', model: 'gpt-image-1.5', price: OPENAI_IMAGE_15 },
  { provider: 'openai', model: 'gpt-image-1', price: OPENAI_IMAGE_1 },
  { provider: 'openai', model: 'gpt-image-1-mini', price: OPENAI_IMAGE_MINI },
  { provider: 'openai', model: 'gpt-5.5', price: OPENAI_GPT55 },
  { provider: 'openai', model: 'gpt-5.4', price: OPENAI_GPT54 },
  { provider: 'openai', model: 'gpt-5.4-mini', price: OPENAI_MINI },
  { provider: 'openai', model: 'gpt-5.3-codex', price: OPENAI_CODEX },
  {
    provider: 'openai',
    model: 'gpt-5.3-codex-spark',
    price: OPENAI_CODEX_SPARK
  },
  { provider: 'openai', model: 'gpt', price: OPENAI_GPT5 },
  { provider: 'openai', model: 'mini', price: OPENAI_MINI },
  // Gemini — exact rows for the discoverable models + generic fallbacks.
  { provider: 'gemini', model: 'gemini-3-flash', price: GEMINI_3_FLASH },
  { provider: 'gemini', model: 'gemini-3.1-pro-preview-customtools', price: GEMINI_31_PRO },
  { provider: 'gemini', model: 'gemini-4-carbon', price: GEMINI_ARGON_PROMO },
  { provider: 'gemini', model: 'gemini-4-carbon-cyber-permissive', price: GEMINI_ARGON_STANDARD },
  { provider: 'gemini', model: 'gemini-4-neon', price: GEMINI_NEON },
  { provider: 'gemini', model: 'gemini-helium', price: GEMINI_HELIUM },
  { provider: 'gemini', model: 'gemini-4-hydrogen', price: GEMINI_HYDROGEN },
  { provider: 'gemini', model: 'gemini-4-argon', price: GEMINI_ARGON_PROMO },
  { provider: 'gemini', model: 'gemini-4-argon-cyber-permissive', price: GEMINI_ARGON_STANDARD },
  {
    provider: 'gemini',
    model: 'gemini-3.8-flash',
    price: GEMINI_FRONTIER_FLASH_PROMO
  },
  {
    provider: 'gemini',
    model: 'gemini-3.7-flash',
    price: GEMINI_FRONTIER_FLASH_PROMO
  },
  {
    provider: 'gemini',
    model: 'gemini-3.6-flash',
    price: GEMINI_FRONTIER_FLASH_PROMO
  },
  { provider: 'gemini', model: 'gemini-3.1-pro-preview', price: GEMINI_31_PRO },
  { provider: 'gemini', model: 'gemini-3.5-flash', price: GEMINI_35_FLASH },
  {
    provider: 'gemini',
    model: 'gemini-3.5-flash-lite',
    price: GEMINI_35_FLASH_LITE
  },
  { provider: 'gemini', model: 'gemini-2.5-pro', price: GEMINI_25_PRO },
  { provider: 'gemini', model: 'gemini-2.5-flash', price: GEMINI_25_FLASH },
  { provider: 'gemini', model: 'pro', price: GEMINI_31_PRO },
  { provider: 'gemini', model: 'flash', price: GEMINI_FRONTIER_FLASH_PROMO },
  // DeepSeek / Xiaomi.
  // Legacy DeepSeek rows keep pre-schedule seed markers; the new Flash name
  // uses its launch off-peak price as the marker. resolvePrice()
  // recognises these exact values as managed defaults and applies the current
  // scheduled rate; any administrator-edited value still wins.
  {
    provider: 'deepseek',
    model: 'deepseek-flash',
    price: DEEPSEEK_V41_FLASH_PRICES['off-peak']
  },
  {
    provider: 'deepseek',
    model: 'deepseek-v4-flash',
    price: DEEPSEEK_PRE_SCHEDULE_TIERS.flash
  },
  {
    provider: 'deepseek',
    model: 'deepseek-v4-flash-vision-exp',
    price: DEEPSEEK_PRE_SCHEDULE_TIERS.flash
  },
  {
    provider: 'deepseek',
    model: 'deepseek-v4-pro',
    price: DEEPSEEK_PRE_SCHEDULE_TIERS.pro
  },
  {
    provider: 'deepseek',
    model: 'deepseek-chat',
    price: DEEPSEEK_PRE_SCHEDULE_TIERS.flash
  },
  {
    provider: 'deepseek',
    model: 'deepseek-reasoner',
    price: DEEPSEEK_PRE_SCHEDULE_TIERS.flash
  },
  { provider: 'xiaomi', model: 'mimo-v2.6-pro', price: XIAOMI_TIERS.pro },
  { provider: 'xiaomi', model: 'mimo-v2.6-flash', price: XIAOMI_TIERS.standard },
  // Exact row: the DB substring pass would otherwise bill it as mimo-v2.6-pro.
  { provider: 'xiaomi', model: 'mimo-v2.6-pro-ultraspeed', price: XIAOMI_TIERS.ultraspeed },
  { provider: 'zhipu', model: 'glm-5.4', price: ZHIPU_TIERS.flagship },
  { provider: 'zhipu', model: 'glm-5.3', price: ZHIPU_TIERS.flagship },
  { provider: 'zhipu', model: 'glm-5.3-flash', price: ZHIPU_TIERS.flash53 },
  // Exact row: the DB substring pass would otherwise bill it as glm-5.3-flash.
  { provider: 'zhipu', model: 'glm-5.3-flashx', price: ZHIPU_TIERS.flashx53 },
  { provider: 'zhipu', model: 'glm-5.2', price: ZHIPU_TIERS.flagship },
  { provider: 'zhipu', model: 'glm-5v-turbo', price: ZHIPU_TIERS.turbo },
  { provider: 'zhipu', model: 'glm-5-turbo', price: ZHIPU_TIERS.turbo },
  { provider: 'zhipu', model: 'glm-4.7', price: ZHIPU_TIERS.balanced },
  { provider: 'zhipu', model: 'glm-5.1', price: ZHIPU_TIERS.legacy },
  { provider: 'zhipu', model: 'glm', price: ZHIPU_TIERS.legacy },
  // Exact rows only — no generic 'qwen' row, because the granular qwenTier()
  // builtin fallback prices other qwen-* variants (turbo/flash/long/3-max) more
  // accurately than a broad substring row would.
  { provider: 'qwen', model: 'qwen4-max', price: QWEN_TIERS.max4 },
  { provider: 'qwen', model: 'qwen3.8-max', price: QWEN_TIERS.max38 },
  { provider: 'qwen', model: 'qwen3.8-flash', price: QWEN_TIERS.flash38 },
  { provider: 'qwen', model: 'qwen3.7-plus', price: QWEN_TIERS.plus37 },
  { provider: 'qwen', model: 'qwen3.7-flash', price: QWEN_TIERS.flash37 },
  {
    provider: 'qwen',
    model: 'qwen3-coder-plus',
    price: QWEN_TIERS.legacyCoder
  },
  { provider: 'qwen', model: 'qwen-max', price: QWEN_TIERS.legacyMax },
  { provider: 'qwen', model: 'qwen-plus', price: QWEN_TIERS.legacyPlus },
  { provider: 'minimax', model: MINIMAX_M4_MODEL, price: MINIMAX_M4_PRICE },
  { provider: 'minimax', model: MINIMAX_M4_HIGHSPEED_MODEL, price: MINIMAX_M4_HIGHSPEED_PRICE },
  { provider: 'minimax', model: MINIMAX_M31_FLASH_MODEL, price: MINIMAX_M31_FLASH_PRICE },
  { provider: 'sub2api', model: GPT63_ASTRA, price: OPENAI_GPT63_ASTRA },
  { provider: 'sub2api', model: MINIMAX_M4_MODEL, price: MINIMAX_M4_PRICE },
  { provider: 'sub2api', model: MINIMAX_M4_HIGHSPEED_MODEL, price: MINIMAX_M4_HIGHSPEED_PRICE },
  { provider: 'sub2api', model: MINIMAX_M31_FLASH_MODEL, price: MINIMAX_M31_FLASH_PRICE },
  ...['MiniMax-M3', 'MiniMax-M2.7', 'MiniMax-M2.7-highspeed', 'MiniMax-M2.5', MINIMAX_IMAGE_MODEL, MINIMAX_IMAGE_HIGHSPEED_MODEL].map((model) => ({
    provider: 'minimax',
    model,
    price: minimaxPrice(model)
  })),
  // Kimi — exact rows for the discoverable models; kimiTier() covers other
  // kimi-* / moonshot-* variants via substring tiers.
  { provider: 'kimi', model: KIMI_K31_PRO, price: KIMI_TIERS.k31 },
  { provider: 'kimi', model: KIMI_K31_PRO_HIGHSPEED, price: KIMI_TIERS.k31Highspeed },
  { provider: 'kimi', model: 'kimi-k3', price: KIMI_TIERS.k3 },
  { provider: 'kimi', model: 'kimi-k2.7-code', price: KIMI_TIERS.k2 },
  // Exact row: the DB substring pass would otherwise bill it as kimi-k2.7-code.
  { provider: 'kimi', model: 'kimi-k2.7-code-highspeed', price: KIMI_TIERS.k2Highspeed },
  { provider: 'kimi', model: 'kimi-k2.6', price: KIMI_TIERS.k2 },
  ...Array.from(SUB2API_KIMI_PRICES, ([model, price]) => ({ provider: 'sub2api', model, price })),
  // Grok (xAI) — exact rows for the discoverable models; grokPrice() covers
  // other grok-* variants via substring tiers.
  { provider: 'grok', model: 'grok-4.7', price: GROK_47 },
  // Exact rows: the DB substring pass would otherwise bill them as grok-4.7.
  { provider: 'grok', model: 'grok-4.7-fast', price: GROK_47_FAST },
  { provider: 'grok', model: 'grok-4.7-build-fast', price: GROK_47_FAST },
  { provider: 'grok', model: 'grok-4.6', price: GROK_46 },
  { provider: 'grok', model: 'grok-4.5', price: GROK_45 },
  { provider: 'grok', model: 'grok-4.3', price: GROK_43 },
  { provider: 'grok', model: 'grok-build-0.1', price: GROK_BUILD }
]

/**
 * One-time corrections for existing databases that were seeded with stale
 * generic-tier defaults. Each correction only fires when the row still holds
 * the old value — admin-customised prices are left untouched. Runs once,
 * gated by the `pricing_seed_v9` settings flag.
 */
interface SeedCorrection {
  provider: string
  model: string
  from: TierPrice
  to: TierPrice
}

const SEED_CORRECTIONS: SeedCorrection[] = [
  // Sub2API v0.1.179 documents Grok 4.5 cached input at $0.30/MTok. Only
  // correct the old built-in value; an administrator override remains intact.
  {
    provider: 'grok',
    model: 'grok-4.5',
    from: { input: 2, output: 6, cacheWrite: 0, cacheRead: 0.5 },
    to: GROK_45
  },
  // Opus 4.5 dropped list prices; the generic "opus" tier was seeded at 15/75.
  {
    provider: 'claude',
    model: 'opus',
    from: { input: 15, output: 75, cacheWrite: 18.75, cacheRead: 1.5 },
    to: CLAUDE_OPUS_REDUCED
  },
  // OpenAI moved off the GPT-4o-era flat rate to the gpt-5.x list prices.
  {
    provider: 'openai',
    model: 'gpt',
    from: { input: 2.5, output: 10, cacheWrite: 0, cacheRead: 0.3 },
    to: OPENAI_GPT5
  },
  {
    provider: 'openai',
    model: 'mini',
    from: { input: 0.15, output: 0.6, cacheWrite: 0, cacheRead: 0.075 },
    to: OPENAI_MINI
  },
  // Move generic Gemini tiers to the current 3.x defaults and correct the
  // retained 2.5 rows' old cache-read rates. Older databases may still carry
  // the pre-2.5 Flash tuple, so keep a direct correction for it as well.
  {
    provider: 'gemini',
    model: 'flash',
    from: { input: 0.075, output: 0.3, cacheWrite: 0, cacheRead: 0.019 },
    to: GEMINI_FRONTIER_FLASH_PROMO
  },
  {
    provider: 'gemini',
    model: 'flash',
    from: GEMINI_STALE_FLASH,
    to: GEMINI_FRONTIER_FLASH_PROMO
  },
  {
    provider: 'gemini',
    model: 'pro',
    from: GEMINI_STALE_PRO,
    to: GEMINI_31_PRO
  },
  {
    provider: 'gemini',
    model: 'gemini-2.5-flash',
    from: GEMINI_STALE_FLASH,
    to: GEMINI_25_FLASH
  },
  {
    provider: 'gemini',
    model: 'gemini-2.5-pro',
    from: GEMINI_STALE_PRO,
    to: GEMINI_25_PRO
  },
  // Fable 5 now has a published list price (10/50); it was seeded at the Opus
  // reduced rate (5/25) while unpriced.
  {
    provider: 'claude',
    model: 'fable',
    from: { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 },
    to: CLAUDE_FABLE
  },
  // gpt-5.6 introduced billed cache writes (1.25× input); the tiers were seeded
  // with cacheWrite=0 before that. Only rows still at the zero-write default are
  // corrected, so admin-set prices persist.
  {
    provider: 'openai',
    model: 'gpt-5.6-sol',
    from: { input: 5, output: 30, cacheWrite: 0, cacheRead: 0.5 },
    to: OPENAI_GPT56_SOL
  },
  {
    provider: 'openai',
    model: 'gpt-5.6-terra',
    from: { input: 2.5, output: 15, cacheWrite: 0, cacheRead: 0.25 },
    to: OPENAI_GPT56_TERRA
  },
  {
    provider: 'openai',
    model: 'gpt-5.6-luna',
    from: { input: 1, output: 6, cacheWrite: 0, cacheRead: 0.1 },
    to: OPENAI_GPT56_LUNA
  },
  {
    provider: 'deepseek',
    model: 'deepseek-v4-pro',
    from: DEEPSEEK_STALE_PRO_PRICE,
    to: DEEPSEEK_PRE_SCHEDULE_TIERS.pro
  },
  {
    provider: 'deepseek',
    model: 'deepseek-reasoner',
    from: DEEPSEEK_STALE_PRO_PRICE,
    to: DEEPSEEK_PRE_SCHEDULE_TIERS.flash
  },
  // gpt-6 Luna was seeded with cached input at 0.05; the official rate is 0.01.
  {
    provider: 'openai',
    model: 'gpt-6-luna',
    from: { input: 0.1, output: 0.5, cacheWrite: 0.125, cacheRead: 0.05 },
    to: OPENAI_GPT6_LUNA
  }
]

/** In-memory cache: "provider:model" → TierPrice (DB-loaded). */
const priceCache = new Map<string, TierPrice>()
let loaded = false

function cacheKey(provider: string, model: string): string {
  const lower = model.toLowerCase()
  const canonical = ((provider === 'minimax' || provider === 'sub2api') && MINIMAX_CANONICAL_MODELS.has(lower))
    || ((provider === 'openai' || provider === 'sub2api') && lower === GPT63_ASTRA)
  return `${provider}:${canonical ? lower : model}`
}

function sameTokenPrice(a: TierPrice, b: TierPrice): boolean {
  return (
    Math.abs(a.input - b.input) < 1e-9 &&
    Math.abs(a.output - b.output) < 1e-9 &&
    Math.abs(a.cacheWrite - b.cacheWrite) < 1e-9 &&
    Math.abs(a.cacheRead - b.cacheRead) < 1e-9
  )
}

/**
 * Scheduled-price rows contain whichever built-in tuple was current when the
 * database was seeded. Treat those exact tuples as managed defaults so they do
 * not mask the time-aware built-in price. Any other DB value remains an admin
 * override.
 */
function isManagedScheduledDefault(provider: string, model: string, price: TierPrice): boolean {
  if (provider === 'deepseek') {
    const tier = deepseekTier(model)
    if (model === 'deepseek-flash' && sameTokenPrice(price, DEEPSEEK_V41_FLASH_PRICES['off-peak'])) return true
    if (sameTokenPrice(price, DEEPSEEK_PRE_SCHEDULE_TIERS[tier])) return true
    return (tier === 'pro' || model.toLowerCase().includes('reasoner')) && sameTokenPrice(price, DEEPSEEK_STALE_PRO_PRICE)
  }

  if (provider === 'gemini') {
    const m = model.toLowerCase()
    if (GEMINI_4_MODEL.test(m) && !GEMINI_4_CYBER_MODEL.test(m)) {
      return sameTokenPrice(price, GEMINI_ARGON_PROMO) || sameTokenPrice(price, GEMINI_ARGON_STANDARD)
    }
    const isManagedFlash = m === 'flash' || /gemini-3\.(?:6|7|8)-flash/.test(m)
    return isManagedFlash && (sameTokenPrice(price, GEMINI_FRONTIER_FLASH_PROMO) || sameTokenPrice(price, GEMINI_FRONTIER_FLASH_STANDARD))
  }

  return false
}

/**
 * Loads model_pricing rows into the in-memory cache. Idempotent — call
 * reloadPricing() to force a refresh (e.g. after admin edits).
 */
export async function loadPricing(): Promise<void> {
  const res = await pool.query<{
    provider: string
    model: string
    input_price: number
    output_price: number
    cache_write_price: number
    cache_read_price: number
    image_input_price: number
    image_output_price: number
    image_cache_read_price: number | null
    image_request_price: number | null
    video_second_480_price: number | null
    video_second_768_price: number | null
    video_second_1080_price: number | null
  }>(
    `SELECT provider, model, input_price, output_price, cache_write_price, cache_read_price,
            image_input_price, image_output_price, image_cache_read_price,
            image_request_price, video_second_480_price, video_second_768_price, video_second_1080_price
       FROM model_pricing`
  )
  priceCache.clear()
  for (const row of res.rows) {
    const price: TierPrice = {
      input: Number(row.input_price),
      output: Number(row.output_price),
      cacheWrite: Number(row.cache_write_price),
      cacheRead: Number(row.cache_read_price),
      imageInput: Number(row.image_input_price),
      imageOutput: Number(row.image_output_price),
      ...(row.image_request_price != null ? { imageRequest: Number(row.image_request_price) } : {}),
      ...(row.video_second_480_price != null ? { videoSecond480: Number(row.video_second_480_price) } : {}),
      ...(row.video_second_768_price != null ? { videoSecond768: Number(row.video_second_768_price) } : {}),
      ...(row.video_second_1080_price != null ? { videoSecond1080: Number(row.video_second_1080_price) } : {}),
      imageCacheRead:
        row.image_cache_read_price == null
          ? isNativeImageModel(row.model)
            ? OPENAI_IMAGE_25.imageCacheRead
            : undefined
          : Number(row.image_cache_read_price)
    }
    // Existing catalog rows store the flat rate. Only rows matching the
    // built-in card inherit its extended rate. Custom cards retain their flat rate.
    const card = dedicatedCard(row.provider, row.model)
    if (card?.price.cacheWrite1h !== undefined && sameTokenPrice(price, card.price)) {
      price.cacheWrite1h = card.price.cacheWrite1h
    }
    if (CLAUDE_PRICE_PROVIDERS.has(row.provider) && CLAUDE_FABLE_MYTHOS_52.test(row.model)
        && sameTokenPrice(price, CLAUDE_FABLE_52_PRICE)) {
      price.cacheWrite1h = CLAUDE_FABLE_52_PRICE.cacheWrite1h
    }
    if (row.provider === 'openai' || row.provider === 'sub2api') {
      const catalog = openaiPrice(row.model)
      if (catalog.cacheWrite12h !== undefined && sameTokenPrice(price, catalog)) {
        price.cacheWrite12h = catalog.cacheWrite12h
      }
    }
    if (row.provider === 'kimi') {
      const catalog = KIMI_TIERS[kimiTier(row.model)]
      if (row.model === 'kimi-k3' && sameTokenPrice(price, { ...catalog, cacheWrite: 0 })) {
        price.cacheWrite = catalog.cacheWrite
      }
      if (catalog.cacheWrite1h !== undefined && sameTokenPrice(price, catalog)) {
        price.cacheWrite1h = catalog.cacheWrite1h
      }
    }
    if ((row.provider === 'qwen' || row.provider === 'sub2api') && /^qwen4[.-]max/i.test(row.model)
        && sameTokenPrice(price, QWEN_TIERS.max4)) {
      price.cacheWrite1h = QWEN_TIERS.max4.cacheWrite1h
    }
    priceCache.set(cacheKey(row.provider, row.model), price)
  }
  loaded = true
}

export async function reloadPricing(): Promise<void> {
  await loadPricing()
}

/**
 * Inserts SEED_ROWS into model_pricing for any (provider, model) pairs that
 * are missing, then applies one-time SEED_CORRECTIONS to stale generic rows.
 * Existing (and admin-edited) rows are left untouched so manual prices persist.
 */
export async function initPricing(): Promise<void> {
  for (const row of SEED_ROWS) {
    const matchModel = MINIMAX_CANONICAL_MODELS.has(row.model) || row.model === GPT63_ASTRA || dedicatedCard(row.provider, row.model)
      ? 'lower(model) = $3' : 'model = $3'
    await pool.query(
      `INSERT INTO model_pricing
         (id, provider, model, input_price, output_price, cache_write_price, cache_read_price,
          image_input_price, image_output_price, image_cache_read_price,
          image_request_price, video_second_480_price, video_second_768_price, video_second_1080_price)
       SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14
       WHERE NOT EXISTS (SELECT 1 FROM model_pricing WHERE provider = $2 AND ${matchModel})`,
      [
        `${row.provider}-${row.model}`,
        row.provider,
        row.model,
        row.price.input,
        row.price.output,
        row.price.cacheWrite,
        row.price.cacheRead,
        row.price.imageInput ?? 0,
        row.price.imageOutput ?? 0,
        row.price.imageCacheRead ?? null,
        row.price.imageRequest ?? null, row.price.videoSecond480 ?? null,
        row.price.videoSecond768 ?? null, row.price.videoSecond1080 ?? null,
      ]
    )
  }

  // Correct stale defaults exactly once (preserves admin customisations).
  const corrected = await pool.query<{ value: string }>(`SELECT value FROM settings WHERE key = 'pricing_seed_v9'`)
  if (corrected.rows[0]?.value !== '1') {
    for (const fix of SEED_CORRECTIONS) {
      await pool.query(
        `UPDATE model_pricing
            SET input_price = $3, output_price = $4, cache_write_price = $5, cache_read_price = $6
          WHERE provider = $1 AND model = $2
            AND abs(input_price - $7) < 1e-6
            AND abs(output_price - $8) < 1e-6
            AND abs(cache_write_price - $9) < 1e-6
            AND abs(cache_read_price - $10) < 1e-6`,
        [
          fix.provider,
          fix.model,
          fix.to.input,
          fix.to.output,
          fix.to.cacheWrite,
          fix.to.cacheRead,
          fix.from.input,
          fix.from.output,
          fix.from.cacheWrite,
          fix.from.cacheRead
        ]
      )
    }
    await pool.query(
      `INSERT INTO settings (key, value) VALUES ('pricing_seed_v9', '1')
       ON CONFLICT (key) DO UPDATE SET value = '1'`
    )
  }

  await loadPricing()
}

// Price-only names used by Antigravity. Exact operator cards still take precedence.
const GEMINI_ROUTE_PRICES = new Map([
  ['gemini-4-helium-eap', 'gemini-helium'],
  ['gemini-pro-agent', 'gemini-3.1-pro-preview'],
  ['gemini-3-pro-high', 'gemini-3-pro-preview'],
  ['gemini-3-pro-low', 'gemini-3-pro-preview'],
  ['gemini-2.5-flash-thinking', 'gemini-2.5-flash'],
  ['gemini-2.5-flash-image-preview', 'gemini-2.5-flash-image'],
])

function pricingRule(provider: string, model: string) {
  const direct = resolvePricingOverride(provider, model)
  if (direct || !['gemini', 'antigravity', 'sub2api'].includes(provider)) return direct
  const bare = model.replace(/^models\//i, '')
  if (!bare.startsWith('gemini-') || !GEMINI_TIER_SUFFIX.test(bare)) return
  if (loaded && priceCache.has(cacheKey(provider, model))) return
  return resolvePricingOverride(provider, bare.replace(GEMINI_TIER_SUFFIX, ''))
}

const FAST_LANE_MODEL = /^(?:mimo-v2[.-]6-pro-ultraspeed|glm-5[.-]3-flashx|kimi-k2[.-]7-code-highspeed|(?:xai\/)?grok-4[.-]7-(?:build-)?fast)(?:$|-)/

/**
 * Resolves the price for (provider, model). Checks the DB cache first
 * (exact match, then the most specific prefix/substring alias — e.g.
 * "claude-opus-4-1" beats the generic "opus" for that model), and falls
 * back to the built-in tiers.
 */
export function resolvePrice(provider: string, model: string, atMs = Date.now()): TierPrice | null {
  const override = pricingRule(provider, model)
  if (override?.price) return { ...override.price }
  model = override?.alias_of ?? model
  // 1) exact match
  const exact = loaded && priceCache.get(cacheKey(provider, model))
  if (exact && !isManagedScheduledDefault(provider, model, exact)) return exact
  if (['gemini', 'antigravity', 'sub2api'].includes(provider)) {
    const route = model.toLowerCase().replace(/^models\//, '')
    const target = GEMINI_ROUTE_PRICES.get(route)
    if (target) {
      const explicit = priceCache.get(cacheKey(provider, route))
      if (explicit) return explicit
      return resolvePricingOverride(provider, target)?.price ?? priceCache.get(cacheKey(provider, target)) ??
        builtinPrice(provider, target, atMs)
    }
  }
  const card = dedicatedCard(provider, model)
  if (card) return priceCache.get(cacheKey(provider, card.model)) ?? card.price
  if (!loaded) return builtinPrice(provider, model, atMs)
  // Supplier media variants have independent flat rates; sibling substring
  // matches must never turn a basic request into a VIP charge.
  if (provider === 'grsai') return builtinPrice(provider, model, atMs)

  // A dedicated model family must win over a broader DB substring row. This
  // matters on upgraded installations where `gpt-5.3-codex` exists but the
  // newly introduced Spark seed row has not been inserted yet. An exact row
  // above remains an administrator override; only the fallback lookup is
  // short-circuited here.
  const normalizedModel = model.toLowerCase()
  if (provider === 'kimi' && isKimiK31Model(normalizedModel)) {
    const canonical = canonicalKimiK31Model(normalizedModel)!
    return (
      priceCache.get(cacheKey(provider, normalizedModel)) ??
      priceCache.get(cacheKey(provider, canonical)) ??
      KIMI_TIERS[kimiTier(normalizedModel)]
    )
  }
  if ((provider === 'minimax' || provider === 'sub2api') && isMiniMaxImageModel(normalizedModel)) {
    return priceCache.get(cacheKey(provider, canonicalMiniMaxImageModel(normalizedModel))) ?? builtinPrice(provider, model, atMs)
  }
  if ((provider === 'minimax' || provider === 'sub2api') && isMiniMaxM4Highspeed(model)) {
    return priceCache.get(cacheKey(provider, MINIMAX_M4_HIGHSPEED_MODEL)) ?? MINIMAX_M4_HIGHSPEED_PRICE
  }
  if ((provider === 'minimax' || provider === 'sub2api') && isMiniMaxM4(model)) {
    return priceCache.get(cacheKey(provider, MINIMAX_M4_MODEL)) ?? MINIMAX_M4_PRICE
  }
  if ((provider === 'minimax' || provider === 'sub2api') && isMiniMaxM31Flash(model)) {
    return priceCache.get(cacheKey(provider, MINIMAX_M31_FLASH_MODEL)) ?? MINIMAX_M31_FLASH_PRICE
  }
  if ((provider === 'qwen' || provider === 'sub2api') && /^qwen4[.-]max(?:$|-)/i.test(normalizedModel)) {
    return priceCache.get(cacheKey(provider, 'qwen4-max')) ?? QWEN_TIERS.max4
  }
  if ((provider === 'zhipu' || provider === 'sub2api') && /^glm-5[.-]4(?:$|-)/i.test(normalizedModel)) {
    return priceCache.get(cacheKey(provider, 'glm-5.4')) ?? ZHIPU_TIERS.flagship
  }
  const astra = (provider === 'openai' || provider === 'sub2api') && parseGpt63Astra(normalizedModel)
  if (astra) {
    return priceCache.get(cacheKey(provider, astra.model)) ?? priceCache.get(cacheKey(provider, GPT63_ASTRA)) ?? OPENAI_GPT63_ASTRA
  }
  if ((provider === 'openai' || provider === 'sub2api') && (isGpt62AstraModel(normalizedModel) || isGpt62SolModel(normalizedModel))) {
    const canonical = isGpt62AstraModel(normalizedModel) ? 'gpt-6.2-astra' : 'gpt-6.2-sol'
    return priceCache.get(cacheKey(provider, canonical)) ?? builtinPrice(provider, model, atMs)
  }
  if (CLAUDE_PRICE_PROVIDERS.has(provider) && CLAUDE_FABLE_MYTHOS_52.test(normalizedModel)) {
    const canonical = normalizedModel.replace(/^(claude-(?:fable|mythos)-5)[.-]2(?:$|-.*)/, '$1-2')
    return priceCache.get(cacheKey(provider, canonical)) ?? CLAUDE_FABLE_52_PRICE
  }
  const bareGemini = normalizedModel.replace(/^models\//, '')
  const canonicalModel = bareGemini.replace(/^claude-haiku-5\.5(?=$|-)/, 'claude-haiku-5-5')
    .replace(GEMINI_TIER_SUFFIX, '')
    .replace(/^gemini-neon$/, 'gemini-4-neon')
    .replace(/^gemini-4-helium$/, 'gemini-helium')
  const dedicatedGemini = usesGeminiPriorityRates(bareGemini)
  if (HAIKU_55_MODEL.test(model) || dedicatedGemini) {
    const canonicalPrice = priceCache.get(cacheKey(provider, canonicalModel))
    if (canonicalPrice && !isManagedScheduledDefault(provider, canonicalModel, canonicalPrice)) return canonicalPrice
  }
  // New families must not inherit a generic or sibling substring price.
  if (HAIKU_55_MODEL.test(model)
    && ['claude', 'antigravity', 'sub2api'].includes(provider)) return builtinPrice(provider, model, atMs)
  if (isGeminiImageModel(model) && ['gemini', 'antigravity', 'sub2api'].includes(provider)) return builtinPrice(provider, model, atMs)
  if (dedicatedGemini && ['gemini', 'antigravity', 'sub2api'].includes(provider)) return builtinPrice(provider, model, atMs)
  if (
    (normalizedModel.includes('codex-spark') || /^gpt-6-astra(?:$|-)/i.test(normalizedModel) ||
      isGpt61SolModel(normalizedModel) || isGpt61TerraModel(normalizedModel) || isNativeImageModel(normalizedModel)) &&
    (provider === 'openai' || provider === 'sub2api')
  ) {
    return builtinPrice(provider, model, atMs)
  }
  // The same holds for paid faster lanes whose ids extend a cheaper sibling's
  // id: without their own row, the substring pass below would bill
  // mimo-v2.6-pro-ultraspeed as mimo-v2.6-pro (1/10), glm-5.3-flashx as
  // glm-5.3-flash and kimi-k2.7-code-highspeed as kimi-k2.7-code.
  if (FAST_LANE_MODEL.test(normalizedModel)) return builtinPrice(provider, model, atMs)

  // 2) substring match — DB might hold "deepseek-v4-flash" while the incoming
  //    model is "deepseek-v4-flash-thinking", or hold "opus" while incoming is
  //    "claude-opus-4-7". Prefer the longest (most specific) matching key so a
  //    version-specific row wins over a generic tier row.
  const m = model.toLowerCase()
  let best: TierPrice | null = null
  let bestLen = -1
  for (const [key, price] of priceCache) {
    const [p, dbModel] = key.split(':', 2)
    if (p !== provider) continue
    if ((provider === 'openai' || provider === 'sub2api') && dbModel === GPT63_ASTRA) continue
    if ((provider === 'zhipu' || provider === 'sub2api') && dbModel === 'glm-5.4') continue
    if (CLAUDE_56_PRICES.has(dbModel) || GLM_EXACT_PRICES.has(dbModel) || (provider === 'sub2api' && SUB2API_KIMI_PRICES.has(dbModel))) continue
    if (provider === 'kimi' && isKimiK31Model(dbModel)) continue
    if ((provider === 'minimax' || provider === 'sub2api') && (isMiniMaxImageModel(dbModel) || isMiniMaxDedicatedTextModel(dbModel))) continue
    if (CLAUDE_PRICE_PROVIDERS.has(provider) && CLAUDE_FABLE_MYTHOS_52.test(dbModel)) continue
    if (isManagedScheduledDefault(provider, dbModel, price)) continue
    const dm = dbModel.toLowerCase()
    if ((m.includes(dm) || dm.includes(m)) && dm.length > bestLen) {
      best = price
      bestLen = dm.length
    }
  }
  if (best) return best

  // 3) built-in fallback
  return builtinPrice(provider, model, atMs)
}

/** Effective rates for the full request, including configured tier/effort rules. */
export function resolveUsagePrice(provider: string, model: string, usage: UsageData, atMs = Date.now()): TierPrice | null {
  const override = pricingRule(provider, model)
  const effortPrices = override?.effortPrices as Record<string, TierPrice> | undefined
  const base = (usage.reasoningEffort && effortPrices?.[usage.reasoningEffort]) || resolvePrice(provider, model, atMs)
  if (!base) return null
  model = override?.alias_of ?? model
  // Native OpenAI accounts use subscription OAuth. Newer GPT-6 models
  // only incur the long-context surcharge on the aggregator/API-key route.
  const gpt63 = (provider === 'openai' || provider === 'sub2api') && !!parseGpt63Astra(model)
  const gpt6 = gpt63 || ((provider === 'openai' || provider === 'sub2api') && /^gpt-6(?:$|[.-])/i.test(model))
  const gpt62 = (provider === 'openai' || provider === 'sub2api') && (isGpt62AstraModel(model) || isGpt62SolModel(model) || /^gpt-6[.-]2(?:$|-)/i.test(model.trim()))
  const subscriptionLongContextExempt = provider === 'openai' && (
    isGpt61SolModel(model) || isGpt61TerraModel(model) || isGpt62SolModel(model) || isGpt62AstraModel(model) || gpt63
  )
  const haiku55 = CLAUDE_PRICE_PROVIDERS.has(provider) && HAIKU_55_MODEL.test(model)
  const claude52 = CLAUDE_PRICE_PROVIDERS.has(provider) && CLAUDE_FABLE_MYTHOS_52.test(model)
  const minimaxM3 = (provider === 'minimax' || provider === 'sub2api') && /^minimax-m3(?:$|-)/i.test(model)
  const grok47Fast = (provider === 'grok' || provider === 'sub2api') && GROK_47_FAST_MODEL.test(model)
  const grok47 = (provider === 'grok' || provider === 'sub2api') && !grok47Fast && GROK_47_MODEL.test(model)
  const longContext =
    override?.longContext !== undefined
      ? override.longContext
      : haiku55
        ? { threshold: 100_000, inputMultiplier: 5, outputMultiplier: 5 }
        : gpt6 && !subscriptionLongContextExempt
          ? { threshold: 272_000, inputMultiplier: 2, outputMultiplier: 1.5 }
          : minimaxM3
            ? { threshold: 512_000, inputMultiplier: 2, outputMultiplier: 2 }
            : grok47Fast
              ? { threshold: 200_000, inputMultiplier: 1.5, outputMultiplier: 1.5 }
              : grok47
                ? { threshold: 200_000, inputMultiplier: 2, outputMultiplier: 2 }
                : null
  const totalInput =
    usage.inputTokens + usage.cacheReadTokens + usage.cacheCreateTokens + (usage.imageInputTokens ?? 0) + (usage.imageCacheReadTokens ?? 0)
  const long = longContext && totalInput > longContext.threshold ? longContext : null
  const tierMultipliers = override?.serviceTierMultipliers as Record<string, number> | undefined
  const tier = usage.serviceTier
  const configuredMultiplier = tier ? tierMultipliers?.[tier] : undefined
  const useGpt62AstraFlex =
    configuredMultiplier === undefined &&
    (provider === 'openai' || provider === 'sub2api') &&
    isGpt62AstraModel(model) &&
    tier === 'flex' &&
    sameTokenPrice(base, OPENAI_GPT62_ASTRA)
  const effectiveBase = useGpt62AstraFlex ? OPENAI_GPT62_ASTRA_FLEX : base
  const bareGeminiModel = model.trim().replace(/^models\//i, '')
  const geminiPriority = usesGeminiPriorityRates(bareGeminiModel) && ['gemini', 'antigravity', 'sub2api'].includes(provider)
  const priorityMultiplier = tier === 'priority' ? (geminiPriority ? 1.8 : minimaxM3 ? 1.5 : undefined) : undefined
  const opus56 = CLAUDE_PRICE_PROVIDERS.has(provider) && canonicalClaude56(model) === CLAUDE_OPUS_56
  const doublePrice = (gpt6 && (tier === 'fast' || tier === 'priority')) || ((claude52 || opus56) && tier === 'fast')
  const gpt6Ultrafast6x =
    (provider === 'openai' || provider === 'sub2api') &&
    (/^gpt-6-astra(?:$|-)/i.test(model.trim()) || isGpt61SolModel(model))
  const ultrafastMultiplier = tier === 'ultrafast'
    ? gpt62
      ? (atMs < OPENAI_ULTRAFAST_STANDARD_AT ? 3 : 6)
      : gpt6Ultrafast6x
        ? 6
        : null
    : null
  // Keep standard rates unless the reported tier has a known multiplier or
  // an explicit operator rule.
  const tierMultiplier =
    configuredMultiplier ??
    (useGpt62AstraFlex ? 1 : ultrafastMultiplier ?? priorityMultiplier ?? (doublePrice ? 2 : gpt6 && !gpt63 && tier === 'flex' ? 0.5 : 1))
  const inputMultiplier = (long?.inputMultiplier ?? 1) * tierMultiplier
  const outputMultiplier = (long?.outputMultiplier ?? 1) * tierMultiplier
  return {
    ...effectiveBase,
    input: effectiveBase.input * inputMultiplier,
    output: effectiveBase.output * outputMultiplier,
    cacheWrite: effectiveBase.cacheWrite * inputMultiplier,
    ...(effectiveBase.cacheWrite1h !== undefined ? { cacheWrite1h: effectiveBase.cacheWrite1h * inputMultiplier } : {}),
    ...(effectiveBase.cacheWrite12h !== undefined ? { cacheWrite12h: effectiveBase.cacheWrite12h * inputMultiplier } : {}),
    cacheRead: effectiveBase.cacheRead * inputMultiplier,
    ...(effectiveBase.imageInput !== undefined ? { imageInput: effectiveBase.imageInput * inputMultiplier } : {}),
    ...(effectiveBase.imageCacheRead !== undefined ? { imageCacheRead: effectiveBase.imageCacheRead * inputMultiplier } : {}),
    ...(effectiveBase.imageOutput !== undefined ? { imageOutput: effectiveBase.imageOutput * outputMultiplier } : {})
  }
}

/** Cache-write component in micro-USD, before rounding or group markup. */
export function cacheWriteCostMicros(
  { cacheCreateTokens: total, cacheCreate12hTokens, cacheCreate1hTokens }: Pick<UsageData, 'cacheCreateTokens' | 'cacheCreate12hTokens' | 'cacheCreate1hTokens'>,
  price: TierPrice,
): number {
  const extendedTokens = cacheCreate12hTokens ?? cacheCreate1hTokens
  const extendedPrice = cacheCreate12hTokens !== undefined ? price.cacheWrite12h : price.cacheWrite1h
  if (extendedPrice === undefined || extendedTokens === undefined ||
      !Number.isSafeInteger(extendedTokens) || extendedTokens < 0 || extendedTokens > total) {
    return total * price.cacheWrite
  }
  return (total - extendedTokens) * price.cacheWrite + extendedTokens * extendedPrice
}

/** Unrounded reference cost, retaining small cache/token weights for subscription metering. */
export function calculateUsageCost(provider: string, model: string, usage: UsageData, atMs = Date.now(), priceSnapshot?: TierPrice): number {
  const p = priceSnapshot ?? resolveUsagePrice(provider, model, usage, atMs)
  if (!p) return 0
  const imagePrice = priceSnapshot ?? (usage.imageModel ? resolvePrice(provider, usage.imageModel, atMs) : p)
  const imageMode = usage.imageBillingMode ?? 'both'
  const perImage = usage.imageTool ? imagePrice?.imageRequest ?? p.imageRequest : p.imageRequest
  // Bill only confirmed final images. When a mixed Responses request uses
  // flat image pricing the main model's text/cache usage is still independent.
  const flat = imageMode === 'per_image' && perImage != null
  const tokenFactor = flat && !usage.imageTool ? 0 : 1
  const textCost = usage.inputTokens * p.input + usage.outputTokens * p.output +
    cacheWriteCostMicros(usage, p) + usage.cacheReadTokens * p.cacheRead
  const imageCost = (usage.imageInputTokens ?? 0) * (imagePrice?.imageInput ?? 0) +
    (usage.imageCacheReadTokens ?? 0) * (imagePrice?.imageCacheRead ?? imagePrice?.cacheRead ?? 0) +
    (usage.imageOutputTokens ?? 0) * (imagePrice?.imageOutput ?? 0)
  const cost = (tokenFactor * textCost + (flat ? 0 : imageCost)) / 1_000_000
  const videoRate = usage.videoResolution === '1080p' ? p.videoSecond1080
    : usage.videoResolution === '768p' ? p.videoSecond768 : p.videoSecond480
  const svg = usage.svgUsage
  const svgPrice = svg ? resolveUsagePrice(provider, svg.model, { inputTokens: svg.inputTokens, outputTokens: svg.outputTokens,
    reasoningTokens: svg.reasoningTokens, cacheReadTokens: 0, cacheCreateTokens: 0 }, atMs) : null
  const svgCost = svg && svgPrice ? tokenFactor * (svg.inputTokens * svgPrice.input + svg.outputTokens * svgPrice.output) / 1_000_000 : 0
  const search = usage.geminiSearch
  const searchCost = provider === 'gemini' && !usage.imageCount && search && Number.isSafeInteger(search.count) &&
    search.count > 0 && Number.isFinite(search.pricePer1k) && search.pricePer1k > 0
    ? search.count * search.pricePer1k / 1000 : 0
  return cost + svgCost + searchCost + (provider === 'grsai' ? Number((usage.imageCount ?? 0) > 0) : Math.max(0, usage.imageCount ?? 0)) * (imageMode === 'tokens' ? 0 : (perImage ?? 0))
    + Math.max(0, usage.videoSeconds ?? 0) * (videoRate ?? 0)
}

/** Wallet estimates retain their existing micro-USD precision. */
export function estimateCost(provider: string, model: string, usage: UsageData, atMs = Date.now()): number {
  return roundUsd(calculateUsageCost(provider, model, usage, atMs))
}
