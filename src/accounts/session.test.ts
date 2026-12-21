import { randomUUID } from 'node:crypto'
import Redis from 'ioredis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as redisStore from '../store/redis'

import {
  bindStickyAccount,
  computeSessionInfo,
  clearStickyAccount,
  computeSessionKey,
  getStickyAccountId,
  resetStickyBindings,
  rollbackStickyAccount,
} from './session'

afterEach(() => resetStickyBindings())

describe('sticky bindings', () => {
  it('returns the bound account within its TTL', async () => {
    await bindStickyAccount('s1', 'acc-a', null, 1_000)
    expect(await getStickyAccountId('s1', 2_000)).toBe('acc-a')
  })

  it('expires a binding after the TTL window', async () => {
    await bindStickyAccount('s1', 'acc-a', null, 0)
    // 30 min TTL — just past it.
    expect(await getStickyAccountId('s1', 30 * 60_000 + 1)).toBeNull()
  })

  it('rebinding refreshes the account and TTL', async () => {
    await bindStickyAccount('s1', 'acc-a', null, 0)
    await bindStickyAccount('s1', 'acc-b', 'acc-a', 10_000)
    expect(await getStickyAccountId('s1', 30 * 60_000 + 1)).toBe('acc-b')
  })

  it.each([null, 'acc-a'])('ignores late writes from a request that observed %s, including its TTL refresh', async observed => {
    await bindStickyAccount('s1', 'acc-a', null, 0)
    await bindStickyAccount('s1', 'acc-b', 'acc-a', 100)
    await bindStickyAccount('s1', 'acc-a', observed, 1_000)
    await clearStickyAccount('s1', 'acc-a')
    expect(await getStickyAccountId('s1', 1_001)).toBe('acc-b')
    expect(await getStickyAccountId('s1', 100 + 30 * 60_000)).toBeNull()
  })

  it('refreshes a serving account and treats an expired binding as absent', async () => {
    await bindStickyAccount('s1', 'acc-a', null, 0)
    await bindStickyAccount('s1', 'acc-a', null, 100)
    expect(await getStickyAccountId('s1', 30 * 60_000)).toBe('acc-a')
    await bindStickyAccount('s1', 'acc-b', null, 100 + 30 * 60_000)
    expect(await getStickyAccountId('s1', 101 + 30 * 60_000)).toBe('acc-b')
  })

  it('clearStickyAccount drops the binding', async () => {
    await bindStickyAccount('s1', 'acc-a', null, 0)
    await clearStickyAccount('s1', 'acc-a')
    expect(await getStickyAccountId('s1', 1)).toBeNull()
  })

  it('returns null for an unknown session', async () => {
    expect(await getStickyAccountId('nope')).toBeNull()
  })

  it.runIf(process.env.TEST_REDIS_URL)('preserves concurrent Redis rebinds and their TTL', async () => {
    const url = new URL(process.env.TEST_REDIS_URL!)
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) throw new Error('TEST_REDIS_URL must be local')
    const redis = new Redis(url.toString())
    const peer = redis.duplicate()
    const session = `test-${randomUUID()}`
    const key = `mb:sticky:${session}`
    const store = vi.spyOn(redisStore, 'getRedis').mockReturnValue(redis)
    try {
      await bindStickyAccount(session, 'a', null)
      expect(await peer.get(key)).toBe('a')
      await bindStickyAccount(session, 'b', 'a')
      expect(await peer.get(key)).toBe('b')

      // Another instance takes ownership while the old request is still running.
      await peer.set(key, 'c', 'PX', 30_000)
      await bindStickyAccount(session, 'b', 'a')
      await clearStickyAccount(session, 'b')
      expect(await getStickyAccountId(session)).toBe('c')
      const ttl = await peer.pttl(key)
      expect(ttl).toBeGreaterThan(0)
      expect(ttl).toBeLessThanOrEqual(30_000)

      await bindStickyAccount(session, 'c', 'c')
      expect(await peer.pttl(key)).toBeGreaterThan(30_000)
      await clearStickyAccount(session, 'c')
      expect(await peer.get(key)).toBeNull()
    } finally {
      store.mockRestore()
      redis.disconnect()
      peer.disconnect()
    }
  })
})

describe('computeSessionKey', () => {
  it.each(['input', 'messages'])('ignores later system reminders in %s while keeping the leading prefix', async field => {
    const prefix = [{ role: 'system', content: 'System' }, { role: 'developer', content: 'Repo rules' }]
    const first = { role: 'user', content: 'Fix the bug' }
    const body = { model: 'gpt-6.1-sol', instructions: 'Top-level rules', tools: [{ type: 'function', name: 'shell' }], [field]: [...prefix, first] }
    const key = computeSessionKey('openai', 'stable-tools', {}, body)!
    await bindStickyAccount(key, 'original-account', null)
    for (const tail of [
      [{ role: 'assistant', content: 'Working' }, { role: 'developer', content: 'New reminder' }],
      [{ type: 'function_call', call_id: 'call-1', name: 'shell', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call-1', output: 'Done' }, { role: 'system', content: 'Continue' }],
    ]) {
      const next = computeSessionKey('openai', 'stable-tools', {}, { ...body, [field]: [...prefix, first, ...tail] })!
      expect(next).toBe(key)
      expect(await getStickyAccountId(next)).toBe('original-account')
    }
    expect(computeSessionKey('openai', 'stable-tools', {}, { ...body, [field]: [{ role: 'system', content: 'Different' }, first] })).not.toBe(key)
    expect(computeSessionKey('openai', 'stable-tools', {}, { ...body, instructions: 'Different' })).not.toBe(key)
    expect(computeSessionKey('openai', 'stable-tools', {}, { ...body, [field]: [...prefix, { ...first, content: 'Another task' }] })).not.toBe(key)
  })

  it.each([{ type: 'function_call_output', call_id: 'call-1', output: 'Done' }, { type: 'reasoning', summary: [] }])(
    'closes the Responses instruction prefix at a tool/history item: %j', history => {
      const input = [history, { role: 'user', content: 'Task' }]
      expect(computeSessionKey('openai', 'k1', {}, { input }))
        .toBe(computeSessionKey('openai', 'k1', {}, { input: [history, { role: 'developer', content: 'Reminder' }, input[1]] }))
    },
  )

  it('prefers an explicit session header', () => {
    const key = computeSessionKey('claude', 'k1', { 'x-session-id': 'conv-42' }, {})
    expect(key).toBe('claude:k1:h:conv-42')
  })

  it('accepts OpenAI-style conversation_id as an explicit session header', () => {
    const info = computeSessionInfo('openai', 'k1', { conversation_id: 'conv-99' }, {})
    expect(info).toMatchObject({
      key: 'openai:k1:h:conv-99',
      source: 'header',
    })
    expect(info?.hash).toMatch(/^[0-9a-f]{16}$/)
  })

  it('accepts the hyphenated Codex session-id header', () => {
    const info = computeSessionInfo('openai', 'k1', { 'session-id': 'codex-session-7' }, {})
    expect(info).toMatchObject({
      key: 'openai:k1:h:codex-session-7',
      source: 'header',
    })
  })

  it('prefers session-id over the legacy session_id spelling', () => {
    const key = computeSessionKey('openai', 'k1', {
      'session-id': 'current-session',
      session_id: 'legacy-session',
    }, {})
    expect(key).toBe('openai:k1:h:current-session')
  })

  it('uses prompt_cache_key when no explicit header is present', () => {
    const key = computeSessionKey('openai', 'k1', {}, {
      prompt_cache_key: 'cache-session-1',
      input: 'hello',
    })
    expect(key).toBe('openai:k1:p:cache-session-1')
  })

  it('keeps explicit headers ahead of prompt_cache_key', () => {
    const key = computeSessionKey('openai', 'k1', { session_id: 'header-session' }, {
      prompt_cache_key: 'body-session',
    })
    expect(key).toBe('openai:k1:h:header-session')
  })

  it('prefers Grok prompt_cache_key over its transient conversation header', () => {
    const key = computeSessionKey('grok', 'k1', { 'x-grok-conv-id': 'turn-summary' }, {
      prompt_cache_key: 'parent-session',
    })
    expect(key).toBe('grok:k1:p:parent-session')
  })

  it('uses a structured Grok metadata session when no prompt key is present', () => {
    const info = computeSessionInfo('grok', 'k1', { 'x-grok-conv-id': 'side-call' }, {
      metadata: { user_id: JSON.stringify({ session_id: 'parent-session' }) },
    })
    expect(info).toMatchObject({ key: 'grok:k1:m:parent-session', source: 'metadata' })
  })

  it('accepts the Claude Code session header', () => {
    const info = computeSessionInfo('sub2api', 'k1', { 'x-claude-code-session-id': 'cc-session' }, {})
    expect(info).toMatchObject({ key: 'sub2api:k1:h:cc-session', source: 'header' })
  })

  it.each(['claude', 'sub2api'])('uses the Claude Code metadata session for %s in both user_id formats', (provider) => {
    const session = '6f1c2d3e-4a5b-4c6d-8e7f-90a1b2c3d4e5'
    const formats = [
      JSON.stringify({ device_id: 'device', account_uuid: '', session_id: session }),
      `user_${'a'.repeat(64)}_account__session_${session}`,
    ]
    for (const userId of formats) {
      expect(computeSessionInfo(provider, 'k1', {}, {
        metadata: { user_id: userId },
        messages: [{ role: 'user', content: 'hi' }],
      })).toMatchObject({ key: `${provider}:k1:m:${session}`, source: 'metadata' })
    }
  })

  it('ignores Claude Code billing signatures when fingerprinting a conversation', () => {
    const turn = (cch: string, messages: unknown[]) => ({
      system: [
        { type: 'text', text: `x-anthropic-billing-header: cc_version=2.1.70.abc; cc_entrypoint=cli; cch=${cch};` },
        { type: 'text', text: "You are Claude Code, Anthropic's official CLI for Claude." },
      ],
      messages,
    })
    const first = [{ role: 'user', content: 'hello' }]
    const k1 = computeSessionKey('sub2api', 'k1', {}, turn('11111', first))
    const k2 = computeSessionKey('sub2api', 'k1', {}, turn('22222', [
      ...first, { role: 'assistant', content: 'hi' }, { role: 'user', content: 'next' },
    ]))
    expect(k1).toMatch(/^sub2api:k1:f:/)
    expect(k1).toBe(k2)
  })

  it('is stable across turns of the same Anthropic conversation', () => {
    const turn1 = {
      system: 'You are a helpful assistant.',
      messages: [{ role: 'user', content: 'Write a function' }],
    }
    const turn2 = {
      system: 'You are a helpful assistant.',
      messages: [
        { role: 'user', content: 'Write a function' },
        { role: 'assistant', content: 'sure' },
        { role: 'user', content: 'now add error handling' },
      ],
    }
    const k1 = computeSessionKey('claude', 'k1', {}, turn1)
    const k2 = computeSessionKey('claude', 'k1', {}, turn2)
    expect(k1).not.toBeNull()
    expect(k1).toBe(k2)
  })

  it('differs across API keys for the same conversation', () => {
    const body = { messages: [{ role: 'user', content: 'hi' }] }
    expect(computeSessionKey('claude', 'k1', {}, body)).not.toBe(
      computeSessionKey('claude', 'k2', {}, body),
    )
  })

  it('differs across distinct conversations', () => {
    const a = computeSessionKey('claude', 'k1', {}, { messages: [{ role: 'user', content: 'topic A' }] })
    const b = computeSessionKey('claude', 'k1', {}, { messages: [{ role: 'user', content: 'topic B' }] })
    expect(a).not.toBe(b)
  })

  it('handles Anthropic block-array content', () => {
    const key = computeSessionKey('claude', 'k1', {}, {
      system: [{ type: 'text', text: 'sys' }],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    })
    expect(key).toMatch(/^claude:k1:f:/)
  })

  it('fingerprints OpenAI Responses input (string and array)', () => {
    const strKey = computeSessionKey('openai', 'k1', {}, { instructions: 'sys', input: 'hello' })
    const arrKey = computeSessionKey('openai', 'k1', {}, {
      instructions: 'sys',
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'hello' }] }],
    })
    expect(strKey).toMatch(/^openai:k1:f:/)
    expect(arrKey).toMatch(/^openai:k1:f:/)
  })

  it('uses OpenAI developer/system messages and the first user as a stable content anchor', () => {
    const turn1 = computeSessionKey('openai', 'k1', {}, {
      model: 'gpt-5',
      messages: [
        { role: 'developer', content: 'follow repo style' },
        { role: 'user', content: 'fix scheduler' },
      ],
      tools: [{ type: 'function', function: { name: 'search' } }],
    })
    const turn2 = computeSessionKey('openai', 'k1', {}, {
      model: 'gpt-5',
      messages: [
        { role: 'developer', content: 'follow repo style' },
        { role: 'user', content: 'fix scheduler' },
        { role: 'assistant', content: 'done' },
        { role: 'user', content: 'continue' },
      ],
      tools: [{ function: { name: 'search' }, type: 'function' }],
    })
    expect(turn1).toMatch(/^openai:k1:f:/)
    expect(turn1).toBe(turn2)
  })

  it('separates otherwise identical conversations when model or tools differ', () => {
    const base = {
      messages: [{ role: 'user', content: 'same task' }],
      tools: [{ type: 'function', function: { name: 'search' } }],
    }
    const modelA = computeSessionKey('openai', 'k1', {}, { ...base, model: 'gpt-5' })
    const modelB = computeSessionKey('openai', 'k1', {}, { ...base, model: 'gpt-5-mini' })
    const toolsB = computeSessionKey('openai', 'k1', {}, {
      ...base,
      model: 'gpt-5',
      tools: [{ type: 'function', function: { name: 'shell' } }],
    })
    expect(modelA).not.toBe(modelB)
    expect(modelA).not.toBe(toolsB)
  })

  it('fingerprints Gemini contents / systemInstruction', () => {
    const key = computeSessionKey('gemini', 'k1', {}, {
      systemInstruction: { parts: [{ text: 'sys' }] },
      contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
    })
    expect(key).toMatch(/^gemini:k1:f:/)
  })

  it('returns null when no fingerprint can be derived', () => {
    expect(computeSessionKey('claude', 'k1', {}, {})).toBeNull()
    expect(computeSessionKey('claude', 'k1', {}, { model: 'x', stream: true })).toBeNull()
  })

  it('derives sticky session keys from previous_interaction_id for gemini and sub2api', () => {
    expect(computeSessionInfo('gemini', 'k1', {}, { previous_interaction_id: 'int_abc123' })).toMatchObject({
      key: 'gemini:k1:i:int_abc123',
      source: 'metadata',
    })
    expect(computeSessionInfo('sub2api', 'k1', {}, { previous_interaction_id: 'int_abc123' })).toMatchObject({
      key: 'sub2api:k1:i:int_abc123',
      source: 'metadata',
    })
    expect(computeSessionInfo('openai', 'k1', {}, { previous_interaction_id: 'int_abc123' })).toBeNull()
  })

  it('rolls back tentative sticky bindings via CAS without clobbering concurrent rebinds', async () => {
    // New binding (previous = null) rolls back to deleted when still matching failedAccountId.
    await bindStickyAccount('rb-1', 'acc-bad', null, 1_000)
    await rollbackStickyAccount('rb-1', 'acc-bad', null, 2_000)
    expect(await getStickyAccountId('rb-1', 2_000)).toBeNull()

    // Rebind (previous = acc-good) rolls back to acc-good when still matching acc-bad.
    await bindStickyAccount('rb-2', 'acc-good', null, 1_000)
    await bindStickyAccount('rb-2', 'acc-bad', 'acc-good', 2_000)
    await rollbackStickyAccount('rb-2', 'acc-bad', 'acc-good', 3_000)
    expect(await getStickyAccountId('rb-2', 3_000)).toBe('acc-good')

    // Concurrent switch to acc-new must NOT be overwritten by stale rollback of acc-bad.
    await bindStickyAccount('rb-3', 'acc-good', null, 1_000)
    await bindStickyAccount('rb-3', 'acc-bad', 'acc-good', 2_000)
    await bindStickyAccount('rb-3', 'acc-new', 'acc-bad', 3_000)
    await rollbackStickyAccount('rb-3', 'acc-bad', 'acc-good', 4_000)
    expect(await getStickyAccountId('rb-3', 4_000)).toBe('acc-new')
  })
})
