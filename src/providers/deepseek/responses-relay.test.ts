import { afterEach, describe, expect, it, vi } from 'vitest'
import { normalizeDeepseekResponsesBody, relayDeepseekResponses } from './responses-relay'

afterEach(() => vi.unstubAllGlobals())

describe('normalizeDeepseekResponsesBody', () => {
  it('preserves V4.1 Flash multimodal input and tool parameters on the wire', async () => {
    const fetchMock = vi.fn(async () => new Response('{}'))
    vi.stubGlobal('fetch', fetchMock)
    const body = {
      model: 'deepseek-flash',
      input: [{ role: 'user', content: [{ type: 'input_image', image_url: 'https://example.com/chart.png' }] }],
      tools: [{ type: 'web_search' }],
      reasoning: { effort: 'max' },
      stream: false,
    }
    await relayDeepseekResponses('sk-test', body)
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(JSON.parse(String(init.body))).toEqual(body)
  })

  it('preserves V4 Pro and keeps native Responses tools intact', () => {
    const out = normalizeDeepseekResponsesBody({
      model: 'deepseek-v4-pro',
      input: 'search the docs',
      tools: [{ type: 'web_search' }, { type: 'custom', name: 'apply_patch' }],
      user: 'client-user',
      stream: false,
    })
    expect(out).toMatchObject({
      model: 'deepseek-v4-pro',
      stream: false,
      tools: [{ type: 'web_search' }, { type: 'custom', name: 'apply_patch' }],
      user: 'client-user',
    })
  })

  it('calls the native Responses URL as JSON for non-streaming requests', async () => {
    const fetchMock = vi.fn(async () => new Response('data: {}\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    }))
    vi.stubGlobal('fetch', fetchMock)

    await relayDeepseekResponses('sk-test', { model: 'deepseek-v4-pro', input: 'hi' })

    expect(fetchMock).toHaveBeenCalledOnce()
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://api.deepseek.com/v1/responses')
    expect(init.headers).toMatchObject({ authorization: 'Bearer sk-test', accept: 'application/json' })
    expect(JSON.parse(String(init.body))).toMatchObject({ model: 'deepseek-v4-pro', stream: false })
  })

  it('requests SSE when the client enables streaming', async () => {
    const fetchMock = vi.fn(async () => new Response('data: {}\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    }))
    vi.stubGlobal('fetch', fetchMock)

    await relayDeepseekResponses('sk-test', {
      model: 'deepseek-v4-flash',
      input: 'hi',
      stream: true,
    })

    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(init.headers).toMatchObject({ accept: 'text/event-stream' })
    expect(JSON.parse(String(init.body))).toMatchObject({ stream: true })
  })

  it('drops relay-stamped reasoning before it reaches DeepSeek', () => {
    const user = { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'next' }] }
    const out = normalizeDeepseekResponsesBody({ model: 'deepseek-v4-pro', input: [
      { type: 'reasoning', id: 'rs_qwen', summary: [], encrypted_content: 'mb1:dGhpbms=' }, user,
    ] })
    expect(out.input).toEqual([user])
  })

  it('normalizes input_image parts to image_url and strips duplicate url fields', () => {
    const out = normalizeDeepseekResponsesBody({
      model: 'deepseek-flash',
      input: [
        {
          type: 'message',
          role: 'user',
          content: [
            {
              type: 'input_image',
              image_url: { url: 'data:image/png;base64,AAA' },
              url: 'data:image/png;base64,AAA',
              detail: 'high',
            },
            {
              type: 'input_image',
              url: 'https://example.com/only-url.png',
            },
          ],
        },
      ],
    })
    expect(out.input).toEqual([
      {
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_image', image_url: 'data:image/png;base64,AAA', detail: 'high' },
          { type: 'input_image', image_url: 'https://example.com/only-url.png' },
        ],
      },
    ])
  })

  it('clamps out-of-range temperature on Responses requests to [0, 1.99]', () => {
    expect(normalizeDeepseekResponsesBody({ model: 'deepseek-v4-pro', input: 'hi', temperature: 2 }).temperature).toBe(1.99)
    expect(normalizeDeepseekResponsesBody({ model: 'deepseek-v4-pro', input: 'hi', temperature: -1 }).temperature).toBe(0)
    expect(normalizeDeepseekResponsesBody({ model: 'deepseek-v4-pro', input: 'hi', temperature: 0.7 }).temperature).toBe(0.7)
  })
})
