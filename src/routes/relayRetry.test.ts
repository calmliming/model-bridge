import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { config } from '../config'
import {
  classifyBufferedResponsesFailure,
  classifyMidStreamTerminalFailure,
  classifyUpstreamFailure,
  extractRequestedReasoningEffort,
  isCloudflareBotBlockResponse,
} from './relay'

const now = Date.parse('2026-10-26T10:00:00Z')
beforeEach(() => { vi.spyOn(Date, 'now').mockReturnValue(now) })
afterEach(() => { vi.restoreAllMocks() })
const overload = { code: 'server_is_overloaded', message: 'Our servers are currently overloaded. Please try again later.' }
const failed = (error: Record<string, unknown>) => `data: ${JSON.stringify({ type: 'response.failed', response: { error } })}\n\n`

describe('CN reset hint boundaries', () => {
  it.each([
    { code: '1305', message: '该模型当前访问量过大，请您稍后再试' },
    { code: 1305, message: 'Model is busy' },
    { message: '该模型当前访问量过大' },
  ])('uses the short cooldown for Zhipu platform overload: %j', async error => {
    const failure = await classifyUpstreamFailure('zhipu', Response.json({ error }, { status: 429 }))
    expect(failure).toMatchObject({ penalty: 'rate_limited', retryable: true, accountScoped: true,
      resetAt: now + config.CN_RATE_LIMIT_COOLDOWN_MS })
  })

  it('honors Zhipu retry hints and gives explicit quota exhaustion precedence over overload', async () => {
    const overload = { error: { code: '1305', message: '该模型当前访问量过大' } }
    const hinted = await classifyUpstreamFailure('zhipu', Response.json(overload, { status: 429, headers: { 'retry-after': '19' } }))
    expect(hinted.resetAt).toBe(now + 19_000)
    const exhausted = { error: { code: '1305', message: '该模型当前访问量过大，账户额度已耗尽' } }
    expect((await classifyUpstreamFailure('zhipu', Response.json(exhausted, { status: 429 }))).resetAt)
      .toBe(now + config.CN_QUOTA_EXHAUSTED_COOLDOWN_MS)
    expect((await classifyUpstreamFailure('qwen', Response.json(overload, { status: 429 }))).resetAt).toBeNull()
  })

  it('uses the short fallback for a Kimi Retry-After zero instead of a past deadline', async () => {
    const error = { error: { message: "You've reached your concurrent request limit. Please wait for your ongoing requests to finish and try again." } }
    const failure = await classifyUpstreamFailure('kimi', Response.json(error, { status: 403, headers: { 'retry-after': '0' } }))
    expect(failure.resetAt).toBe(now + config.CN_RATE_LIMIT_COOLDOWN_MS)
  })
  it('uses the quota fallback when an exhaustion reset timestamp is already past', async () => {
    const failure = await classifyUpstreamFailure('qwen', Response.json({ error: { message: '余额不足' } }, { status: 402, headers: { 'x-ratelimit-reset-requests': String((now - 1000) / 1000) } }))
    expect(failure.resetAt).toBe(now + config.CN_QUOTA_EXHAUSTED_COOLDOWN_MS)
  })
  it('respects a future provider hint even with the short fallback disabled', async () => {
    const previous = config.CN_RATE_LIMIT_COOLDOWN_MS
    config.CN_RATE_LIMIT_COOLDOWN_MS = 0
    try {
      const failure = await classifyUpstreamFailure('qwen', Response.json({ error: { message: '请求频率限制' } }, { status: 429, headers: { 'retry-after': '10' } }))
      expect(failure).toMatchObject({ penalty: 'rate_limited', resetAt: now + 10000 })
    } finally { config.CN_RATE_LIMIT_COOLDOWN_MS = previous }
  })
})

describe('request overload retry hints', () => {
  it.each([
    { code: 'context_length_exceeded', message: 'Token limit exceeded' },
    { code: 'invalid_encrypted_content', message: 'Request limit exceeded' },
    { type: 'invalid_request_error', message: 'Maximum context length exceeded' },
  ])('treats input errors as terminal before and after stream output: %j', async error => {
    const expected = { penalty: null, retryable: false }
    expect(await classifyUpstreamFailure('openai', Response.json({ error }, { status: 400 }))).toEqual(expected)
    expect(await classifyBufferedResponsesFailure('openai', failed(error))).toEqual(expected)
    expect(await classifyMidStreamTerminalFailure('openai', { type: 'response.failed', response: { error } })).toEqual(expected)
  })

  it.each<{ headers: Record<string, string>; delay: number }>([
    { headers: { 'retry-after': '6' }, delay: 6000 },
    { headers: { 'retry-after-ms': '7000' }, delay: 7000 },
    { headers: { 'retry-after': '6', 'retry-after-ms': '7000' }, delay: 6000 },
    { headers: { 'retry-after': 'Mon, 26 Oct 2026 10:00:07 GMT' }, delay: 7000 },
    { headers: { 'retry-after': '60' }, delay: 8000 },
    { headers: { 'retry-after-ms': '-1' }, delay: 0 },
    { headers: { 'retry-after': '-1', 'retry-after-ms': 'Infinity' }, delay: 0 },
    { headers: { 'retry-after': 'invalid', 'retry-after-ms': 'NaN' }, delay: 0 },
  ])('uses bounded request waits without persistent penalties: $headers', async ({ headers, delay }) => {
    for (const status of [429, 503]) {
      const result = await classifyUpstreamFailure('openai', Response.json({ error: overload }, { status, headers }), 'gpt-5.5')
      expect(result).toEqual({ penalty: null, retryable: true, transientResponse: true, retryDelayMs: delay })
    }
  })

  it.each(['error', 'response.error'])('reads nested hints at %s', async path => {
    const error = { ...overload, headers: { 'Retry-After-Ms': 7000 } }
    const body = path === 'error' ? { error } : { response: { error } }
    expect(await classifyUpstreamFailure('openai', Response.json(body, { status: 503 })))
      .toMatchObject({ penalty: null, retryDelayMs: 7000, transientResponse: true })
    expect(await classifyBufferedResponsesFailure('openai', failed(error)))
      .toMatchObject({ penalty: null, retryDelayMs: 7000, transientResponse: true })
  })

  it('preserves HTTP retry headers through buffered/stream terminal classification', async () => {
    expect(await classifyBufferedResponsesFailure('openai', failed(overload), 'gpt-5.5', new Headers({ 'retry-after': '6' })))
      .toMatchObject({ penalty: null, retryDelayMs: 6000, transientResponse: true })
  })

  it('keeps real quota limits account-scoped even if their message mentions overload', async () => {
    const result = await classifyUpstreamFailure('openai', Response.json({ error: {
      ...overload, code: 'usage_limit_reached', resets_in_seconds: 3600,
    } }, { status: 429, headers: { 'retry-after-ms': '7000' } }), 'gpt-5.5')
    expect(result).toMatchObject({ penalty: 'rate_limited', accountScoped: true })
    expect(result.transientResponse).not.toBe(true)
    expect(result.retryDelayMs).toBeUndefined()
  })

  it('does not reinterpret other providers or vague retry wording as OpenAI overload', async () => {
    expect(await classifyUpstreamFailure('claude', Response.json({ error: overload }, { status: 503 })))
      .toMatchObject({ penalty: 'rate_limited', modelScoped: true })
    expect(await classifyUpstreamFailure('openai', Response.json({ error: { message: 'try again later' } }, { status: 503 })))
      .toMatchObject({ penalty: 'rate_limited', modelScoped: true })
  })

  it.each<{ headers: Record<string, string>; body: unknown }>([
    { headers: { 'retry-after-ms': '7000' }, body: { error: { code: 'rate_limit_exceeded' } } },
    { headers: {}, body: { error: { code: 'rate_limit_exceeded', headers: { 'Retry-After': '7' } } } },
    { headers: {}, body: { response: { error: { code: 'rate_limit_exceeded', headers: { 'retry-after-ms': '7000' } } } } },
  ])('also parses hints for ordinary rate-limit cooldowns', async ({ headers, body }) => {
    expect(await classifyUpstreamFailure('openai', Response.json(body, { status: 429, headers }), 'gpt-5.5'))
      .toMatchObject({ penalty: 'rate_limited', resetAt: now + 7000 })
  })

  it('does not retry policy errors or a failure after actual content', async () => {
    expect(await classifyBufferedResponsesFailure('openai', failed({ ...overload, code: 'cyber_policy' })))
      .toEqual({ penalty: null, retryable: false })
    const output = 'data: {"type":"response.function_call_arguments.done","arguments":""}\n\n'
    expect(await classifyBufferedResponsesFailure('openai', output + failed(overload))).toBeNull()
    const empty = 'data: {"type":"response.output_item.added","item":{"type":"message","content":[]}}\n\n'
    expect(await classifyBufferedResponsesFailure('openai', empty + failed(overload)))
      .toMatchObject({ retryable: true, penalty: null, transientResponse: true })
  })
})

describe('Cloudflare 1010 classification', () => {
  it.each([
    'error code: 1010', '<html>Error code: 1010 quota exceeded</html>',
    '{"cloudflare_error":true,"code":1010,"message":"quota exceeded"}',
    '{"errors":[{"Cloudflare_Error":true,"error_code":"1010"}]}',
    '{"error_name":"browser_signature_banned"}',
  ])('rotates accounts without penalty for %s', async text => {
    expect(isCloudflareBotBlockResponse(text)).toBe(true)
    for (const provider of ['openai', 'sub2api', 'claude', 'gemini', 'antigravity']) {
      expect(await classifyUpstreamFailure(provider, new Response(text, { status: 403 })))
        .toEqual({ penalty: null, retryable: true, accountScoped: true })
    }
  })

  it.each([
    '{"message":"error code: 1010"}', '{"error":{"code":1010,"message":"account banned"}}',
    '{"cloudflare_error":"true","code":1010}', '{"cloudflare_error":true,"code":1011}',
    'error code: 10100', '{"code":1010',
  ])('does not exempt unrelated or malformed responses: %s', async text => {
    expect(isCloudflareBotBlockResponse(text)).toBe(false)
    expect(await classifyUpstreamFailure('openai', new Response(text, { status: 403 })))
      .toEqual({ penalty: null, retryable: false })
  })
})

describe('HTTP 408 timeout failover, mid-stream terminal classification, and per-turn effort', () => {
  it('marks upstream HTTP 408 Request Timeout as retryable with error penalty', async () => {
    for (const provider of ['openai', 'claude', 'gemini', 'antigravity']) {
      expect(await classifyUpstreamFailure(provider, new Response('timeout', { status: 408 })))
        .toEqual({ penalty: 'error', retryable: true })
    }
  })

  it('classifies post-output mid-stream terminal errors for account side effects while keeping policy errors penalty-free', async () => {
    const quotaFailure = await classifyMidStreamTerminalFailure('openai', {
      type: 'response.failed',
      response: { error: { code: 'usage_limit_reached', message: 'usage limit reached', resets_in_seconds: 1800 } },
    }, 'gpt-6.2-sol')
    expect(quotaFailure).toMatchObject({ penalty: 'rate_limited', accountScoped: true, resetAt: now + 1800_000 })

    const revoked = await classifyMidStreamTerminalFailure('openai', {
      type: 'error',
      error: { code: 'token_revoked', status: 401, message: 'revoked' },
    }, 'gpt-6.2-sol')
    expect(revoked).toMatchObject({ disable: true })

    const claudeRateLimit = await classifyMidStreamTerminalFailure('claude', {
      type: 'error',
      error: { type: 'rate_limit_error', message: 'rate limited' },
    }, 'claude-sonnet-5')
    expect(claudeRateLimit).toMatchObject({ penalty: 'rate_limited' })

    const policy = await classifyMidStreamTerminalFailure('openai', {
      type: 'response.failed',
      response: { error: { code: 'cyber_policy', message: 'blocked by policy' } },
    }, 'gpt-6.2-sol')
    expect(policy).toEqual({ penalty: null, retryable: false })
  })

  it('prefers the latest input configuration_update effort over top-level reasoning.effort', () => {
    expect(extractRequestedReasoningEffort({
      reasoning: { effort: 'low' },
      input: [
        { type: 'message', role: 'user', content: 'turn 1' },
        { type: 'configuration_update', reasoning: { effort: 'medium' } },
        { type: 'configuration_update', reasoning: { effort: 'xhigh' } },
      ],
    })).toBe('xhigh')
    expect(extractRequestedReasoningEffort({ reasoning: { effort: 'high' }, input: 'hi' })).toBe('high')
    expect(extractRequestedReasoningEffort({ reasoning_effort: 'medium' })).toBe('medium')
    expect(extractRequestedReasoningEffort({ input: 'hi' })).toBeNull()
  })
})

describe('Sub2API v0.2.30-v0.2.31 rate-limit and stream error regressions', () => {
  it('parses Zhipu 1308/1310 Beijing reset timestamps for quota exhaustion cooldowns', async () => {
    const body = {
      error: {
        code: '1308',
        message: '已达到 5 小时使用上限，您的限额将在 2026-10-27 18:30:00 重置',
      },
    }
    const failure = await classifyUpstreamFailure('zhipu', Response.json(body, { status: 429 }))
    expect(failure).toMatchObject({
      penalty: 'rate_limited',
      retryable: true,
      accountScoped: true,
      resetAt: Date.parse('2026-10-27T18:30:00+08:00'),
    })

    // Unparseable or out-of-range (>35d) timestamp falls back to CN quota exhaustion cooldown.
    const farFuture = {
      error: {
        code: '1310',
        message: '已达到每周使用上限，将于 2027-01-15 00:00:00 重置',
      },
    }
    expect((await classifyUpstreamFailure('zhipu', Response.json(farFuture, { status: 429 }))).resetAt)
      .toBe(now + config.CN_QUOTA_EXHAUSTED_COOLDOWN_MS)
  })

  it('treats Kimi engine_overloaded_error 429 as a short CN frequency cooldown', async () => {
    const failure = await classifyUpstreamFailure('kimi', Response.json({
      error: { type: 'engine_overloaded_error', message: 'The engine is currently overloaded, please try again later.' },
    }, { status: 429 }))
    expect(failure).toMatchObject({
      penalty: 'rate_limited',
      retryable: true,
      accountScoped: true,
      resetAt: now + config.CN_RATE_LIMIT_COOLDOWN_MS,
    })
  })

  it('rounds sub-second Gemini 429 reset hints (ms/us/ns) up to 1s instead of falling back to a long cooldown', async () => {
    for (const delay of ['500ms', '250us', '120µs', '900000ns']) {
      const failure = await classifyUpstreamFailure('gemini', Response.json({
        error: {
          status: 'RESOURCE_EXHAUSTED',
          message: `Quota exceeded. Please retry in ${delay}.`,
          details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: delay }],
        },
      }, { status: 429 }), 'gemini-3.8-flash')
      expect(failure).toMatchObject({
        penalty: 'rate_limited',
        retryable: true,
        resetAt: now + 1000,
      })
    }
  })

  it('treats deterministic OpenAI stream client errors as non-retryable without account penalty', async () => {
    const error = { code: 'invalid_image_format', message: 'You uploaded an unsupported image.' }
    expect(await classifyBufferedResponsesFailure('openai', failed(error))).toEqual({ penalty: null, retryable: false })
    expect(await classifyMidStreamTerminalFailure('openai', { type: 'response.failed', response: { error } }))
      .toEqual({ penalty: null, retryable: false })
  })
})

it('recognizes persistent effort only for GPT-6.3 and respects explicit per-turn changes', () => {
  const req = { model: 'gpt-6.3-astra', reasoning: { experimental: { persistent: { deadline: '24h' } } } }
  expect(extractRequestedReasoningEffort(req)).toBe('persistent')
  expect(extractRequestedReasoningEffort(req, 'gpt-6.2-astra')).toBeNull()
  expect(extractRequestedReasoningEffort({ model: req.model, reasoning_effort: 'disabled' })).toBe('persistent')
  expect(extractRequestedReasoningEffort({ ...req, input: [{ type: 'configuration_update', reasoning: { effort: 'xhigh' } }] })).toBe('xhigh')
})
