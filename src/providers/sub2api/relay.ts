import { fetchWithConnectTimeout } from '../../http/upstream'
import type { IncomingHttpHeaders } from 'node:http'
import { withoutRelayReasoningItems } from '../chatResponsesStream'
import { claudeProtocolHeaders } from '../claude/headers'
import { normalizeClaude56Controls } from '../claude/relay'
import { removePlaceholderTools } from '../openai/responseFields'

const DEFAULT_ANTHROPIC_VERSION = '2023-06-01'
// Sub2API is a relay-to-relay gateway that may route requests through its own
// backend pool. Stream responses can take longer than the default 10s connect
// timeout, especially when upstream models are processing large contexts.
const SUB2API_TIMEOUT_MS = 60_000
// Sub2API skips its OAuth mimicry, which moves the client's system prompt into
// messages and so breaks its prompt-cache prefix, only for requests it
// recognizes as Claude Code: a claude-cli User-Agent plus a parseable
// metadata.user_id. Releases before v0.1.166 have no body-based fallback, so
// without these headers every proxied Claude Code turn rewrites the cache.
const CLAUDE_CODE_IDENTITY_HEADERS = ['user-agent', 'x-app', 'x-claude-code-session-id']

export function normalizeSub2ApiBaseUrl(raw: string | null | undefined): string {
  const base = raw?.trim().replace(/\/+$/, '')
  if (!base) throw new Error('Sub2API account has no Base URL')
  try {
    const url = new URL(base)
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.search || url.hash || url.username || url.password) {
      throw new Error('invalid protocol')
    }
    const normalized = url.toString().replace(/\/+$/, '')
    return normalized.replace(/\/(?:v1|v1beta)$/, '')
  } catch {
    throw new Error('Sub2API account Base URL is invalid')
  }
}

/** Native Gemini gateway path, including Sub2API's /antigravity prefix when configured. */
export function relaySub2ApiGemini(
  apiKey: string,
  baseUrl: string | null,
  body: Record<string, unknown>,
  model: string,
  action: string,
): Promise<Response> {
  const streaming = action === 'streamGenerateContent'
  const path = `/v1beta/models/${encodeURIComponent(model)}:${action}${streaming ? '?alt=sse' : ''}`
  return fetchWithConnectTimeout(endpoint(baseUrl, path), {
    method: 'POST',
    headers: { ...jsonHeaders(apiKey, streaming ? 'text/event-stream' : 'application/json'), 'x-goog-api-key': apiKey },
    body: JSON.stringify(body),
  }, SUB2API_TIMEOUT_MS)
}

/** Gemini Interactions API (`POST /v1beta/interactions`) via a Sub2API upstream gateway. */
export function relaySub2ApiGeminiInteractions(
  apiKey: string,
  baseUrl: string | null,
  body: Record<string, unknown>,
): Promise<Response> {
  const streaming = body.stream === true
  return fetchWithConnectTimeout(endpoint(baseUrl, '/v1beta/interactions'), {
    method: 'POST',
    headers: { ...jsonHeaders(apiKey, streaming ? 'text/event-stream' : 'application/json'), 'x-goog-api-key': apiKey },
    body: JSON.stringify(body),
  }, SUB2API_TIMEOUT_MS)
}

function endpoint(baseUrl: string | null, path: string): string {
  return `${normalizeSub2ApiBaseUrl(baseUrl)}${path}`
}

function unsupportedAntigravityProtocol(baseUrl: string | null): Response | null {
  if (!normalizeSub2ApiBaseUrl(baseUrl).endsWith('/antigravity')) return null
  return new Response(JSON.stringify({ error: {
    type: 'invalid_request_error', code: 'antigravity_endpoint_unsupported',
    message: 'Antigravity 专用入口支持 Messages 和 Gemini 原生协议。Chat Completions / Responses 请使用 Sub2API 根地址，并在上游将 Key 绑定到 Antigravity 分组。',
  } }), { status: 400, headers: { 'content-type': 'application/json' } })
}

function jsonHeaders(apiKey: string, accept: string): Record<string, string> {
  return {
    authorization: `Bearer ${apiKey}`,
    'x-api-key': apiKey,
    'content-type': 'application/json',
    accept,
  }
}

function claudeCodeIdentityHeaders(headers: IncomingHttpHeaders): Record<string, string> {
  const forwarded: Record<string, string> = {}
  for (const name of CLAUDE_CODE_IDENTITY_HEADERS) {
    const value = headers[name]
    if (value !== undefined) forwarded[name] = Array.isArray(value) ? value.join(',') : value
  }
  return forwarded
}

export function relaySub2ApiMessages(
  apiKey: string,
  baseUrl: string | null,
  body: Record<string, unknown>,
  clientHeaders: IncomingHttpHeaders = {},
): Promise<Response> {
  return fetchWithConnectTimeout(endpoint(baseUrl, '/v1/messages'), {
    method: 'POST',
    headers: {
      ...jsonHeaders(apiKey, body.stream === true ? 'text/event-stream' : 'application/json'),
      'anthropic-version': DEFAULT_ANTHROPIC_VERSION,
      ...claudeProtocolHeaders(clientHeaders),
      ...claudeCodeIdentityHeaders(clientHeaders),
    },
    body: JSON.stringify(normalizeClaude56Controls(body)),
  }, SUB2API_TIMEOUT_MS)
}

export function relaySub2ApiChatCompletions(
  apiKey: string,
  baseUrl: string | null,
  body: Record<string, unknown>,
): Promise<Response> {
  const unsupported = unsupportedAntigravityProtocol(baseUrl)
  if (unsupported) return Promise.resolve(unsupported)
  const upstreamBody = { ...body }
  if (upstreamBody.stream === true) {
    const streamOptions =
      upstreamBody.stream_options && typeof upstreamBody.stream_options === 'object'
        ? (upstreamBody.stream_options as Record<string, unknown>)
        : {}
    upstreamBody.stream_options = { ...streamOptions, include_usage: true }
  }

  return fetchWithConnectTimeout(endpoint(baseUrl, '/v1/chat/completions'), {
    method: 'POST',
    headers: jsonHeaders(
      apiKey,
      upstreamBody.stream === true ? 'text/event-stream' : 'application/json',
    ),
    body: JSON.stringify(upstreamBody),
  }, SUB2API_TIMEOUT_MS)
}

export function relaySub2ApiResponses(
  apiKey: string,
  baseUrl: string | null,
  body: Record<string, unknown>,
): Promise<Response> {
  const unsupported = unsupportedAntigravityProtocol(baseUrl)
  if (unsupported) return Promise.resolve(unsupported)
  const upstreamBody = { ...body, stream: true,
    ...(body.input !== undefined ? { input: withoutRelayReasoningItems(body.input) } : {}) }
  removePlaceholderTools(upstreamBody)
  return fetchWithConnectTimeout(endpoint(baseUrl, '/v1/responses'), {
    method: 'POST',
    headers: jsonHeaders(apiKey, 'text/event-stream'),
    body: JSON.stringify(upstreamBody),
  }, SUB2API_TIMEOUT_MS)
}
