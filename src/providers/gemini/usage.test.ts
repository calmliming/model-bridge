import { describe, expect, it } from 'vitest'
import { createStreamParser, parseJsonUsage } from './usage'

describe('Gemini usage parsing', () => {
  it('preserves the served tier through partial snapshots and honors a downgrade', () => {
    const parser = createStreamParser()
    parser.feed({ usageMetadata: { trafficType: 'ON_DEMAND_PRIORITY', promptTokenCount: 10 } })
    parser.feed({ usageMetadata: { candidatesTokenCount: 2 } })
    expect(parser.result()).toMatchObject({ serviceTier: 'priority', inputTokens: 10, outputTokens: 2 })
    parser.feed({ usageMetadata: { serviceTier: 'standard' } })
    expect(parser.result().serviceTier).toBe('default')
    expect(parseJsonUsage({ usageMetadata: { trafficType: 'UNKNOWN' } }).serviceTier).toBeUndefined()
  })
  it('splits cachedContentTokenCount out of promptTokenCount', () => {
    expect(
      parseJsonUsage({
        usageMetadata: {
          promptTokenCount: 100,
          candidatesTokenCount: 20,
          cachedContentTokenCount: 40,
        },
      }),
    ).toEqual({
      inputTokens: 60,
      outputTokens: 20,
      reasoningTokens: 0,
      cacheCreateTokens: 0,
      cacheReadTokens: 40,
    })
  })

  it('includes separately reported thought tokens in billable output', () => {
    expect(
      parseJsonUsage({
        usageMetadata: {
          promptTokenCount: 100,
          candidatesTokenCount: 20,
          thoughtsTokenCount: 15,
        },
      }),
    ).toEqual({
      inputTokens: 100,
      outputTokens: 35,
      reasoningTokens: 15,
      cacheCreateTokens: 0,
      cacheReadTokens: 0,
    })
  })

  it('retains reported fields across partial snapshots and empty metadata', () => {
    const parser = createStreamParser()
    parser.feed({ usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: 40,
      candidatesTokenCount: 20, thoughtsTokenCount: 5 } })
    parser.feed({ usageMetadata: { candidatesTokenCount: 25 } })
    parser.feed({ usageMetadata: {} })
    parser.feed({ usageMetadata: { promptTokenCount: undefined, cachedContentTokenCount: null,
      candidatesTokenCount: -1, thoughtsTokenCount: NaN } })
    parser.feed({ usageMetadata: { promptTokenCount: Infinity, thoughtsTokenCount: '10' } })
    expect(parser.result()).toEqual({ inputTokens: 60, outputTokens: 30, reasoningTokens: 5,
      cacheCreateTokens: 0, cacheReadTokens: 40 })
  })

  it('normalizes cache and thought counts after merging their raw snapshots', () => {
    const parser = createStreamParser()
    parser.feed({ usageMetadata: { cachedContentTokenCount: 40, thoughtsTokenCount: 5 } })
    parser.feed({ usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20 } })
    expect(parser.result()).toMatchObject({ inputTokens: 60, outputTokens: 25, reasoningTokens: 5, cacheReadTokens: 40 })
    parser.feed({ usageMetadata: { cachedContentTokenCount: 60, thoughtsTokenCount: 10 } })
    expect(parser.result()).toMatchObject({ inputTokens: 40, outputTokens: 30, reasoningTokens: 10, cacheReadTokens: 60 })
  })

  it('honors explicitly reported zeros instead of retaining older counts', () => {
    const parser = createStreamParser()
    parser.feed({ usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: 40,
      candidatesTokenCount: 20, thoughtsTokenCount: 5 } })
    parser.feed({ usageMetadata: { promptTokenCount: 0, cachedContentTokenCount: 0,
      candidatesTokenCount: 0, thoughtsTokenCount: 0 } })
    expect(parser.result()).toEqual({ inputTokens: 0, outputTokens: 0, reasoningTokens: 0,
      cacheCreateTokens: 0, cacheReadTokens: 0 })
  })

  it('retains cache-only blocked usage without negative input tokens', () => {
    const blocked = { promptFeedback: { blockReason: 'PROHIBITED_CONTENT' },
      usageMetadata: { cachedContentTokenCount: 200 } }
    expect(parseJsonUsage(blocked)).toMatchObject({ inputTokens: 0, cacheReadTokens: 200 })
    const parser = createStreamParser()
    parser.feed(blocked)
    parser.feed({ usageMetadata: {} })
    expect(parser.result()).toMatchObject({ inputTokens: 0, cacheReadTokens: 200 })
  })

  it('parses snake_case usage_metadata and accumulates partial frames without zeroing earlier counters', () => {
    const parser = createStreamParser()
    parser.feed({
      usage_metadata: {
        prompt_token_count: 150,
        cached_content_token_count: 50,
        prompt_tokens_details: [
          { modality: 'TEXT', token_count: 110 },
          { modality: 'image', token_count: 40 },
        ],
      },
    })
    parser.feed({
      usage_metadata: {
        candidates_token_count: 1200,
        thoughts_token_count: 30,
        candidates_tokens_details: [{ modality: 'IMAGE', token_count: 1120 }],
      },
    })
    expect(parser.result()).toEqual({
      inputTokens: 60, // 150 - 50 cached - 40 image input
      outputTokens: 110, // (1200 - 1120 image output) + 30 thoughts
      reasoningTokens: 30,
      cacheCreateTokens: 0,
      cacheReadTokens: 50,
      imageInputTokens: 40,
      imageOutputTokens: 1120,
    })
  })

  it('deduplicates SVG + flattened raster previews per candidate and ignores thought parts', () => {
    const paired = parseJsonUsage({
      candidates: [
        {
          content: {
            parts: [
              { thought: true, inlineData: { mimeType: 'image/png', data: 'THOUGHT_DRAFT' } },
              { inlineData: { mimeType: 'image/svg+xml', data: 'SVG_1' } },
              { inlineData: { mimeType: 'image/png', data: 'PREVIEW_1' } },
            ],
          },
        },
      ],
      usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 10 },
    })
    expect(paired.imageCount).toBe(1)

    const multi = parseJsonUsage({
      candidates: [
        {
          content: {
            parts: [
              { inlineData: { mimeType: 'image/svg+xml', data: 'SVG_A' } },
              { inlineData: { mimeType: 'image/png', data: 'RASTER_1' } },
              { inlineData: { mimeType: 'image/png', data: 'RASTER_2' } },
            ],
          },
        },
      ],
    })
    expect(multi.imageCount).toBe(2)

    const pureSvg = parseJsonUsage({
      candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/svg+xml', data: 'SVG_ONLY' } }] } }],
    })
    expect(pureSvg.imageCount).toBe(1)
  })

  it('parses Interactions API usage and counts image outputs from outputs or steps fallback', () => {
    const interactions = parseJsonUsage({
      interaction: {
        id: 'int_1',
        usage: {
          total_input_tokens: 300,
          total_output_tokens: 1500,
          total_cached_tokens: 100,
          total_thought_tokens: 50,
          input_tokens_by_modality: [{ modality: 'IMAGE', tokens: 60 }],
          output_tokens_by_modality: [{ modality: 'image', tokens: 1200 }],
        },
        outputs: [
          { type: 'image', mime_type: 'image/png', data: 'IMG_FINAL' },
          { type: 'image', mime_type: 'image/svg+xml', data: 'SVG_FINAL' },
        ],
        steps: [
          { outputs: [{ type: 'image', mime_type: 'image/png', data: 'IMG_STEP' }] },
        ],
      },
    })
    expect(interactions).toEqual({
      inputTokens: 140, // 300 - 100 cached - 60 image input
      outputTokens: 350, // (1500 - 1200 image output) + 50 thought
      reasoningTokens: 50,
      cacheCreateTokens: 0,
      cacheReadTokens: 100,
      imageInputTokens: 60,
      imageOutputTokens: 1200,
      imageCount: 1, // top-level outputs takes precedence and deduplicates raster + svg pair
    })

    const stepsOnly = parseJsonUsage({
      interaction: {
        id: 'int_2',
        steps: [
          { type: 'thought', outputs: [{ type: 'image', mime_type: 'image/png', data: 'THOUGHT_IMG' }] },
          { type: 'model', outputs: [{ type: 'image', mime_type: 'image/png', data: 'STEP_1' }] },
          { type: 'model', content: [{ type: 'image', mime_type: 'image/svg+xml', data: 'STEP_2_SVG' }] },
        ],
      },
    })
    expect(stepsOnly.imageCount).toBe(2)
  })
})

describe('Gemini opt-in search billing', () => {
  const config = { model: 'gemini-3.5-flash-lite', pricePer1k: 14 }
  const frame = { candidates: [
    { groundingMetadata: { webSearchQueries: [' first ', 'first', '', null, 3] } },
    { groundingMetadata: { webSearchQueries: ['second', 'first'] } },
  ] }
  it('deduplicates per response over all candidates and frames, retaining only counts and rate', () => {
    const parser = createStreamParser(config)
    parser.feed(frame)
    parser.feed(frame)
    parser.feed({ candidates: [{ grounding_metadata: { web_search_queries: [' third ', 'second'] } }] })
    expect(parser.result().geminiSearch).toEqual({ count: 3, pricePer1k: 14 })
    expect(parseJsonUsage(frame, config).geminiSearch).toEqual({ count: 2, pricePer1k: 14 })
    expect(parseJsonUsage(frame).geminiSearch).toBeUndefined()
    expect(parseJsonUsage(frame, { ...config, pricePer1k: 0 }).geminiSearch).toBeUndefined()
  })
  it('uses actual response models, excludes 2.x, conflicting models and image outputs', () => {
    const parser = createStreamParser(config)
    parser.feed({ ...frame, modelVersion: 'models/gemini-3.5-flash-lite' })
    parser.feed({ modelVersion: 'gemini-4-neon' })
    expect(parser.result().geminiSearch).toBeUndefined()
    expect(parseJsonUsage({ ...frame, modelVersion: 'gemini-2.5-flash' }, config).geminiSearch).toBeUndefined()
    expect(parseJsonUsage(frame, { ...config, model: 'gemini-2.5-flash' }).geminiSearch).toBeUndefined()
    expect(parseJsonUsage({ candidates: [...frame.candidates,
      { content: { parts: [{ inlineData: { mimeType: 'image/png', data: 'abcd' } }] } },
    ] }, config).geminiSearch).toBeUndefined()
  })
})
