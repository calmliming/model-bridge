import { readBoundedText } from '../http/bodyLimits'
import { fetchAccountMetadata as fetchGeminiAccountMetadata } from '../providers/gemini/oauth'
import { fetchAccountMetadata as fetchAntigravityMetadata } from '../providers/antigravity/oauth'
import { fetchAntigravityModels } from '../providers/antigravity/quota'
import { object } from '../providers/antigravity/client'
import { testGrsai } from '../providers/grsai/client'
import { testMiniMax } from '../providers/minimax/relay'
import { fetchMiniMaxQuota } from '../providers/minimax/quota'
import { randomUUID } from 'node:crypto'
import {
  ensureFreshToken,
  getAccount,
  updateAccountMetadata,
  updateAccountQuota,
} from './manager'
import {
  claudeQuotaRecovered,
  extractAccountQuota,
  extractClaudeOAuthUsageQuota,
  isQuotaWindowRecovered,
  quotaPauseUntil,
  quotaWindowPauseUntil,
  resolveAutopausePercent,
  type AccountQuotaSnapshot,
} from './quota'
import { getQuotaAutopausePercent } from '../db/settings'
import {
  clearAccountCooldown,
  clearObservedClaudeCooldown,
  clearAccountModelCooldown,
  markAccountUsed,
  modelCooldownUntil,
  penalizeAccount,
  penalizeAccountModel,
} from './scheduler'
import { PermanentRefreshError } from './refreshErrors'
import { normalizeSub2ApiBaseUrl } from '../providers/sub2api/relay'
import { fetchSub2ApiBalance } from '../providers/sub2api/balance'
import { fetchDeepSeekBalance } from '../providers/deepseek/balance'
import {
  hasUpstreamUsageEndpoint,
  usesUpstreamBalance,
  type AccountBalanceInfo,
  type AccountBalanceSnapshot,
} from '../providers/balance'
import { CODEX_CLIENT_VERSION, CODEX_ORIGINATOR, CODEX_USER_AGENT } from '../providers/openai/constants'
import { fetchCodexManifest } from '../providers/openai/codexCatalog'
import { openAIAccountIdFromMetadata } from '../providers/openai/quota'
import { parseResponsesSseEvents } from '../providers/openai/chat'
import { readResponsesSse } from '../providers/openai/sse'
import { parseModelCatalog } from '../providers/modelCatalog'
import { GROK_MODELS_URL, GROK_USER_AGENT } from '../providers/grok/constants'
import { fetchWithConnectTimeout } from '../http/upstream'

const TEST_TIMEOUT_MS = 15_000
const ANTHROPIC_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage'
const CODEX_RESPONSES_URL = 'https://chatgpt.com/backend-api/codex/responses'
const DEEPSEEK_MESSAGES_URL = 'https://api.deepseek.com/anthropic/v1/messages'
const XIAOMI_MESSAGES_URL = 'https://api.xiaomimimo.com/anthropic/v1/messages'
const ZHIPU_MESSAGES_URL = 'https://open.bigmodel.cn/api/anthropic/v1/messages'
const QWEN_MESSAGES_URL = 'https://dashscope.aliyuncs.com/apps/anthropic/v1/messages'
const KIMI_MESSAGES_URL = 'https://api.moonshot.cn/anthropic/v1/messages'
// ChatGPT sign-in only serves the models the account's plan carries, and OpenAI
// retires them on its own schedule (gpt-5.4 / gpt-5.4-mini left Codex on
// 2026-08-31), so a hard-coded probe model eventually fails every healthy
// account. Prefer Sol for this small health check and keep it as the
// fallback when the catalog cannot be read.
const OPENAI_PROBE_MODELS = [
  'gpt-6.2-sol',
  'gpt-6.3-astra',
  'gpt-6.2-astra',
  'gpt-6.1-sol',
  'gpt-6.1-terra',
  'gpt-6-astra',
  'gpt-6-sol',
  'gpt-6-luna',
  'gpt-5.6-sol',
  'gpt-5.6-terra',
  'gpt-5.6-luna',
]

interface AccountRow {
  metadata?: unknown
  id: string
  provider: string
  name: string
  oauthAccessToken: string | null
  tokenExpiresAt: number | null
  proxyUrl: string | null
}

export interface AccountTestResult {
  success: boolean
  provider: string
  message: string
  latencyMs: number
  checkedAt: number
  /** Monetary balance, for providers that expose one (Sub2API / DeepSeek). */
  balance?: AccountBalanceSnapshot
}

export class AccountTestError extends Error {
  constructor(
    message: string,
    readonly statusCode = 400,
  ) {
    super(message)
  }
}

interface ProviderTestOutcome {
  message: string
  claudeUsage?: AccountQuotaSnapshot | null
  quota?: AccountQuotaSnapshot | null
  metadata?: Record<string, unknown>
}

async function fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetchWithConnectTimeout(url, init, TEST_TIMEOUT_MS)
  } catch (err) {
    if ((err as Error).name === 'AbortError') {
      throw new Error(`上游请求超时（${TEST_TIMEOUT_MS / 1000}s）`)
    }
    throw err
  }
}

async function limitedBody(response: Response): Promise<string> {
  try {
    return (await readBoundedText(response, 64 * 1024)).slice(0, 800)
  } catch {
    return ''
  }
}

async function assertOk(response: Response): Promise<void> {
  if (response.ok) {
    try {
      await response.body?.cancel()
    } catch {
      // Some runtimes mark the body as already consumed; the probe itself still succeeded.
    }
    return
  }
  const body = await limitedBody(response)
  const suffix = body ? `：${body}` : ''
  throw new Error(`上游返回 ${response.status} ${response.statusText}${suffix}`)
}

const visibleText = (value: unknown) => typeof value === 'string' && value.trim().length > 0

function hasTextContent(content: unknown): boolean {
  return visibleText(content) || (Array.isArray(content) && content.some(raw => {
    const part = object(raw)
    return (part?.type === 'output_text' || part?.type === 'text') && visibleText(part.text)
  }))
}

/** A successful text probe must actually answer and finish. Never expose probe output in admin errors. */
async function assertOpenAIProbe(response: Response): Promise<void> {
  const transcript = (await readResponsesSse(response, {
    maxBytes: 1024 * 1024,
    extraTerminal: block => /^data:\s*\[DONE\]\s*$/m.test(block) ||
      parseResponsesSseEvents(block).some(raw => ['response.done', 'response.cancelled'].includes(String(object(raw)?.type))),
  })).trim()
  const json = transcript.startsWith('{')
  let events: unknown[]
  try { events = json ? [JSON.parse(transcript)] : parseResponsesSseEvents(transcript, true) }
  catch { throw new Error('OpenAI 测试返回格式无效') }
  let visible = false
  let finished = false
  for (const raw of events) {
    const event = object(raw)
    if (!event) throw new Error('OpenAI 测试返回格式无效')
    const result = object(event.response) ?? event
    const type = event.type
    const terminal = type === 'response.completed' || type === 'response.done'
    if (event.error || result.error || type === 'error' || type === 'response.failed' ||
        type === 'response.incomplete' || type === 'response.cancelled' ||
        ['incomplete', 'failed', 'cancelled', 'canceled'].includes(String(result.status)) ||
        ((terminal || json) && result.status != null && result.status !== 'completed')) {
      throw new Error('OpenAI 测试响应异常结束')
    }
    if (type === 'response.output_text.delta') visible ||= visibleText(event.delta)
    if (type === 'response.output_text.done') visible ||= visibleText(event.text)
    if (type === 'response.content_part.done') visible ||= hasTextContent([event.part])
    if (type === 'response.output_item.done') visible ||= hasTextContent(object(event.item)?.content)
    if (terminal || (json && !Array.isArray(result.choices))) {
      visible ||= visibleText(result.output_text) || (Array.isArray(result.output) &&
        result.output.some(item => hasTextContent(object(item)?.content)))
      finished = true
    }
    if (Array.isArray(event.choices)) {
      for (const rawChoice of event.choices) {
        const choice = object(rawChoice)
        visible ||= hasTextContent(object(choice?.delta ?? choice?.message)?.content)
        if (choice?.finish_reason != null) {
          if (choice.finish_reason !== 'stop') throw new Error('OpenAI 测试响应异常结束')
          finished = true
        }
      }
    }
  }
  if (!visible) throw new Error('OpenAI 测试未返回有效文本')
  if (!finished) throw new Error('OpenAI 测试响应中途断开')
}

async function testClaude(accessToken: string): Promise<ProviderTestOutcome> {
  const response = await fetchWithTimeout(ANTHROPIC_USAGE_URL, {
    method: 'GET',
    headers: {
      authorization: `Bearer ${accessToken}`,
      'anthropic-beta': 'oauth-2025-04-20',
      accept: 'application/json, text/plain, */*',
      'content-type': 'application/json',
      'user-agent': 'claude-code/2.1.7',
    },
  })
  if (!response.ok) await assertOk(response)
  const claudeUsage = extractClaudeOAuthUsageQuota(await response.json())
  return {
    message: 'Claude 账号可访问用量接口',
    claudeUsage,
    quota: claudeUsage ?? extractAccountQuota('claude', response.headers),
  }
}

async function pickOpenAIProbeModel(account: AccountRow, accessToken: string): Promise<string> {
  try {
    const manifest = await fetchCodexManifest({
      accountId: account.id,
      token: accessToken,
      chatgptAccountId: openAIAccountIdFromMetadata(account.metadata),
      clientVersion: CODEX_CLIENT_VERSION,
    })
    const offered = parseModelCatalog(manifest).map((model) => model.id)
    return OPENAI_PROBE_MODELS.find((model) => offered.includes(model)) ?? offered[0] ?? OPENAI_PROBE_MODELS[0]!
  } catch {
    // An unreadable catalog is not the verdict: the Responses probe below
    // reports the real upstream error (expired token, blocked account, …).
    return OPENAI_PROBE_MODELS[0]!
  }
}

async function testOpenAI(account: AccountRow, accessToken: string): Promise<ProviderTestOutcome> {
  const model = await pickOpenAIProbeModel(account, accessToken)
  const response = await fetchWithTimeout(CODEX_RESPONSES_URL, {
    method: 'POST',
    signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
    headers: {
      authorization: `Bearer ${accessToken}`,
      'content-type': 'application/json',
      accept: 'text/event-stream',
      'user-agent': CODEX_USER_AGENT,
      'openai-beta': 'responses=experimental',
      originator: CODEX_ORIGINATOR,
      session_id: randomUUID(),
    },
    body: JSON.stringify({
      model,
      input: [
        {
          role: 'user',
          content: [{ type: 'input_text', text: 'hi' }],
        },
      ],
      instructions: 'Reply with ok.',
      stream: true,
      store: false,
    }),
  })
  if (!response.ok) await assertOk(response)
  await assertOpenAIProbe(response)
  return {
    message: `OpenAI / Codex Responses 端点可访问（探测模型 ${model}）`,
    quota: extractAccountQuota('openai', response.headers),
  }
}

async function testGemini(accessToken: string): Promise<ProviderTestOutcome> {
  return { message: 'Gemini Code Assist 端点可访问', metadata: await fetchGeminiAccountMetadata(accessToken) }
}

async function testDeepSeek(apiKey: string): Promise<ProviderTestOutcome> {
  const response = await fetchWithTimeout(DEEPSEEK_MESSAGES_URL, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${apiKey}`,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify({
      model: 'deepseek-flash',
      max_tokens: 1,
      messages: [{ role: 'user', content: 'hi' }],
    }),
  })
  await assertOk(response)
  return { message: 'DeepSeek Anthropic 端点可访问' }
}

/**
 * Reads the wallet of a balance provider. DeepSeek keys are plain API keys, so
 * its official platform endpoint is queried directly; Sub2API needs the relay's
 * Base URL on top of the key.
 */
function fetchAccountBalance(
  provider: string,
  apiKey: string,
  baseUrl: string | null,
): Promise<AccountBalanceInfo> {
  return provider === 'deepseek'
    ? fetchDeepSeekBalance(apiKey)
    : fetchSub2ApiBalance(apiKey, baseUrl)
}

/**
 * Best-effort balance read used by the connectivity probe. A provider that
 * cannot report its wallet must not turn a successful probe into a failure.
 */
async function fetchAccountBalanceSnapshot(
  account: AccountRow,
  accessToken: string,
): Promise<AccountBalanceSnapshot | null> {
  try {
    const info = await fetchAccountBalance(account.provider, accessToken, account.proxyUrl)
    return { ...info, updatedAt: Date.now(), provider: account.provider }
  } catch {
    return null
  }
}

async function testXiaomi(apiKey: string): Promise<ProviderTestOutcome> {
  const response = await fetchWithTimeout(XIAOMI_MESSAGES_URL, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${apiKey}`,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify({
      // mimo-v2.5-pro stops resolving on 2026-10-21; probe its V2.6 successor.
      model: 'mimo-v2.6-pro',
      max_tokens: 1,
      messages: [{ role: 'user', content: 'hi' }],
    }),
  })
  await assertOk(response)
  return { message: 'Xiaomi MiMo Anthropic 端点可访问' }
}

async function testZhipu(apiKey: string): Promise<ProviderTestOutcome> {
  const response = await fetchWithTimeout(ZHIPU_MESSAGES_URL, {
    method: 'POST',
    headers: {
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify({
      model: 'glm-5.3',
      max_tokens: 1,
      messages: [{ role: 'user', content: 'hi' }],
    }),
  })
  await assertOk(response)
  return { message: 'Zhipu GLM Anthropic 端点可访问' }
}

async function testQwen(apiKey: string): Promise<ProviderTestOutcome> {
  const response = await fetchWithTimeout(QWEN_MESSAGES_URL, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${apiKey}`,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify({
      model: 'qwen4-max',
      max_tokens: 1,
      messages: [{ role: 'user', content: 'hi' }],
    }),
  })
  await assertOk(response)
  return { message: 'Qwen 通义千问 Anthropic 端点可访问' }
}

async function testKimi(apiKey: string): Promise<ProviderTestOutcome> {
  const response = await fetchWithTimeout(KIMI_MESSAGES_URL, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${apiKey}`,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify({
      model: 'kimi-k3',
      max_tokens: 1,
      messages: [{ role: 'user', content: 'hi' }],
    }),
  })
  await assertOk(response)
  return { message: 'Kimi 月之暗面 Anthropic 端点可访问' }
}

function sub2ApiEndpoint(baseUrl: string | null): string {
  return `${normalizeSub2ApiBaseUrl(baseUrl)}/v1/models`
}

async function testSub2Api(apiKey: string, baseUrl: string | null): Promise<ProviderTestOutcome> {
  const response = await fetchWithTimeout(sub2ApiEndpoint(baseUrl), {
    method: 'GET',
    headers: {
      authorization: `Bearer ${apiKey}`,
      'x-api-key': apiKey,
      accept: 'application/json',
    },
  })
  await assertOk(response)
  return { message: 'Sub2API /v1/models 端点可访问' }
}

async function testGrok(accessToken: string): Promise<ProviderTestOutcome> {
  // Lightweight GET /models probe — reachable with just the OAuth token, no
  // token spend. api.x.ai is the official API, so no spoofing headers needed.
  const response = await fetchWithTimeout(GROK_MODELS_URL, {
    method: 'GET',
    headers: {
      authorization: `Bearer ${accessToken}`,
      'user-agent': GROK_USER_AGENT,
      accept: 'application/json',
    },
  })
  await assertOk(response)
  return { message: 'xAI /v1/models 端点可访问' }
}

async function runProviderTest(account: AccountRow, accessToken: string): Promise<ProviderTestOutcome> {
  let result: ProviderTestOutcome
  if (account.provider === 'claude') result = await testClaude(accessToken)
  else if (account.provider === 'openai') result = await testOpenAI(account, accessToken)
  else if (account.provider === 'gemini') result = await testGemini(accessToken)
  else if (account.provider === 'antigravity') {
    const metadata = { ...object(account.metadata), ...await fetchAntigravityMetadata(accessToken) }
    const { models, quota } = await fetchAntigravityModels(accessToken, metadata.project as string)
    result = { message: `Antigravity 可访问，发现 ${models.length} 个模型`, quota,
      metadata: { ...metadata, antigravityModels: models } }
  }
  else if (account.provider === 'deepseek') result = await testDeepSeek(accessToken)
  else if (account.provider === 'xiaomi') result = await testXiaomi(accessToken)
  else if (account.provider === 'zhipu') result = await testZhipu(accessToken)
  else if (account.provider === 'qwen') result = await testQwen(accessToken)
  else if (account.provider === 'kimi') result = await testKimi(accessToken)
  else if (account.provider === 'minimax') {
    await testMiniMax(accessToken, account.proxyUrl)
    result = { message: 'MiniMax /v1/models 端点可访问' }
  }
  else if (account.provider === 'grok') result = await testGrok(accessToken)
  else if (account.provider === 'grsai') {
    await testGrsai(accessToken, account.proxyUrl)
    result = { message: 'GrsAI 结果查询端点可访问（未执行付费生成）' }
  }
  else if (account.provider === 'sub2api') result = await testSub2Api(accessToken, account.proxyUrl)
  else throw new AccountTestError(`unsupported provider: ${account.provider}`)

  if (result.metadata) await updateAccountMetadata(account.id, result.metadata)
  if (result.quota) await updateAccountQuota(account.id, result.quota)
  return result
}

/** Tests whether one upstream account can reach its provider with current credentials. */
export async function testAccountConnectivity(id: string): Promise<AccountTestResult> {
  const account = await getAccount(id)
  if (!account) throw new AccountTestError('account not found', 404)

  const startedAt = Date.now()
  let accessToken: string
  try {
    accessToken = await ensureFreshToken(account)
  } catch (err) {
    // refreshAccountToken has already disabled the account; surface a friendly
    // hint to the admin instead of leaking the raw upstream error.
    if (err instanceof PermanentRefreshError) {
      throw new AccountTestError('refresh token 已失效，请重新授权该账号')
    }
    throw err
  }
  const result = await runProviderTest(account, accessToken)
  // Balance providers store their wallet next to the probe result, so the
  // column fills in even when the operator only pressed "测试".
  const snapshot = usesUpstreamBalance(account.provider)
    ? await fetchAccountBalanceSnapshot(account, accessToken)
    : null
  if (snapshot) await updateAccountMetadata(account.id, { upstreamBalance: snapshot })
  const latencyMs = Date.now() - startedAt

  const threshold = resolveAutopausePercent(account.metadata, await getQuotaAutopausePercent())
  const now = Date.now()
  for (const window of result.quota?.windows ?? []) {
    const modelKey =
      window.key === 'model' && window.model
        ? window.model
        : window.key === 'weekly_fable'
          ? 'claude-fable-5'
          : null
    if (!modelKey) continue
    const until = quotaWindowPauseUntil(window, threshold, now)
    if (until) {
      await penalizeAccountModel(account.id, modelKey, 'rate_limited', until)
    } else if (
      isQuotaWindowRecovered(window, threshold) &&
      (modelCooldownUntil(account.metadata, modelKey) ?? 0) > now
    ) {
      await clearAccountModelCooldown(account.id, modelKey)
    }
  }
  const cooldownUntil = quotaPauseUntil(result.quota, threshold)
  let message = result.message
  if (cooldownUntil) {
    await penalizeAccount(account.id, 'rate_limited', cooldownUntil)
  } else if (account.provider === 'claude') {
    if (account.status === 'rate_limited' || account.status === 'error') {
      if (claudeQuotaRecovered(result.claudeUsage, threshold) &&
          await clearObservedClaudeCooldown(account)) {
        await markAccountUsed(account.id)
        message += '（已解除限流冷却，账号恢复调度）'
      } else {
        message += '（额度未确认恢复或账号状态已变化，未解除冷却）'
      }
    } else {
      await markAccountUsed(account.id)
    }
  } else {
    // A manual test that succeeds is an operator vouching for the account, so
    // clear any leftover rate_limited / error cooldown. markAccountUsed alone
    // deliberately keeps an unexpired cooldown (a late success must not erase a
    // concurrent penalty) — correct for relay traffic, but it made the admin
    // "test" button look like a no-op on a cooling account. The probe itself is
    // the proof: an upstream still rate-limiting us fails the probe instead.
    const wasCooling = account.status === 'rate_limited' || account.status === 'error'
    await clearAccountCooldown(account.id)
    await markAccountUsed(account.id)
    if (wasCooling) message += '（已解除限流冷却，账号恢复调度）'
  }
  return {
    success: true,
    provider: account.provider,
    message,
    latencyMs,
    checkedAt: Date.now(),
    ...(snapshot ? { balance: snapshot } : {}),
  }
}

/**
 * Refreshes the provider-specific quota shown in the accounts table.  Most
 * providers expose rate-limit headers through their connectivity probe; the
 * official Sub2API gateway and DeepSeek expose a dedicated monetary-balance
 * endpoint instead, so their wallet is queried and persisted independently.
 */
export async function refreshAccountQuota(id: string): Promise<AccountTestResult> {
  const account = await getAccount(id)
  if (!account) throw new AccountTestError('account not found', 404)
  // Balance providers read a read-only wallet endpoint: no probe request is
  // needed, and an exhausted-but-valid key still reports its balance instead of
  // failing the connectivity probe.
  if (usesUpstreamBalance(account.provider)) return refreshAccountBalance(account)
  // Providers without a usage endpoint (GrsAI) can only be probed. Say so in
  // the result: the batch route reports this message and a bare "success" would
  // read as "quota refreshed" while nothing was written.
  if (!hasUpstreamUsageEndpoint(account.provider)) {
    const result = await testAccountConnectivity(id)
    return { ...result, message: '该渠道未提供余额 / 配额查询接口，已改为连通性检查' }
  }
  if (account.provider !== 'minimax') return testAccountConnectivity(id)

  const startedAt = Date.now()
  const quota = await fetchMiniMaxQuota(await ensureFreshToken(account), account.proxyUrl)
  await updateAccountQuota(id, quota)
  const threshold = resolveAutopausePercent(account.metadata, await getQuotaAutopausePercent())
  const until = quotaPauseUntil(quota, threshold)
  if (until) await penalizeAccount(id, 'rate_limited', until)
  // Same rule as the connectivity test: a fresh quota read that shows room
  // left releases a stale cooldown instead of leaving the account parked.
  else await clearAccountCooldown(id)
  return { success: true, provider: 'minimax', message: 'MiniMax 套餐额度已更新',
    latencyMs: Date.now() - startedAt, checkedAt: Date.now() }
}

/** Queries and persists the wallet of a balance provider for the accounts table. */
async function refreshAccountBalance(account: AccountRow): Promise<AccountTestResult> {
  const startedAt = Date.now()
  let accessToken: string
  try {
    // `oauthAccessToken` is encrypted at rest; always use the decrypted token
    // returned by ensureFreshToken (and refresh it when it is near expiry).
    accessToken = await ensureFreshToken(account)
  } catch (err) {
    if (err instanceof PermanentRefreshError) {
      throw new AccountTestError('refresh token 已失效，请重新授权该账号')
    }
    throw err
  }

  const balance = await fetchAccountBalance(account.provider, accessToken, account.proxyUrl)
  const checkedAt = Date.now()
  const snapshot: AccountBalanceSnapshot = {
    ...balance,
    updatedAt: checkedAt,
    provider: account.provider,
  }
  await updateAccountMetadata(account.id, { upstreamBalance: snapshot })
  return {
    success: true,
    provider: account.provider,
    message: account.provider === 'deepseek' ? 'DeepSeek 余额已更新' : 'Sub2API 余额已更新',
    latencyMs: checkedAt - startedAt,
    checkedAt,
    balance: snapshot,
  }
}
