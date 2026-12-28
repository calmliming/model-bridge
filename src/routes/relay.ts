import { normalizeCodexPageContext } from '../providers/openai/pageContext'
import { isRawJSON } from '../http/losslessJson'
import { registerResponsesUtf8Validation } from '../http/utf8'
import {
  findConflictingRequestField,
  registerRequestFieldConflictValidation,
  RequestFieldConflictError,
} from '../http/requestFieldConflict'
import { withStudioFiles } from '../media/studioFiles'
import { requireStudioSession, studioScopes } from '../middleware/studioAuth'
import { accountUpstreamMemory, UpstreamMemoryError, withUpstreamMemory } from '../http/upstreamMemory'
import { releaseIngressMemory, retainIngressUntilSettled } from '../http/ingressMemory'
import { requestedImageTier } from '../providers/openai/imageSizeTiers'
import { readBoundedText, readWithDeadline, bodyHasSseFraming, SseBudget, UpstreamResourceError } from '../http/bodyLimits'
import { isCNFrequencyLimit, isCNQuotaExhausted, parseZhipuQuotaResetTime } from '../providers/cnRateLimit'
import { trackUsageParser, jsonUsageSource, bufferedUsageSource } from '../providers/usageSource'
import { writeStreamChunk } from '../http/streamWriter'
import { zhipuResponsesEffort } from '../providers/zhipu/effort'
import { ProviderRequestError } from '../providers/requestError'
import type { StreamEndContext } from '../providers/chatResponsesStream'
import { cachedAntigravityModels } from '../accounts/antigravityModels'
import { sanitizeToolSchemas } from '../providers/toolSchema'
import { isEmptyResponsesHeartbeatBlock, isResponsesTerminalBlock, readResponsesSse } from '../providers/openai/sse'
import { antigravityThinkingLevel, resolveAntigravityModel, upstreamModelsMatchForAudit } from '../providers/antigravity/model'
import { antigravityThinking } from '../providers/antigravity/thinking'
import { cachedAccountCatalogs } from '../accounts/modelCatalog'
import { isNativeImageModel } from '../providers/openai/imageModels'
import { convertNativeImageResponse, createNativeImagesUsageParser, createNativeImagesStreamTransform, parseNativeImageUsage } from '../providers/openai/directImages'
import type { ServerResponse } from 'node:http'
import { setTimeout as sleep } from 'node:timers/promises'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { config } from '../config'
import { requireApiKey, type AuthedApiKey } from '../middleware/apiKeyAuth'
import { estimateReservationMicros } from '../wallet/inflight'
import { admitRelayRequest, acquireAdmittedAccount, releaseAdmittedAccount, RequestAdmissionError, withRequestAdmission, type RelayAdmission } from '../usage/admission'
import { accountConcurrencyKey, ensureFreshToken, reloadRotatedAccessToken, updateAccountQuota } from '../accounts/manager'
import { PermanentRefreshError } from '../accounts/refreshErrors'
import { extractAccountQuota, isQuotaWindowRecovered, quotaPauseUntil, resolveAutopausePercent } from '../accounts/quota'
import { getGroupUnavailableResponses, getQuotaAutopausePercent } from '../db/settings'
import {
  accountAvailability,
  poolCooldownUntil,
  clearAccountModelCooldown,
  disableAccount,
  markAccountUsed,
  modelCooldownUntil,
  penalizeAccount,
  penalizeAccountModel,
  pickAccount,
  unavailableAccountMessage,
} from '../accounts/scheduler'
import {
  bindStickyAccount,
  clearStickyAccount,
  computeSessionInfo,
  rollbackStickyAccount,
} from '../accounts/session'
import { acquireSlot, checkRateLimit, releaseSlot } from '../middleware/limits'
import { isAllowedModel, isGroupModelAllowed } from '../keys/modelAllowlist'
import { findModelMapping, mapRequestedModel } from '../keys/modelMapping'
import { relayClaudeChatCompletions, relayClaudeMessages } from '../providers/claude/relay'
import * as claudeUsage from '../providers/claude/usage'
import {
  claudeSseToChatCompletion,
  claudeMessageToChatCompletion,
  createClaudeChatCompletionsStreamTransform,
} from '../providers/claude/chat'
import { relayOpenaiChatCompletions, relayOpenaiResponses } from '../providers/openai/relay'
import { selfContainedHistory } from '../providers/sub2api/history'
import { withoutRejectedThinking } from '../providers/claude/thinkingDetails'
import { isGpt63Model, isRetiredOpenAISubscriptionModel, normalizeOpenAITextRequest, validateOpenAISubscriptionModel } from '../providers/openai/models'
import { CODEX_CLIENT_VERSION } from '../providers/openai/constants'
import { createResponsesFieldNormalizer, publicResponsesPayload, rejectedMaxToolCalls, withResponsesFrameType } from '../providers/openai/responseFields'
import { buildLocalCodexManifest, codexClientVersion, fetchCodexManifest, lastGoodCodexManifest, projectCodexManifest } from '../providers/openai/codexCatalog'
import { openAIAccountIdFromMetadata } from '../providers/openai/quota'
import {
  convertOpenAIImagesSse,
  createOpenAIImagesStreamTransform,
  createOpenAIImagesUsageParser,
  DEFAULT_IMAGE_MODEL,
  parseOpenAIImagesRequest,
  relayOpenaiImages,
  summarizeOpenAIImagesRequest,
  validateOpenAIImagesRequestModel,
  type NamedSseEvent,
  type OpenAIImagesEndpoint,
  type OpenAIImagesRequestBody,
} from '../providers/openai/images'
import {
  buildResponsesErrorEvents,
  createChatCompletionStreamParser,
  createOpenaiChatCompletionsStreamTransform,
  inspectResponsesSseTerminalFailure,
  isOpenAIStreamDeterministicClientError,
  isResponsesInputError,
  parseChatCompletionUsage,
  responsesSseEmptyCompletionReason,
  openAIResponsesStreamStartVerdict,
  createOpenAIResponsesCompletionCheck,
  OPENAI_EMPTY_RESPONSE_ERROR,
  responsesSseToChatCompletion,
  responsesStreamStartVerdict,
  chatCompletionsToResponses,
} from '../providers/openai/chat'
import * as openaiUsage from '../providers/openai/usage'
import { legacyFunctionCallCompletion, legacyFunctionCallStream, usesLegacyFunctions } from '../providers/legacyFunctions'
import { relayGemini, sanitizeGeminiBody, unwrapResponseEnvelope } from '../providers/gemini/relay'
import * as geminiUsage from '../providers/gemini/usage'
import { relayDeepseekMessages } from '../providers/deepseek/relay'
import * as deepseekUsage from '../providers/deepseek/usage'
import { relayDeepseekResponses } from '../providers/deepseek/responses-relay'
import * as deepseekResponsesUsage from '../providers/deepseek/responses-usage'
import { mapModel as mapDeepseekModel, mapResponsesModel as mapDeepseekResponsesModel } from '../providers/deepseek/converter'
import { withDeepseekUserIsolation } from '../providers/deepseek/isolation'
import { relayXiaomiMessages } from '../providers/xiaomi/relay'
import * as xiaomiUsage from '../providers/xiaomi/usage'
import { relayXiaomiChatCompletions } from '../providers/xiaomi/chat-relay'
import { relayXiaomiResponses } from '../providers/xiaomi/responses-relay'
import * as xiaomiResponsesUsage from '../providers/xiaomi/responses-usage'
import { createXiaomiResponsesStreamTransform } from '../providers/xiaomi/stream'
import { mapModel as mapXiaomiResponsesModel } from '../providers/xiaomi/converter'
import { relayZhipuMessages } from '../providers/zhipu/relay'
import * as zhipuUsage from '../providers/zhipu/usage'
import { relayZhipuChatCompletions } from '../providers/zhipu/chat-relay'
import { relayZhipuResponses } from '../providers/zhipu/responses-relay'
import * as zhipuResponsesUsage from '../providers/zhipu/responses-usage'
import { createZhipuResponsesStreamTransform } from '../providers/zhipu/stream'
import { mapModel as mapZhipuResponsesModel } from '../providers/zhipu/converter'
import { relayQwenMessages } from '../providers/qwen/relay'
import * as qwenUsage from '../providers/qwen/usage'
import { relayQwenChatCompletions } from '../providers/qwen/chat-relay'
import { relayQwenResponses } from '../providers/qwen/responses-relay'
import * as qwenResponsesUsage from '../providers/qwen/responses-usage'
import { createQwenResponsesStreamTransform } from '../providers/qwen/stream'
import { mapModel as mapQwenResponsesModel } from '../providers/qwen/converter'
import { relayKimiMessages } from '../providers/kimi/relay'
import * as kimiUsage from '../providers/kimi/usage'
import { relayKimiChatCompletions } from '../providers/kimi/chat-relay'
import { relayKimiResponses, relayNativeKimiResponses, supportsNativeKimiResponses } from '../providers/kimi/responses-relay'
import * as kimiResponsesUsage from '../providers/kimi/responses-usage'
import { createKimiResponsesStreamTransform } from '../providers/kimi/stream'
import { mapModel as mapKimiResponsesModel } from '../providers/kimi/converter'
import { relayAntigravity } from '../providers/antigravity/relay'
import { antigravityClientError, sanitizeAntigravityResponse, sanitizeAntigravitySseBlock } from '../providers/antigravity/errors'
import { messagesToGemini, prepareAntigravityGemini, AntigravityRequestError } from '../providers/antigravity/converter'
import {
  createAntigravityUsageParser, parseAntigravityUsage, createAntigravityMessagesTransform, antigravitySseToMessages, antigravityJsonToMessages,
  antigravityEmptyTranscriptReason, antigravityStreamStartVerdict,
} from '../providers/antigravity/response'
import { peekSseStart, sseDataEvents, type PeekResult, type PeekVerdict } from '../providers/streamPeek'
import { relayMiniMax, mapMiniMaxModel } from '../providers/minimax/relay'
import {
  buildMiniMaxImageRequest,
  createMiniMaxImagesStreamParser,
  hasMiniMaxImageBillableWork,
  isMiniMaxImageModel,
  MINIMAX_IMAGE_MODEL,
  parseMiniMaxImageUsage,
  relayMiniMaxImages,
} from '../providers/minimax/images'
import * as minimaxUsage from '../providers/minimax/usage'
import { cancelUpstreamResponse, upstreamSignal, withUpstreamSignal } from '../http/cancellation'
import {
  relaySub2ApiChatCompletions,
  relaySub2ApiMessages,
  relaySub2ApiResponses,
  relaySub2ApiGemini,
  relaySub2ApiGeminiInteractions,
} from '../providers/sub2api/relay'
import { grokCompactResponse, hasCompactionTrigger } from '../providers/grok/compaction'
import { mapGrokModel, relayGrokChatCompletions, relayGrokResponses } from '../providers/grok/relay'
import { GROK_CONTEXT_WINDOW_HEADER, grokContextLengthError } from '../providers/grok/errors'
import {
  inferProviderForModel,
  isProviderAllowed,
  listGeminiModels,
  listOpenAIStyleModels,
  paginateGeminiModels,
} from '../providers/modelDiscovery'
import { isGoogleLocationUnsupported, googleErrorMessage } from '../providers/google/errors'
import type { ProviderId } from '../providers/types'
import { recordStreamUsage, recordUsage } from '../usage/recorder'
import { withLiveImageRequest } from '../usage/liveRequests'
import { emptyUsage, type UsageData } from '../providers/types'
import { estimateResponsesInputTokens } from './inputTokens'
import { isUpstreamConnectionReset, setRetryAfterUntil, upstreamRequestId, streamFailureDetails, redactUpstreamError, normalizeUpstreamError, type UpstreamErrorDetails } from '../http/upstreamDiagnostics'
import { buildGrsaiImageRequest, relayGrsaiImages, grsaiImageUsage, createGrsaiImageStream } from '../providers/grsai/images'
import type { GrsaiGenerateRequest } from '../providers/grsai/client'
import { publicMediaError, publicModelProvider, publicProviderLabel } from '../providers/publicIdentity'

const OAUTH_ROTATION_PROVIDERS = new Set(['claude', 'openai', 'gemini', 'antigravity', 'grok'])

/**
 * Extracts the requested reasoning effort for this turn. Responses clients
 * keep top-level `reasoning.effort` fixed for prompt caching and send later
 * effort changes as `{ type: 'configuration_update', reasoning: { effort } }`
 * items in `input`.
 */
export function extractRequestedReasoningEffort(body: Record<string, unknown>, model = body.model): string | null {
  const gpt63 = isGpt63Model(model)
  const normalize = (value: string) => gpt63 && value.trim().toLowerCase() === 'disabled' ? 'persistent' : value.trim()
  if (Array.isArray(body.input)) {
    let latest: string | null = null
    for (const rawItem of body.input) {
      const item = jsonRecord(rawItem)
      if (item?.type !== 'configuration_update') continue
      const effort = jsonRecord(item.reasoning)?.effort
      if (typeof effort === 'string' && effort.trim()) latest = effort.trim()
    }
    if (latest) return normalize(latest)
  }
  const reasoning = jsonRecord(body.reasoning)
  if (gpt63 && jsonRecord(jsonRecord(reasoning?.experimental)?.persistent)) return 'persistent'
  const outputEffort = jsonRecord(body.output_config)?.effort
  if (typeof outputEffort === 'string' && outputEffort.trim()) return outputEffort.trim()
  const topReasoning = reasoning?.effort
  if (typeof topReasoning === 'string' && topReasoning.trim()) return normalize(topReasoning)
  if (typeof body.reasoning_effort === 'string' && body.reasoning_effort.trim()) return normalize(body.reasoning_effort)
  return null
}

/** Max upstream accounts to try before giving up on a request. */
const MAX_ATTEMPTS = 3

// Relay-to-relay upstreams (sub2api) rotate their own backend pool, so a
// transient failure isn't tied to our key. When retries are exhausted we apply
// only this brief back-off instead of the multi-minute OAuth cooldown, so a
// single in-group sub2api account doesn't blank the pool for minutes.
const RELAY_TO_RELAY_COOLDOWN_MS = 3_000

// An upstream 5xx that names its own overload ("excessive system load", "busy")
// is a queue state, not a credential fault: the same account serves the next
// request a moment later. Give it a short cooldown instead of the minutes-long
// `error` cooldown, so a single-account channel (GrsAI images) doesn't go dark
// because the upstream generation queue was momentarily full. Markers are
// deliberately narrow: a bare "capacity" or "load" also appears in account-level
// quota messages, which must keep the long cooldown.
const UPSTREAM_OVERLOAD_COOLDOWN_MS = 30_000
const REQUEST_RETRY_MAX_DELAY_MS = 8_000
const UPSTREAM_OVERLOAD_MARKERS = [
  'excessive system load',
  'system load',
  'overloaded',
  'overload',
  'server busy',
  'service busy',
  'temporarily busy',
  'try again later',
]
const STICKY_SLOT_POLL_MS = 250
const RATE_LIMIT_MARKERS = [
  'rate_limit',
  'rate limit',
  'rate-limit',
  'too many requests',
  'quota',
  'exceeded',
  'insufficient_quota',
  'resource_exhausted',
  'usage limit',
  'billing_hard_limit',
]
const ACCOUNT_BALANCE_MARKERS = [
  'insufficient_balance',
  'insufficient balance',
  'insufficient account balance',
]
// Kimi exposes its per-account concurrency gate as a structured 403 rather
// than a conventional 429. The exact wording is intentional: broad
// "concurrent request" matching would turn unrelated permission errors into
// temporary account cooldowns.
const KIMI_CONCURRENCY_LIMIT_MESSAGE =
  "You've reached your concurrent request limit. Please wait for your ongoing requests to finish and try again."

interface ParsedRoute {
  model: string
  thinkingLevel?: string
  thinkingExplicit?: boolean
  preserveModel?: boolean
  /** Logical action — `messages` / `responses` / `generateContent` / `streamGenerateContent`. */
  action: string
}

interface UpstreamContext {
  apiKeyId: string
  headers: FastifyRequest['headers']
  sessionKeyHash?: string | null
  model: string
  thinkingLevel?: string
  thinkingExplicit?: boolean
  preserveModel?: boolean
  action: string
  account: { id: string; metadata: unknown; proxyUrl: string | null }
}

interface PrepareBodyContext {
  model: string
  apiKeyId: string
  userId: string | null
  action: string
}

interface StreamTransform {
  /** Translate one upstream SSE event into zero or more downstream events. */
  transform(data: unknown): unknown[]
  /** Emit closing / completion events once the upstream stream ends. */
  flush(context?: StreamEndContext): unknown[]
  /** Final transformed-stream status, when success cannot be inferred from HTTP. */
  status?(): 'success' | 'error'
}

interface ProviderHandler {
  id: ProviderId
  /** Always stream the response regardless of the client's stream flag (Codex backend). */
  forceStream: boolean
  /**
   * Downstream speaks the OpenAI Responses-API SSE protocol (Codex backend).
   * The relay then guarantees the stream always ends with a terminal event
   * (`response.completed` / `response.failed`): on an upstream error it emits a
   * synthetic `response.failed` carrying the real error, and if the stream
   * drops before any terminal event it appends one. Without this, Codex sees
   * "stream closed before response.completed" and reconnects in a loop.
   */
  responsesProtocol?: boolean
  /** Native Gemini output, whose Go/Python SDKs reject SSE comment frames. */
  geminiProtocol?: boolean
  /**
   * Upstream is itself another relay/gateway (sub2api) rather than a single
   * OAuth/API-key credential. Such a gateway rotates its own backend pool, so a
   * transient 429/5xx from it is not tied to our specific key. The relay loop
   * therefore retries the SAME account on a transient failure (instead of
   * blackballing it) and, when it finally gives up, applies only a short
   * cooldown — so a single in-group account doesn't blank the pool for minutes.
   */
  relayToRelay?: boolean
  parseRoute(request: FastifyRequest, body: Record<string, unknown>): ParsedRoute
  normalizeModel?: (model: string) => string
  prepareBody?: (
    body: Record<string, unknown>,
    ctx: PrepareBodyContext,
  ) => Record<string, unknown>
  callUpstream(
    token: string,
    body: Record<string, unknown>,
    ctx: UpstreamContext,
  ): Promise<Response>
  /** Optional provider-specific HTTP failure policy. */
  classifyUpstreamFailure?: (response: Response, model: string) => Promise<UpstreamFailure>
  /** Optional semantic failure policy for a buffered HTTP-200 SSE transcript. */
  classifyBufferedFailure?: (text: string, model: string, headers: Headers) => Promise<UpstreamFailure | null>
  /**
   * Streaming: classifies upstream events until the first content, before any
   * byte reaches the client, so an empty HTTP-200 reply can still be retried.
   */
  streamStartVerdict?: (event: unknown) => PeekVerdict
  createStreamParser(): {
    feed(event: unknown): void
    result(): UsageData
    failure?(): { code: string; message: string; closingEvent?: NamedSseEvent } | null
  }
  parseJsonUsage(body: unknown): UsageData
  /**
   * Stream transforms usually parse usage from their downstream event shape.
   * Set this to `upstream` when the transformed output is only a compatibility
   * envelope and usage should be read from the original upstream event.
   */
  parseStreamEventsFrom?: 'upstream' | 'downstream'
  /** Optional converter for a streaming upstream that must become one JSON response. */
  bufferSseResponse?: (
    text: string,
    meta: RelayMeta,
  ) => { body: unknown; usage: UsageData; status?: 'error'; httpStatus?: number }
  bufferJsonResponse?: ProviderHandler['bufferSseResponse']
  /** The buffered response is an OpenAI Responses SSE transcript. */
  bufferedResponsesProtocol?: boolean
  /** Optional payload transform applied to each SSE event / buffered JSON body. */
  transformEventData?: (data: unknown, meta?: RelayMeta) => unknown
  /**
   * Optional stateful, one-chunk-to-many-events stream transform. Mutually
   * exclusive with `transformEventData` — providers should pick one. Used by
   * the DeepSeek Responses adapter to translate chat/completions chunks into
   * a Responses-API event sequence.
   */
  createStreamTransform?: (meta: RelayMeta) => StreamTransform
  /** Provider-aware request summary used for usage logs. */
  summarizeRequestInput?: (body: Record<string, unknown>) => string | null
}

/**
 * Inspects Anthropic SSE frames before headers are committed to the client.
 * Holds only `ping` keepalives so a pre-output `error` frame can fail over and
 * apply account cooldowns, while passing `message_start` immediately so Claude
 * Code resets its live tokens/sec counter without extra latency.
 */
export function anthropicStreamStartVerdict(raw: unknown): PeekVerdict {
  const event = jsonRecord(raw)
  const type = typeof event?.type === 'string' ? event.type : ''
  if (type === 'ping') return 'continue'
  if (type === 'error') return { retry: 'error', failureEvent: raw }
  return 'pass'
}

const PROVIDERS: Record<string, ProviderHandler> = {
  claude: {
    id: 'claude',
    forceStream: false,
    parseRoute: (_req, body) => ({
      model: typeof body.model === 'string' ? body.model : '',
      action: 'messages',
    }),
    callUpstream: (token, body, ctx) => relayClaudeMessages(token, body, ctx.headers),
    createStreamParser: claudeUsage.createStreamParser,
    parseJsonUsage: claudeUsage.parseJsonUsage,
    streamStartVerdict: anthropicStreamStartVerdict,
  },
  // Route key only — provider.id stays 'claude' so account pool, allowed-
  // provider checks and usage records reuse the existing Claude setup. Lets an
  // OpenAI Chat Completions client talk to a Claude subscription: the request
  // is converted to Messages, the streamed response translated back to
  // chat.completion chunks (buffered to JSON for non-stream clients).
  'claude-chat': {
    id: 'claude',
    forceStream: false,
    parseRoute: (_req, body) => ({
      model: typeof body.model === 'string' ? body.model : '',
      action: 'chat.completions',
    }),
    callUpstream: (token, body, _ctx) => relayClaudeChatCompletions(token, body),
    createStreamParser: claudeUsage.createStreamParser,
    parseJsonUsage: claudeUsage.parseJsonUsage,
    parseStreamEventsFrom: 'upstream',
    streamStartVerdict: anthropicStreamStartVerdict,
    bufferSseResponse: (text, meta) => legacyChatBuffered(claudeSseToChatCompletion(text, meta.model), meta),
    bufferJsonResponse: (text, meta) => legacyChatBuffered(claudeMessageToChatCompletion(JSON.parse(text), meta.model), meta),
    createStreamTransform: meta => legacyChatStream(createClaudeChatCompletionsStreamTransform(meta.model), meta),
  },
  openai: {
    id: 'openai',
    normalizeModel: validateOpenAISubscriptionModel,
    forceStream: true, // Codex backend itself rejects non-streaming.
    responsesProtocol: true,
    parseRoute: (_req, body) => ({
      model: typeof body.model === 'string' ? body.model : '',
      action: 'responses',
    }),
    callUpstream: (token, body, ctx) => relayOpenaiResponses(token, body, {
      allowImageGeneration: config.OPENAI_IMAGE_GENERATION_ENABLED,
      apiKeyId: ctx.apiKeyId,
      clientHeaders: ctx.headers,
    }),
    createStreamParser: openaiUsage.createStreamParser,
    parseJsonUsage: openaiUsage.parseJsonUsage,
    streamStartVerdict: responsesStreamStartVerdict,
  },
  'openai-chat': {
    id: 'openai',
    normalizeModel: validateOpenAISubscriptionModel,
    forceStream: false,
    parseRoute: (_req, body) => ({
      model: typeof body.model === 'string' ? body.model : '',
      action: 'chat.completions',
    }),
    callUpstream: (token, body, _ctx) => relayOpenaiChatCompletions(token, body),
    createStreamParser: openaiUsage.createStreamParser,
    parseJsonUsage: parseChatCompletionUsage,
    parseStreamEventsFrom: 'upstream',
    streamStartVerdict: responsesStreamStartVerdict,
    classifyBufferedFailure: classifyOpenAIChatBufferedFailure,
    bufferedResponsesProtocol: true,
    bufferSseResponse: (text, meta) => legacyChatBuffered(responsesSseToChatCompletion(text, meta.model), meta),
    createStreamTransform: meta => legacyChatStream(createOpenaiChatCompletionsStreamTransform(), meta),
  },
  // Grok (xAI) subscription upstream. Native OpenAI Responses + Chat Completions
  // at api.x.ai, so it reuses the OpenAI usage parsers. Responses is the primary
  // surface (Codex CLI); the -chat handler serves OpenAI-compatible clients.
  grok: {
    id: 'grok',
    forceStream: true,
    responsesProtocol: true,
    normalizeModel: mapGrokModel,
    parseRoute: (_req, body) => ({
      model: typeof body.model === 'string' ? body.model : '',
      action: 'responses',
    }),
    callUpstream: (token, body, _ctx) => relayGrokResponses(token, body),
    createStreamParser: openaiUsage.createStreamParser,
    parseJsonUsage: openaiUsage.parseJsonUsage,
    streamStartVerdict: responsesStreamStartVerdict,
  },
  'grok-chat': {
    id: 'grok',
    forceStream: false,
    normalizeModel: mapGrokModel,
    parseRoute: (_req, body) => ({
      model: typeof body.model === 'string' ? body.model : '',
      action: 'chat.completions',
    }),
    callUpstream: (token, body, _ctx) => relayGrokChatCompletions(token, body),
    createStreamParser: createChatCompletionStreamParser,
    parseJsonUsage: parseChatCompletionUsage,
  },
  gemini: {
    geminiProtocol: true,
    id: 'gemini',
    forceStream: false,
    parseRoute: parseGeminiRoute,
    prepareBody: (body, ctx) => sanitizeGeminiBody(body, ctx.model),
    callUpstream: (token, body, ctx) => {
      const project = (ctx.account.metadata as { project?: string } | null)?.project
      if (!project) {
        throw new Error(
          'Gemini account has no project metadata — please re-add the account so the relay can call loadCodeAssist',
        )
      }
      return relayGemini(token, body, { model: ctx.model, action: ctx.action, project })
    },
    createStreamParser: geminiUsage.createStreamParser,
    parseJsonUsage: geminiUsage.parseJsonUsage,
    transformEventData: unwrapResponseEnvelope,
  },
  antigravity: {
    id: 'antigravity', forceStream: false,
    parseRoute: (_request, body) => ({ model: typeof body.model === 'string' ? body.model : '', action: 'messages' }),
    normalizeModel: validateAntigravityModel,
    prepareBody: (body, ctx) => messagesToGemini(body, ctx.model),
    callUpstream: callAntigravity,
    createStreamParser: createAntigravityUsageParser,
    parseJsonUsage: parseAntigravityUsage,
    parseStreamEventsFrom: 'upstream',
    createStreamTransform: createAntigravityMessagesTransform,
    streamStartVerdict: antigravityStreamStartVerdict,
    classifyBufferedFailure: classifyAntigravityBufferedFailure,
    bufferSseResponse: antigravitySseToMessages,
    transformEventData: (data, meta) => meta ? antigravityJsonToMessages(data, meta).body : data,
  },
  'antigravity-gemini': {
    geminiProtocol: true,
    id: 'antigravity', forceStream: false,
    parseRoute: parseGeminiRoute,
    normalizeModel: validateAntigravityModel,
    prepareBody: (body, ctx) => prepareAntigravityGemini(body, ctx.model),
    callUpstream: callAntigravity,
    streamStartVerdict: antigravityStreamStartVerdict,
    classifyBufferedFailure: classifyAntigravityBufferedFailure,
    createStreamParser: geminiUsage.createStreamParser,
    parseJsonUsage: geminiUsage.parseJsonUsage,
    transformEventData: sanitizeAntigravityResponse,
  },
  deepseek: {
    id: 'deepseek',
    forceStream: false,
    normalizeModel: mapDeepseekModel,
    parseRoute: (_req, body) => ({
      model: typeof body.model === 'string' ? body.model : '',
      action: 'messages',
    }),
    prepareBody: (body, ctx) =>
      withDeepseekUserIsolation(body, 'messages', ctx.apiKeyId, ctx.userId),
    callUpstream: (token, body, _ctx) => relayDeepseekMessages(token, body),
    createStreamParser: deepseekUsage.createStreamParser,
    parseJsonUsage: deepseekUsage.parseJsonUsage,
  },
  'deepseek-chat': {
    id: 'deepseek',
    forceStream: false,
    normalizeModel: mapDeepseekModel,
    parseRoute: (_req, body) => ({
      model: typeof body.model === 'string' ? body.model : '',
      action: 'chat.completions',
    }),
    prepareBody: (body, ctx) =>
      withDeepseekUserIsolation(body, 'chat.completions', ctx.apiKeyId, ctx.userId),
    callUpstream: (token, body, _ctx) => relayDeepseekResponses(token, chatCompletionsToResponses(body)),
    createStreamParser: deepseekResponsesUsage.createStreamParser,
    parseJsonUsage: parseChatCompletionUsage,
    parseStreamEventsFrom: 'upstream',
    bufferedResponsesProtocol: true,
    bufferSseResponse: (text, meta) => legacyChatBuffered(responsesSseToChatCompletion(text, meta.model), meta),
    createStreamTransform: meta => legacyChatStream(createOpenaiChatCompletionsStreamTransform(), meta),
  },
  // Route key only — provider.id stays 'deepseek' so account pool, allowed-
  // provider checks, and usage records all reuse the existing deepseek setup.
  // Backed by DeepSeek's native Responses endpoint. DeepSeek supports this
  // surface on V4.1 Flash and V4 Pro; unknown names default to V4.1 Flash.
  'deepseek-responses': {
    id: 'deepseek',
    forceStream: false,
    responsesProtocol: true,
    normalizeModel: mapDeepseekResponsesModel,
    parseRoute: (_req, body) => ({
      model: typeof body.model === 'string' ? body.model : '',
      action: 'responses',
    }),
    prepareBody: (body, ctx) =>
      withDeepseekUserIsolation(body, 'responses', ctx.apiKeyId, ctx.userId),
    callUpstream: (token, body, _ctx) => relayDeepseekResponses(token, body),
    createStreamParser: deepseekResponsesUsage.createStreamParser,
    parseJsonUsage: deepseekResponsesUsage.parseJsonUsage,
  },
  // Xiaomi MiMo — same shape as DeepSeek: Anthropic-compatible /v1/messages,
  // plus OpenAI Chat-Completions and a Responses-API adapter for Codex CLI.
  xiaomi: {
    id: 'xiaomi',
    forceStream: false,
    normalizeModel: mapXiaomiResponsesModel,
    parseRoute: (_req, body) => ({
      model: typeof body.model === 'string' ? body.model : '',
      action: 'messages',
    }),
    callUpstream: (token, body, _ctx) => relayXiaomiMessages(token, body),
    createStreamParser: xiaomiUsage.createStreamParser,
    parseJsonUsage: xiaomiUsage.parseJsonUsage,
  },
  'xiaomi-chat': {
    id: 'xiaomi',
    forceStream: false,
    normalizeModel: mapXiaomiResponsesModel,
    parseRoute: (_req, body) => ({
      model: typeof body.model === 'string' ? body.model : '',
      action: 'chat.completions',
    }),
    callUpstream: (token, body, _ctx) => relayXiaomiChatCompletions(token, body),
    createStreamParser: createChatCompletionStreamParser,
    parseJsonUsage: parseChatCompletionUsage,
  },
  // Route key only — provider.id stays 'xiaomi' so account pool, allowed-
  // provider checks, and usage records all reuse the existing xiaomi setup.
  // Backed by MiMo's OpenAI-compatible chat/completions endpoint with a
  // Responses-API ↔ Chat-Completions stream converter for Codex CLI.
  'xiaomi-responses': {
    id: 'xiaomi',
    forceStream: true,
    responsesProtocol: true,
    normalizeModel: mapXiaomiResponsesModel,
    parseRoute: (_req, body) => ({
      model: typeof body.model === 'string' ? body.model : '',
      action: 'responses',
    }),
    callUpstream: (token, body, _ctx) => relayXiaomiResponses(token, body),
    createStreamParser: createChatCompletionStreamParser,
    parseJsonUsage: xiaomiResponsesUsage.parseJsonUsage,
    parseStreamEventsFrom: 'upstream',
    createStreamTransform: createXiaomiResponsesStreamTransform,
  },
  // Zhipu GLM (BigModel) — same shape as DeepSeek/Xiaomi: Anthropic-compatible
  // /v1/messages (https://open.bigmodel.cn/api/anthropic), plus OpenAI Chat-
  // Completions and a Responses-API adapter for Codex CLI.
  zhipu: {
    id: 'zhipu',
    forceStream: false,
    normalizeModel: mapZhipuResponsesModel,
    parseRoute: (_req, body) => ({
      model: typeof body.model === 'string' ? body.model : '',
      action: 'messages',
    }),
    callUpstream: (token, body, _ctx) => relayZhipuMessages(token, body),
    createStreamParser: zhipuUsage.createStreamParser,
    parseJsonUsage: zhipuUsage.parseJsonUsage,
  },
  'zhipu-chat': {
    id: 'zhipu',
    forceStream: false,
    normalizeModel: mapZhipuResponsesModel,
    parseRoute: (_req, body) => ({
      model: typeof body.model === 'string' ? body.model : '',
      action: 'chat.completions',
    }),
    callUpstream: (token, body, _ctx) => relayZhipuChatCompletions(token, body),
    createStreamParser: createChatCompletionStreamParser,
    parseJsonUsage: parseChatCompletionUsage,
  },
  // Route key only — provider.id stays 'zhipu' so account pool, allowed-
  // provider checks, and usage records all reuse the existing zhipu setup.
  // Backed by GLM's OpenAI-compatible chat/completions endpoint with a
  // Responses-API ↔ Chat-Completions stream converter for Codex CLI.
  'zhipu-responses': {
    id: 'zhipu',
    forceStream: true,
    responsesProtocol: true,
    normalizeModel: mapZhipuResponsesModel,
    parseRoute: (_req, body) => ({
      model: typeof body.model === 'string' ? body.model : '',
      action: 'responses',
    }),
    callUpstream: (token, body, _ctx) => relayZhipuResponses(token, body),
    createStreamParser: createChatCompletionStreamParser,
    parseJsonUsage: zhipuResponsesUsage.parseJsonUsage,
    parseStreamEventsFrom: 'upstream',
    createStreamTransform: createZhipuResponsesStreamTransform,
  },
  // Qwen (通义千问 / Alibaba DashScope) — same shape as DeepSeek/Xiaomi/Zhipu:
  // Anthropic-compatible /v1/messages (dashscope.aliyuncs.com/apps/anthropic),
  // plus OpenAI Chat-Completions and a Responses-API adapter for Codex CLI.
  qwen: {
    id: 'qwen',
    forceStream: false,
    normalizeModel: mapQwenResponsesModel,
    parseRoute: (_req, body) => ({
      model: typeof body.model === 'string' ? body.model : '',
      action: 'messages',
    }),
    callUpstream: (token, body, _ctx) => relayQwenMessages(token, body),
    createStreamParser: qwenUsage.createStreamParser,
    parseJsonUsage: qwenUsage.parseJsonUsage,
  },
  'qwen-chat': {
    id: 'qwen',
    forceStream: false,
    normalizeModel: mapQwenResponsesModel,
    parseRoute: (_req, body) => ({
      model: typeof body.model === 'string' ? body.model : '',
      action: 'chat.completions',
    }),
    callUpstream: (token, body, _ctx) => relayQwenChatCompletions(token, body),
    createStreamParser: createChatCompletionStreamParser,
    parseJsonUsage: parseChatCompletionUsage,
  },
  // Route key only — provider.id stays 'qwen' so account pool, allowed-provider
  // checks, and usage records all reuse the existing qwen setup. Backed by
  // DashScope's OpenAI-compatible chat/completions endpoint with a Responses-API
  // ↔ Chat-Completions stream converter for Codex CLI.
  'qwen-responses': {
    id: 'qwen',
    forceStream: true,
    responsesProtocol: true,
    normalizeModel: mapQwenResponsesModel,
    parseRoute: (_req, body) => ({
      model: typeof body.model === 'string' ? body.model : '',
      action: 'responses',
    }),
    callUpstream: (token, body, _ctx) => relayQwenResponses(token, body),
    createStreamParser: createChatCompletionStreamParser,
    parseJsonUsage: qwenResponsesUsage.parseJsonUsage,
    parseStreamEventsFrom: 'upstream',
    createStreamTransform: createQwenResponsesStreamTransform,
  },
  // Kimi (月之暗面 / Moonshot) — same shape as DeepSeek/Xiaomi/Zhipu/Qwen:
  // Anthropic-compatible /v1/messages (https://api.moonshot.cn/anthropic), plus
  // OpenAI Chat-Completions and a Responses-API adapter for Codex CLI.
  kimi: {
    id: 'kimi',
    forceStream: false,
    normalizeModel: mapKimiResponsesModel,
    parseRoute: (_req, body) => ({
      model: typeof body.model === 'string' ? body.model : '',
      action: 'messages',
    }),
    callUpstream: (token, body, _ctx) => relayKimiMessages(token, body),
    createStreamParser: kimiUsage.createStreamParser,
    parseJsonUsage: kimiUsage.parseJsonUsage,
  },
  'kimi-chat': {
    id: 'kimi',
    forceStream: false,
    normalizeModel: mapKimiResponsesModel,
    parseRoute: (_req, body) => ({
      model: typeof body.model === 'string' ? body.model : '',
      action: 'chat.completions',
    }),
    callUpstream: (token, body, _ctx) => relayKimiChatCompletions(token, body),
    createStreamParser: createChatCompletionStreamParser,
    parseJsonUsage: parseChatCompletionUsage,
  },
  // Route key only — provider.id stays 'kimi' so account pool, allowed-provider
  // checks, and usage records all reuse the existing kimi setup. Backed by
  // Moonshot's OpenAI-compatible chat/completions endpoint with a Responses-API
  // ↔ Chat-Completions stream converter for Codex CLI.
  'kimi-responses': {
    id: 'kimi',
    forceStream: true,
    responsesProtocol: true,
    normalizeModel: mapKimiResponsesModel,
    parseRoute: (_req, body) => ({
      model: typeof body.model === 'string' ? body.model : '',
      action: 'responses',
    }),
    callUpstream: (token, body, _ctx) => relayKimiResponses(token, body),
    createStreamParser: createChatCompletionStreamParser,
    parseJsonUsage: kimiResponsesUsage.parseJsonUsage,
    parseStreamEventsFrom: 'upstream',
    createStreamTransform: createKimiResponsesStreamTransform,
  },
  minimax: {
    id: 'minimax',
    forceStream: false,
    parseRoute: (_req, body) => ({ model: String(body.model ?? ''), action: 'messages' }),
    normalizeModel: mapMiniMaxModel,
    callUpstream: (token, body, ctx) => relayMiniMax(token, body, 'messages', ctx.account.proxyUrl),
    createStreamParser: minimaxUsage.createMessagesStreamParser,
    parseJsonUsage: minimaxUsage.parseMessagesUsage,
  },
  'minimax-chat': {
    id: 'minimax',
    forceStream: false,
    parseRoute: (_req, body) => ({ model: String(body.model ?? ''), action: 'chat/completions' }),
    normalizeModel: mapMiniMaxModel,
    callUpstream: (token, body, ctx) => relayMiniMax(token, body, 'chat', ctx.account.proxyUrl),
    createStreamParser: createChatCompletionStreamParser,
    parseJsonUsage: parseChatCompletionUsage,
  },
  'minimax-responses': {
    id: 'minimax',
    forceStream: false,
    responsesProtocol: true,
    parseRoute: (_req, body) => ({ model: String(body.model ?? ''), action: 'responses' }),
    normalizeModel: mapMiniMaxModel,
    callUpstream: (token, body, ctx) => relayMiniMax(token, body, 'responses', ctx.account.proxyUrl),
    createStreamParser: minimaxUsage.createStreamParser,
    parseJsonUsage: minimaxUsage.parseJsonUsage,
  },
  sub2api: {
    id: 'sub2api',
    forceStream: false,
    relayToRelay: true,
    parseRoute: (_req, body) => ({
      model: typeof body.model === 'string' ? body.model : '',
      action: 'messages',
    }),
    callUpstream: (token, body, ctx) => relaySub2ApiMessages(token, ctx.account.proxyUrl, body, ctx.headers),
    createStreamParser: claudeUsage.createStreamParser,
    parseJsonUsage: claudeUsage.parseJsonUsage,
    streamStartVerdict: anthropicStreamStartVerdict,
  },
  'sub2api-chat': {
    id: 'sub2api',
    forceStream: false,
    relayToRelay: true,
    parseRoute: (_req, body) => ({
      model: typeof body.model === 'string' ? body.model : '',
      action: 'chat.completions',
    }),
    callUpstream: (token, body, ctx) => relaySub2ApiChatCompletions(token, ctx.account.proxyUrl, body),
    createStreamParser: createChatCompletionStreamParser,
    parseJsonUsage: parseChatCompletionUsage,
  },
  'sub2api-gemini': {
    geminiProtocol: true,
    id: 'sub2api', forceStream: false, relayToRelay: true,
    parseRoute: parseGeminiRoute,
    prepareBody: (body, ctx) => sanitizeGeminiBody(body, ctx.model),
    callUpstream: (token, body, ctx) => relaySub2ApiGemini(token, ctx.account.proxyUrl, body, ctx.model, ctx.action),
    createStreamParser: geminiUsage.createStreamParser,
    parseJsonUsage: geminiUsage.parseJsonUsage,
  },
  'sub2api-interactions': {
    geminiProtocol: true,
    id: 'sub2api', forceStream: false, relayToRelay: true,
    parseRoute: (_req, body) => {
      const model = typeof body.model === 'string' ? body.model.trim().replace(/^models\//i, '') : ''
      if (!model || model.length > 200 || /[/?#\\]/.test(model)) {
        throw Object.assign(new Error('Missing or invalid model in Interactions request body'), { statusCode: 400 })
      }
      return { model, action: body.stream === true ? 'streamGenerateContent' : 'interactions' }
    },
    callUpstream: (token, body, ctx) => relaySub2ApiGeminiInteractions(token, ctx.account.proxyUrl, body),
    createStreamParser: geminiUsage.createStreamParser,
    parseJsonUsage: geminiUsage.parseJsonUsage,
  },
  'sub2api-responses': {
    id: 'sub2api',
    forceStream: true,
    responsesProtocol: true,
    relayToRelay: true,
    parseRoute: (_req, body) => ({
      model: typeof body.model === 'string' ? body.model : '',
      action: 'responses',
    }),
    callUpstream: (token, body, ctx) => relaySub2ApiResponses(token, ctx.account.proxyUrl, body),
    createStreamParser: openaiUsage.createStreamParser,
    parseJsonUsage: openaiUsage.parseJsonUsage,
    streamStartVerdict: responsesStreamStartVerdict,
  },
}

interface RelayMeta {
  apiKeyId: string
  userId: string | null
  accountId: string
  provider: string
  model: string
  requestInput: string | null
  sessionKeyHash: string | null
  sessionSource: string | null
  startedAt: number
  multiplier: number
  billTo: 'subscription' | 'balance'
  subscriptionId: string | null
  subscriptionQuotaMode?: 'spend' | 'usage'
  attemptCount: number
  upstreamRequestId?: string | null
  compactUpstreamModel?: string | null
  imageToolMode?: UsageData['imageBillingMode']
  geminiServiceTier?: string
  reasoningEffort?: string | null
  /** The Chat caller declared legacy `functions` only and reads `function_call` back. */
  clientInstructions?: unknown
  restoreInstructions?: boolean
  legacyFunctionCall?: boolean
}

export interface UpstreamFailure {
  penalty: 'rate_limited' | 'error' | null
  retryable: boolean
  /** A request-level transient, not an account fault: a retry may reuse the account. */
  transientResponse?: boolean
  reasoningOnly?: boolean
  /** Bounded request retry wait, separate from persistent account/model cooldown. */
  retryDelayMs?: number
  resetAt?: number | null
  /** When true the account token is permanently invalid — disable it instead of cooldown. */
  disable?: boolean
  /**
   * When true the failure is attributable to the requested model only, so the
   * cooldown applies to that model (metadata.modelCooldowns) instead of the
   * whole account. Set for OpenAI rate-limit shapes that carry no account-wide
   * Codex quota-window evidence (e.g. a plan-gated model's limit).
   */
  modelScoped?: boolean
  /** The local credential/account is exhausted or invalid, so retries must rotate it. */
  accountScoped?: boolean
  /** This credential lacks the model; try a different account, including relay gateways. */
  modelUnavailable?: boolean
  locationUnsupported?: boolean
  /** Antigravity bare 429 (no ErrorInfo details, no reset time): cool at most one account per request. */
  bare429?: boolean
}

/**
 * Reports a bare Antigravity 429 (no error.details and no parsed reset time).
 * Google returns this both for throttled accounts and for individual requests
 * it refuses to serve; cooling every account the request fails over to would
 * take down the entire shared pool.
 */
export function isBareAntigravity429(status: number, text: string, resetAt: number | null): boolean {
  if (status !== 429 || resetAt != null) return false
  const error = parsedErrorObject(text)
  if (error && 'details' in error && error.details != null) return false
  return true
}

/**
 * Identifies OpenAI tool/feature-level 403 refusals (e.g. Codex literature
 * search unavailable on the current plan). These fail over to another account
 * without cooling or disabling the current OAuth credential.
 */
export function isOpenaiToolFeatureUnavailable403(text: string): boolean {
  if (isWorkspaceDeactivated(text) || isTokenRevoked(text)) return false
  if (/\b(?:account|user|workspace|organization)\b[^\n]{0,40}\b(?:deactivated|disabled|suspended|banned|terminated)\b/i.test(text)) {
    return false
  }
  const error = parsedErrorObject(text)
  let detail = ''
  try {
    const root = jsonRecord(JSON.parse(text))
    if (typeof root?.detail === 'string') detail = root.detail
  } catch { /* non-JSON body */ }
  const combined = [normalizedMessage(error?.message), normalizedMessage(detail), normalizedMessage(text)].filter(Boolean).join(' ')
  return /\b(?:literature search|deep research|alpha search|search tool|feature)\b[^\n]{0,60}\b(?:is )?(?:unavailable|not available|disabled|not enabled)\b/i.test(combined)
    || /\b(?:plan does not include|not available on your (?:current )?plan)\b/i.test(combined)
}

function isModelUnavailable(provider: string, text: string): boolean {
  if (!['openai', 'sub2api', 'grok', 'deepseek', 'kimi', 'qwen', 'zhipu', 'xiaomi', 'minimax', 'antigravity'].includes(provider)) return false
  const error = parsedErrorObject(text)
  const code = normalizedMessage(error?.code ?? error?.type)
  if (['model_not_found', 'model_not_available', 'unsupported_model', 'model_not_supported'].includes(code)) return true
  const message = normalizedMessage(error?.message)
  return /(?:model[^.\n]{0,160}(?:does not exist|not found|not available|not supported)|unknown model)/i.test(message)
}

function textLooksRateLimited(text: string): boolean {
  const lower = text.toLowerCase()
  return RATE_LIMIT_MARKERS.some((marker) => lower.includes(marker))
}

function textLooksAccountBalanceExhausted(text: string): boolean {
  const lower = text.toLowerCase()
  return ACCOUNT_BALANCE_MARKERS.some((marker) => lower.includes(marker))
}

function normalizedMessage(value: unknown): string {
  return typeof value === 'string' ? value.trim().replace(/\s+/g, ' ').toLowerCase() : ''
}

function jsonRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/** Returns the nested error object used by OpenAI-compatible error envelopes. */
function parsedErrorObject(text: string): Record<string, unknown> | null {
  try {
    const root = jsonRecord(JSON.parse(text))
    if (!root) return null
    const direct = jsonRecord(root.error)
    if (direct) return direct
    const response = jsonRecord(root.response)
    return response ? jsonRecord(response.error) : null
  } catch {
    return null
  }
}

/** Valid JSON must carry Cloudflare's structured marker, not just mention 1010. */
export function isCloudflareBotBlockResponse(text: string): boolean {
  const containsBlock = (value: unknown): boolean => {
    if (Array.isArray(value)) return value.some(containsBlock)
    const node = jsonRecord(value)
    if (!node) return false
    const fields = Object.fromEntries(Object.entries(node).map(([key, value]) => [key.toLowerCase(), value]))
    if (normalizedMessage(fields.error_name) === 'browser_signature_banned') return true
    if (fields.cloudflare_error === true && [fields.code, fields.error_code].some(code =>
      code === 1010 || (typeof code === 'string' && code.trim() === '1010'))) return true
    return Object.values(node).some(containsBlock)
  }
  try { return containsBlock(JSON.parse(text)) }
  catch { return /error code:\s*1010\b/i.test(text) }
}

/**
 * Kimi's coding endpoint reports this transient account-capacity condition as
 * HTTP 403. Match the provider's exact message (with harmless whitespace
 * normalization) so ordinary permission 403s retain their existing handling.
 */
function isKimiConcurrencyLimit403(provider: string, text: string): boolean {
  if (provider !== 'kimi') return false
  const expected = normalizedMessage(KIMI_CONCURRENCY_LIMIT_MESSAGE)
  const error = parsedErrorObject(text)
  if (error && normalizedMessage(error.message) === expected) return true
  return normalizedMessage(text) === expected
}

/**
 * Distinguishes an OpenAI account/window quota exhaustion response from a
 * model-scoped or ordinary transient 429. Newer Codex responses may provide
 * the reset only in the JSON body (`usage_limit_reached` / `GoUsageLimitError`)
 * instead of the x-codex-* headers.
 */
function isOpenaiQuotaExhaustedBody(text: string): boolean {
  const error = parsedErrorObject(text)
  if (!error) return false

  const type = normalizedMessage(error.type)
  const code = normalizedMessage(error.code)
  if (type === 'usage_limit_reached' || type === 'gousagelimiterror') return true
  if (code === 'usage_limit_reached' || code === 'gousagelimiterror') return true

  const hasReset = error.resets_at != null || error.resets_in_seconds != null
  if (hasReset) return true

  const message = normalizedMessage(error.message)
  if (!message) return false
  // Window-specific wording is account-level by definition. Keep the generic
  // "usage limit ... for this model" shape model-scoped.
  if (
    /(?:5[- ]?hour|7[- ]?day|weekly|daily)\s+(?:usage|quota)\s+(?:limit|quota)/i.test(message) ||
    /(?:usage|quota)\s+(?:limit|quota)\s+(?:has been\s+)?(?:reached|exhausted)/i.test(message)
  ) {
    return !/\b(?:for|on)\s+(?:this\s+)?model\b/i.test(message)
  }
  return false
}

const bufferedTranscripts = new WeakMap<Response, Promise<string>>()

async function readErrorTextForQuota(response: Response): Promise<string> {
  return [402, 403, 429].includes(response.status) ? readErrorText(response) : ''
}

async function readErrorText(response: Response): Promise<string> {
  try {
    const buffered = bufferedTranscripts.get(response)
    if (buffered) return (await buffered).slice(0, 4000)
    const reader = response.clone().body?.getReader()
    if (!reader) return ''
    let text = ''
    const decoder = new TextDecoder()
    try {
      while (text.length < 4000) { const item = await readWithDeadline(reader); if (item.done) break; text += decoder.decode(item.value, { stream: true }); if (text.length >= 4000) break }
      return text.slice(0, 4000)
    } finally { void reader.cancel().catch(() => {}); reader.releaseLock() }
  } catch {
    return ''
  }
}

function parseEpochMs(raw: string | null): number | null {
  if (!raw) return null
  const n = Number(raw.trim())
  if (!Number.isFinite(n) || n <= 0) return null
  return n > 10_000_000_000 ? Math.trunc(n) : Math.trunc(n * 1000)
}

function parseResetHeader(raw: string | null): number | null {
  if (!raw) return null
  const trimmed = raw.trim()
  const epoch = parseEpochMs(trimmed)
  if (epoch) return epoch
  const parsed = Date.parse(trimmed)
  return Number.isNaN(parsed) ? null : parsed
}

function parseRetryAfter(raw: string | null): number | null {
  if (!raw?.trim()) return null
  const seconds = Number(raw.trim())
  if (!Number.isNaN(seconds)) return Number.isFinite(seconds) && seconds >= 0 && Number.isFinite(seconds * 1000)
    ? Date.now() + seconds * 1000 : null
  const date = Date.parse(raw)
  return Number.isFinite(date) && date > Date.now() ? date : null
}

function parseRetryAfterMilliseconds(raw: string | null): number | null {
  if (!raw?.trim()) return null
  const milliseconds = Number(raw)
  return Number.isFinite(milliseconds) && milliseconds >= 0 ? Date.now() + milliseconds : null
}

function parseRetryHeaders(headers: Headers): number | null {
  return parseRetryAfter(headers.get('retry-after')) ?? parseRetryAfterMilliseconds(headers.get('retry-after-ms'))
}

function parseBodyRetryReset(text: string): number | null {
  try {
    const root = jsonRecord(JSON.parse(text))
    const errors = [jsonRecord(root?.error), jsonRecord(jsonRecord(root?.response)?.error)]
    const headers = errors.map(error => jsonRecord(error?.headers)).filter(header => header !== null)
    for (const name of ['retry-after', 'retry-after-ms']) {
      for (const header of headers) {
        const value = Object.entries(header).find(([key]) => key.toLowerCase() === name)?.[1]
        if (typeof value !== 'string' && typeof value !== 'number') continue
        const reset = name === 'retry-after' ? parseRetryAfter(String(value)) : parseRetryAfterMilliseconds(String(value))
        if (reset != null) return reset
      }
    }
  } catch { /* Not a JSON error envelope. */ }
  return null
}

function headerNumber(headers: Headers, name: string): number | null {
  const value = headers.get(name)
  if (!value) return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function headerResetAfter(headers: Headers, name: string): number | null {
  const seconds = headerNumber(headers, name)
  return seconds == null || seconds < 0 ? null : Date.now() + seconds * 1000
}

function isAnthropicWindowExceeded(headers: Headers, window: '5h' | '7d' | '7d_oi'): boolean {
  const prefix = `anthropic-ratelimit-unified-${window}-`
  if (headers.get(`${prefix}surpassed-threshold`)?.toLowerCase() === 'true') return true
  const utilization = headerNumber(headers, `${prefix}utilization`)
  return utilization != null && utilization >= 1
}

export function isAnthropicFableModel(model: string): boolean {
  const normalized = model.trim().toLowerCase()
  return normalized.includes('fable') || normalized.includes('mythos')
}

/** Spark quota responses are scoped to the Codex Spark model family. */
export function isOpenaiSparkModel(model: string): boolean {
  const normalized = model.trim().toLowerCase()
  return normalized.includes('codex-spark') || /(?:^|[-_])spark(?:[-_]|$)/.test(normalized)
}

export function isAnthropicFableOnlyWindowExceeded(headers: Headers, model = ''): boolean {
  if (model && !isAnthropicFableModel(model)) return false
  return (
    isAnthropicWindowExceeded(headers, '7d_oi') &&
    !isAnthropicWindowExceeded(headers, '5h') &&
    !isAnthropicWindowExceeded(headers, '7d')
  )
}

function pickSooner(values: Array<number | null>): number | null {
  const valid = values.filter((v): v is number => !!v && v > Date.now())
  if (!valid.length) return null
  return Math.min(...valid)
}

function pickLater(values: Array<number | null>): number | null {
  const valid = values.filter((v): v is number => !!v && v > Date.now())
  if (!valid.length) return null
  return Math.max(...valid)
}

function parseAnthropicReset(headers: Headers): number | null {
  const reset5h = parseEpochMs(headers.get('anthropic-ratelimit-unified-5h-reset'))
  const reset7d = parseEpochMs(headers.get('anthropic-ratelimit-unified-7d-reset'))
  const reset7dFable = parseEpochMs(headers.get('anthropic-ratelimit-unified-7d_oi-reset'))
  const fiveHourExceeded = isAnthropicWindowExceeded(headers, '5h')
  const sevenDayExceeded = isAnthropicWindowExceeded(headers, '7d')
  const fableOnlyExceeded = isAnthropicFableOnlyWindowExceeded(headers)

  if (fiveHourExceeded && sevenDayExceeded) return pickLater([reset5h, reset7d])
  if (fiveHourExceeded) return reset5h
  if (sevenDayExceeded) return reset7d
  if (fableOnlyExceeded) return reset7dFable
  return pickSooner([
    reset5h,
    reset7d,
    reset7dFable,
    parseEpochMs(headers.get('anthropic-ratelimit-unified-reset')),
  ])
}

function parseCodexReset(headers: Headers): number | null {
  const quota = extractAccountQuota('openai', headers)
  if (!quota) return null

  const exceeded = quota.windows.filter((window) => window.exceeded)
  if (exceeded.length) return pickLater(exceeded.map((window) => window.resetAt))
  // A successful/non-exhausted quota snapshot can be attached to a later 429
  // (especially on streaming responses). Do not inherit its 5h/7d reset and
  // park an otherwise healthy account for days. Reset-only headers also do
  // not establish exhaustion; use explicit body errors / Retry-After instead.
  return null
}

function parseDurationMs(raw: string): number | null {
  const match = raw.trim().match(/^(\d+(?:\.\d+)?)(ms|s|m|h)$/i)
  if (!match) return null
  const value = Number(match[1])
  const unit = match[2]?.toLowerCase()
  if (!Number.isFinite(value)) return null
  if (unit === 'ms') return value
  if (unit === 's') return value * 1000
  if (unit === 'm') return value * 60_000
  if (unit === 'h') return value * 3_600_000
  return null
}

/** Parses human-readable reset phrases such as "4hr 59min", "2 days", or sub-second "500ms"/"250us". */
function parseHumanDurationMs(raw: string): number | null {
  const parts = [...raw.matchAll(/(\d+(?:\.\d+)?)\s*(nanoseconds?|ns|microseconds?|us|µs|μs|milliseconds?|ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|w)(?![a-z])/gi)]
  if (!parts.length) return null
  let total = 0
  for (const part of parts) {
    const value = Number(part[1])
    const unit = part[2]?.toLowerCase()
    if (!Number.isFinite(value)) return null
    const multiplier =
      unit === 'ns' || unit === 'nanosecond' || unit === 'nanoseconds'
        ? 1e-6
        : unit === 'us' || unit === 'µs' || unit === 'μs' || unit === 'microsecond' || unit === 'microseconds'
          ? 1e-3
          : unit === 'ms' || unit === 'millisecond' || unit === 'milliseconds'
            ? 1
            : unit === 's' || unit === 'sec' || unit === 'secs' || unit === 'second' || unit === 'seconds'
              ? 1_000
              : unit === 'm' || unit === 'min' || unit === 'mins' || unit === 'minute' || unit === 'minutes'
                ? 60_000
                : unit === 'h' || unit === 'hr' || unit === 'hrs' || unit === 'hour' || unit === 'hours'
                  ? 3_600_000
                  : unit === 'd' || unit === 'day' || unit === 'days'
                    ? 86_400_000
                    : 604_800_000
    total += value * multiplier
  }
  return Number.isFinite(total) && total > 0 ? total : null
}

function resetFromHumanMessage(message: string): number | null {
  const match = message.match(/\b(?:resets?|retry)\s+in\s+(.+?)(?:[.!]|$)/i)
  if (!match?.[1]) return null
  const duration = parseHumanDurationMs(match[1])
  if (duration == null) return null
  // Sub-second hints round up to at least 1s so the cooldown timestamp stays in the future
  // instead of falling through to a day-long midnight cooldown.
  return Date.now() + Math.max(1_000, Math.ceil(duration))
}

function nextLocalMidnightMs(): number {
  const next = new Date()
  next.setDate(next.getDate() + 1)
  next.setHours(0, 0, 0, 0)
  return next.getTime()
}

function parseBodyReset(text: string, provider: string): number | null {
  if (!text) return null
  const error = parsedErrorObject(text)
  try {
    const resetsAt = error?.resets_at
    if (typeof resetsAt === 'number') return parseEpochMs(String(resetsAt))
    if (typeof resetsAt === 'string') return parseResetHeader(resetsAt) ?? parseEpochMs(resetsAt)

    const resetsInSeconds = Number(error?.resets_in_seconds)
    if (Number.isFinite(resetsInSeconds) && resetsInSeconds > 0) {
      return Date.now() + resetsInSeconds * 1000
    }

    const retryReset = parseBodyRetryReset(text)
    if (retryReset != null) return retryReset

    const details = Array.isArray(error?.details) ? error.details : []
    for (const rawDetail of details) {
      const detail = jsonRecord(rawDetail)
      const metadata = detail ? jsonRecord(detail.metadata) : null
      const delay = typeof metadata?.quotaResetDelay === 'string' ? metadata.quotaResetDelay : null
      if (!delay) continue
      const duration = parseDurationMs(delay)
      if (duration != null) return Date.now() + Math.ceil(duration)
    }

    const message = typeof error?.message === 'string' ? error.message : ''
    if (provider === 'zhipu') {
      const zhipuReset = parseZhipuQuotaResetTime(text)
      if (zhipuReset != null) return zhipuReset
    }
    const humanReset = resetFromHumanMessage(message)
    if (humanReset != null) return humanReset
    if (provider === 'gemini' && message.toLowerCase().includes('per day')) return nextLocalMidnightMs()
  } catch {
    // Fall back to regex parsing below.
  }

  if (provider === 'zhipu') {
    const zhipuReset = parseZhipuQuotaResetTime(text)
    if (zhipuReset != null) return zhipuReset
  }
  return resetFromHumanMessage(text)
}

function parseRateLimitReset(provider: string, response: Response, text: string): number | null {
  const retryAt = parseRetryHeaders(response.headers)
  if (provider === 'antigravity' && response.status === 429 && retryAt != null) {
    return Math.max(retryAt, parseBodyReset(text, provider) ?? retryAt)
  }
  return (
    parseCodexReset(response.headers) ??
    parseAnthropicReset(response.headers) ??
    retryAt ??
    parseResetHeader(response.headers.get('x-ratelimit-reset-requests')) ??
    parseResetHeader(response.headers.get('x-ratelimit-reset-tokens')) ??
    parseBodyReset(text, provider)
  )
}

function isTokenRevoked(text: string): boolean {
  try {
    const body = JSON.parse(text) as { error?: { code?: string } }
    return body.error?.code === 'token_revoked'
  } catch {
    return false
  }
}

function isWorkspaceDeactivated(text: string): boolean {
  try {
    const body = JSON.parse(text) as { detail?: { code?: string } }
    return body.detail?.code === 'deactivated_workspace'
  } catch {
    return false
  }
}

/** Capacity shedding is a temporary service-wide load signal. */
function isCapacityShedError(text: string, error = parsedErrorObject(text)): boolean {
  const codes = [normalizedMessage(error?.code), normalizedMessage(error?.type)]
  return codes.some(code => ['server_is_overloaded', 'slow_down', 'capacity_shed', 'overloaded_error'].includes(code)) ||
    /\b(?:server is|servers are) (?:currently )?overloaded\b/i.test(typeof error?.message === 'string' ? error.message : text)
}

/** Exported for unit testing the failure classification / model-scope rules. */
export async function classifyUpstreamFailure(
  provider: string,
  response: Response,
  model = '',
): Promise<UpstreamFailure> {
  // Edge blocks must be recognized before provider/location and quota wording.
  if (response.status === 403 && isCloudflareBotBlockResponse(await readErrorText(response))) {
    return { penalty: null, retryable: true, accountScoped: true }
  }
  if (provider === 'openai' && (response.status === 429 || response.status >= 500)) {
    const text = await readErrorText(response)
    const error = parsedErrorObject(text)
    const codes = [normalizedMessage(error?.code), normalizedMessage(error?.type)]
    if (isCapacityShedError(text, error) && !isHardResponsesFailure(`${codes.join(' ')} ${normalizedMessage(error?.message)}`) &&
      parseCodexReset(response.headers) == null && !isOpenaiQuotaExhaustedBody(text) && !textLooksAccountBalanceExhausted(text)) {
      const reset = parseRetryHeaders(response.headers) ?? parseBodyRetryReset(text)
      return { penalty: null, retryable: true, transientResponse: true,
        retryDelayMs: reset == null ? 0 : Math.min(REQUEST_RETRY_MAX_DELAY_MS, Math.max(0, reset - Date.now())) }
    }
  }
  if ((provider === 'gemini' || provider === 'antigravity' || provider === 'sub2api') &&
      isGoogleLocationUnsupported(response.status, await readErrorTextForLocation(response))) {
    return { penalty: 'error', retryable: true, accountScoped: true, locationUnsupported: true }
  }
  if (response.status === 400 || response.status === 404) {
    const text = await readErrorText(response)
    if (response.status === 400 && isResponsesInputError(parsedErrorObject(text))) return { penalty: null, retryable: false }
    if (isModelUnavailable(provider, text)) {
      return { penalty: 'error', retryable: true, modelScoped: true, modelUnavailable: true }
    }
  }
  if (isCNQuotaExhausted(provider, response.status, await readErrorTextForQuota(response))) {
    const hint = parseRateLimitReset(provider, response, await readErrorText(response))
    const futureHint = hint != null && hint > Date.now() ? hint : null
    return { penalty: 'rate_limited', retryable: true, accountScoped: true,
      resetAt: futureHint ?? Date.now() + config.CN_QUOTA_EXHAUSTED_COOLDOWN_MS }
  }
  if ((response.status === 429 || response.status === 403) &&
      isCNFrequencyLimit(provider, response.status, await readErrorText(response))) {
    const hint = parseRateLimitReset(provider, response, await readErrorText(response))
    const futureHint = hint != null && hint > Date.now() ? hint : null
    return { penalty: config.CN_RATE_LIMIT_COOLDOWN_MS === 0 && futureHint == null ? null : 'rate_limited', retryable: true, accountScoped: true,
      resetAt: futureHint ?? Date.now() + config.CN_RATE_LIMIT_COOLDOWN_MS }
  }
  if (response.status === 429) {
    const text = await readErrorText(response)
    if (provider === 'claude' && isAnthropicFableOnlyWindowExceeded(response.headers, model)) {
      // Keep the exported two-argument helper backward compatible for callers
      // that cannot identify the requested model. The relay loop always passes
      // the model and takes the model-scoped path below.
      if (!model) return { penalty: null, retryable: true }
      return {
        penalty: 'rate_limited',
        retryable: true,
        resetAt: parseRateLimitReset(provider, response, text),
        modelScoped: true,
        accountScoped: false,
      }
    }
    const openaiAccountQuota =
      provider === 'openai' &&
      (parseCodexReset(response.headers) != null || isOpenaiQuotaExhaustedBody(text))
    const openaiBalanceExhausted = textLooksAccountBalanceExhausted(text)
    const openaiSpark = provider === 'openai' && isOpenaiSparkModel(model)
    const resetAt = parseRateLimitReset(provider, response, text)
    return {
      penalty: 'rate_limited',
      retryable: true,
      resetAt,
      bare429: provider === 'antigravity' && isBareAntigravity429(response.status, text, resetAt),
      // Spark's quota headers describe the Spark model dimension, not the
      // account. Keep the reset timestamp but write a model cooldown.
      modelScoped: provider === 'antigravity' ? !openaiBalanceExhausted : openaiSpark
        ? !openaiBalanceExhausted
        : openaiAccountQuota
          ? false
          : isOpenaiModelScopedLimit(provider, response, text, model),
      accountScoped: openaiBalanceExhausted || (!openaiSpark && openaiAccountQuota),
    }
  }
  if (response.status === 401) {
    const text = await readErrorText(response)
    if (isTokenRevoked(text)) {
      return { penalty: null, retryable: true, disable: true }
    }
    return { penalty: 'error', retryable: true, accountScoped: true }
  }
  if (response.status === 402) {
    const text = await readErrorText(response)
    if (isWorkspaceDeactivated(text)) {
      return { penalty: null, retryable: true, disable: true }
    }
    return {
      penalty: textLooksAccountBalanceExhausted(text) ? 'rate_limited' : 'error',
      retryable: true,
      accountScoped: true,
    }
  }
  if (response.status === 408) {
    return { penalty: 'error', retryable: true }
  }
  if (response.status >= 500) {
    const text = await readErrorText(response)
    // Overload wording => the account is fine, the upstream queue is not.
    if (upstreamReportsOverload(text)) {
      return {
        penalty: 'rate_limited',
        retryable: true,
        resetAt: Date.now() + UPSTREAM_OVERLOAD_COOLDOWN_MS,
        modelScoped: true,
      }
    }
    // A generation gateway timing out does not invalidate the API credential.
    // Keep a brief model cooldown, while preserving account-level quota pauses.
    if (provider === 'grsai' && [502, 503, 504].includes(response.status)
      && !textLooksRateLimited(text) && !textLooksAccountBalanceExhausted(text)
      && !/insufficient.*(?:credits|points|balance)|积分不足|余额不足/i.test(text)) {
      return { penalty: 'error', retryable: true, modelScoped: true,
        resetAt: Date.now() + UPSTREAM_OVERLOAD_COOLDOWN_MS }
    }
    return { penalty: 'error', retryable: true }
  }
  if (response.status === 400 || response.status === 403) {
    const text = await readErrorText(response)
    const balanceExhausted = textLooksAccountBalanceExhausted(text)
    const kimiConcurrency = response.status === 403 && isKimiConcurrencyLimit403(provider, text)
    if (balanceExhausted || kimiConcurrency || textLooksRateLimited(text)) {
      return {
        penalty: 'rate_limited',
        retryable: true,
        resetAt: parseRateLimitReset(provider, response, text),
        modelScoped: isOpenaiModelScopedLimit(provider, response, text, model),
        accountScoped: balanceExhausted || kimiConcurrency,
      }
    }
    if (provider === 'openai' && response.status === 403 && isOpenaiToolFeatureUnavailable403(text)) {
      // Tool/feature refusal on this account's plan: try another account without
      // cooling or disabling the current OAuth credential.
      return { penalty: null, retryable: true }
    }
  }
  return { penalty: null, retryable: false }
}

/**
 * True when a 5xx body blames the upstream's own queue rather than our account
 * (GrsAI answers `502 {"error":"excessive system load"}` when its image workers
 * are saturated). Exported for unit testing the short-cooldown branch.
 */
export function upstreamReportsOverload(text: string): boolean {
  const lower = text.toLowerCase()
  return UPSTREAM_OVERLOAD_MARKERS.some(marker => lower.includes(marker))
}

/** Relay gateways retry transient backend failures in place, but rotate exhausted credentials. */
export function shouldRetrySameRelayAccount(failure: UpstreamFailure): boolean {
  return failure.retryable && failure.accountScoped !== true && !failure.modelUnavailable
}

type FailureRetryMode = 'same-account' | 'next-account'

/** Applies account/model state for one failed attempt and returns retry routing. */
async function applyFailureSideEffects(
  failure: UpstreamFailure,
  accountId: string,
  model: string,
  sessionKey: string | null,
  relayToRelay: boolean,
  allowSameAccountRetry: boolean,
): Promise<FailureRetryMode> {
  if (failure.disable) {
    await disableAccount(accountId)
    if (sessionKey) await clearStickyAccount(sessionKey, accountId)
    return 'next-account'
  }

  if (allowSameAccountRetry && (failure.transientResponse || relayToRelay) && shouldRetrySameRelayAccount(failure)) {
    return 'same-account'
  }

  if (failure.penalty) {
    if (failure.modelScoped && (!relayToRelay || failure.modelUnavailable)) {
      await penalizeAccountModel(accountId, model, failure.penalty, failure.resetAt)
    } else {
      const cooldownUntil = relayToRelay && !failure.accountScoped
        ? Date.now() + RELAY_TO_RELAY_COOLDOWN_MS
        : failure.resetAt
      await penalizeAccount(accountId, failure.penalty, cooldownUntil)
    }
  }
  if (failure.accountScoped && sessionKey) await clearStickyAccount(sessionKey, accountId)
  return 'next-account'
}

function responsesTerminalFailureStatus(code: string, message: string): number {
  const text = `${code} ${message}`.toLowerCase()
  if (isHardResponsesFailure(text)) return 400
  if (text.includes('unauthorized') || text.includes('invalid_api_key') || text.includes('authentication')) return 401
  if (text.includes('insufficient_balance') || text.includes('insufficient balance')) return 402
  if (
    text.includes('rate_limit') ||
    text.includes('usage_limit') ||
    text.includes('gousagelimit') ||
    text.includes('quota') ||
    text.includes('capacity') ||
    text.includes('overloaded') ||
    text.includes('too many requests') ||
    text.includes('temporarily unavailable')
  ) return 429
  return 502
}

function isHardResponsesFailure(text: string): boolean {
  return (
    text.includes('cyber_policy') ||
    text.includes('policy_violation') ||
    text.includes('cyber-security') ||
    text.includes('invalid_request') ||
    text.includes('invalid_argument') ||
    text.includes('content_filter') ||
    text.includes('moderation') ||
    text.includes('permission') ||
    text.includes('forbidden')
  )
}

/**
 * Classifies a semantic Responses terminal carried inside an HTTP 200 SSE
 * response. This is used by buffered Chat-Completions adapters before they
 * commit a response to the client.
 */
export async function classifyBufferedResponsesFailure(
  provider: string,
  text: string,
  model = '',
  headers?: Headers,
): Promise<UpstreamFailure | null> {
  const terminal = inspectResponsesSseTerminalFailure(text)
  if (!terminal || terminal.hasOutput) return null

  // Policy blocks are terminal request decisions, even when their message
  // happens to contain words such as "quota" or "exceeded". Do not let the
  // generic HTTP-400 marker heuristic turn them into a retry/failover.
  const terminalText = `${terminal.code} ${terminal.message}`.toLowerCase()
  if (
    isOpenAIStreamDeterministicClientError(terminal.error, terminal.message) ||
    isResponsesInputError(terminal.error) ||
    isHardResponsesFailure(terminalText)
  ) {
    return { penalty: null, retryable: false }
  }

  const serialized = JSON.stringify({ error: terminal.error })
  if (provider === 'openai' && (terminal.httpStatus == null || [400, 404].includes(terminal.httpStatus)) &&
      isModelUnavailable(provider, serialized)) {
    return { penalty: 'error', retryable: true, modelScoped: true, modelUnavailable: true }
  }
  const hasExplicitReset = terminal.error.resets_at != null || terminal.error.resets_in_seconds != null
  const syntheticStatus = terminal.httpStatus ?? (hasExplicitReset
    ? 429
    : responsesTerminalFailureStatus(terminal.code, terminal.message))
  const synthetic = new Response(serialized, { status: syntheticStatus, headers })
  return classifyUpstreamFailure(provider, synthetic, model)
}

/**
 * Classifies a terminal upstream error event (`response.failed` / `error`)
 * received after streaming output already started. Failover is no longer
 * possible, but account/model cooldowns and token-revocation disables still
 * need to take effect so exhausted or revoked accounts do not stay pinned.
 */
export async function classifyMidStreamTerminalFailure(
  provider: string,
  event: Record<string, unknown>,
  model = '',
  headers?: Headers,
): Promise<UpstreamFailure | null> {
  const type = typeof event.type === 'string' ? event.type : ''
  if (type !== 'response.failed' && type !== 'error') return null
  const responseObj = jsonRecord(event.response)
  const rawError = jsonRecord(responseObj?.error) ?? jsonRecord(event.error) ?? event
  const rawCode = rawError.code ?? rawError.type
  const code = typeof rawCode === 'string' && rawCode.trim() ? rawCode.trim() : type
  const rawMessage = rawError.message
  const message = typeof rawMessage === 'string' && rawMessage.trim() ? rawMessage.trim() : ''
  const combined = `${code} ${message}`.toLowerCase()
  if (
    isOpenAIStreamDeterministicClientError(rawError, message) ||
    isResponsesInputError(rawError) ||
    isHardResponsesFailure(combined)
  ) {
    return { penalty: null, retryable: false }
  }
  const explicitStatus = [rawError.status_code, rawError.status, event.status_code, event.status]
    .map(value => (typeof value === 'string' && /^\d{3}$/.test(value) ? Number(value) : value))
    .find((value): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 400 && value <= 599)
  const hasExplicitReset = rawError.resets_at != null || rawError.resets_in_seconds != null
  let syntheticStatus: number
  if (explicitStatus !== undefined) {
    syntheticStatus = explicitStatus
  } else if (hasExplicitReset) {
    syntheticStatus = 429
  } else if (code === 'rate_limit_error' || code === 'overloaded_error') {
    syntheticStatus = 429
  } else if (code === 'authentication_error') {
    syntheticStatus = 401
  } else {
    syntheticStatus = responsesTerminalFailureStatus(code, message)
  }
  const serialized = JSON.stringify({ error: rawError })
  return classifyUpstreamFailure(provider, new Response(serialized, { status: syntheticStatus, headers }), model)
}

const OPENAI_IMAGE_CAPABILITY_LOSS_MARKERS = [
  'image_generation',
  "not found in 'tools' parameter",
] as const

function isOpenAIImageCapabilityLossText(text: string): boolean {
  const normalized = text.toLowerCase()
  return OPENAI_IMAGE_CAPABILITY_LOSS_MARKERS.every((marker) => normalized.includes(marker))
}

function openAIImageCapabilityFailure(cooldownMs: number): UpstreamFailure {
  return {
    penalty: 'rate_limited',
    retryable: true,
    resetAt: Date.now() + cooldownMs,
    modelScoped: true,
    accountScoped: false,
  }
}

function openAIImageUnavailableCooldownMs(): number {
  return config.OPENAI_IMAGE_UNAVAILABLE_COOLDOWN_MINUTES * 60_000
}

/**
 * The Images endpoint builds the image_generation tool request itself, so this
 * exact upstream 400 cannot be caused by an untrusted client omitting the tool.
 * Cool only the account's image capability and try another account.
 */
export async function classifyOpenAIImageUpstreamFailure(
  response: Response,
  model: string,
  cooldownMs = openAIImageUnavailableCooldownMs(),
): Promise<UpstreamFailure> {
  if (isNativeImageModel(model) && !response.ok) {
    try {
      const payload = await response.clone().json() as { usage?: unknown; data?: unknown[]; svg_usage?: { input_tokens?: number; output_tokens?: number } }
      const usage = parseNativeImageUsage(payload.usage)
      const hasUsage = Object.values(usage).some(value => typeof value === 'number' && value > 0)
      if (hasUsage || payload.data?.length || (payload.svg_usage?.input_tokens ?? 0) > 0 || (payload.svg_usage?.output_tokens ?? 0) > 0) return { penalty: null, retryable: false }
    } catch { /* Ordinary HTTP errors use the existing policy below. */ }
  }
  if (response.status === 400) {
    const text = await readErrorText(response)
    if (isOpenAIImageCapabilityLossText(text)) {
      return openAIImageCapabilityFailure(cooldownMs)
    }
  }
  return classifyUpstreamFailure('openai', response, model)
}

async function classifyMiniMaxImageUpstreamFailure(
  response: Response,
  model: string,
): Promise<UpstreamFailure> {
  if (!response.ok) {
    const text = await bufferedUpstreamText(response)
    try {
      if (hasMiniMaxImageBillableWork(JSON.parse(text))) return { penalty: null, retryable: false }
    } catch { /* Ordinary HTTP errors use the standard classifier below. */ }
    if ([408, 502, 503, 504].includes(response.status)) {
      return { penalty: null, retryable: false }
    }
  }
  return classifyUpstreamFailure('minimax', response, model)
}

/**
 * Classifies an image-generation failure carried by an HTTP-200 Responses SSE
 * body before the buffered Images response is committed to the client.
 */
export async function classifyBufferedOpenAIImageFailure(
  text: string,
  request: OpenAIImagesRequestBody,
  model: string,
  cooldownMs = openAIImageUnavailableCooldownMs(),
): Promise<UpstreamFailure | null> {
  const converted = isNativeImageModel(request.model) ? convertNativeImageResponse(text, request) : convertOpenAIImagesSse(text, request)
  if (converted.status !== 'error') return null

  // A native failure can include billable partial work. Return and record it
  // instead of discarding its usage during failover and paying for a replay.
  if (isNativeImageModel(request.model) && (Object.entries(converted.usage).some(([key, value]) =>
    (key.endsWith('Tokens') || key === 'imageCount') && typeof value === 'number' && value > 0) ||
    (converted.usage.svgUsage && converted.usage.svgUsage.inputTokens + converted.usage.svgUsage.outputTokens > 0))) {
    return { penalty: null, retryable: false }
  }

  const serialized = JSON.stringify(converted.body)
  const error = parsedErrorObject(serialized)
  const code = normalizedMessage(error?.code ?? error?.type)
  const message = normalizedMessage(error?.message)
  const combined = `${code} ${message}`

  if (
    converted.failureSource === 'upstream' &&
    (code === 'image_generation_unavailable' || isOpenAIImageCapabilityLossText(serialized))
  ) {
    return openAIImageCapabilityFailure(cooldownMs)
  }

  // A policy/moderation decision belongs to this request and must not walk the
  // account pool, even when its prose happens to mention limits or capacity.
  if (isHardResponsesFailure(combined)) {
    return { penalty: null, retryable: false }
  }

  // A plain-text answer or an empty successful terminal only says that this
  // turn did not produce an image. Try another account, but do not persist any
  // account/model state or a single prompt can cool the entire pool.
  if (
    converted.failureSource === 'model_text' ||
    converted.failureSource === 'missing_output'
  ) {
    return { penalty: null, retryable: true }
  }

  const status = converted.httpStatus ?? 502
  return classifyUpstreamFailure('openai', new Response(serialized, { status }), model)
}

function bufferedUpstreamText(upstream: Response, provider?: ProviderHandler): Promise<string> {
  let pending = bufferedTranscripts.get(upstream)
  if (!pending) {
    pending = (provider?.bufferedResponsesProtocol || provider?.responsesProtocol) && upstream.ok
      ? readResponsesSse(upstream) : readBoundedText(upstream)
    if (upstream.ok && provider?.bufferedResponsesProtocol && provider.bufferSseResponse) {
      pending = pending.then(text => {
        const json = text.trimStart().startsWith('{') ? parseResponseObject(text) : null
        return json && (json.object === 'response' || Array.isArray(json.output))
          ? `data: ${JSON.stringify(responsesJsonTerminal(json))}\n\n` : text
      })
    }
    bufferedTranscripts.set(upstream, pending)
  }
  return pending
}

async function inspectBufferedUpstreamFailure(
  upstream: Response,
  provider: ProviderHandler,
  model: string,
): Promise<UpstreamFailure | null> {
  if (
    (!provider.bufferedResponsesProtocol && !provider.classifyBufferedFailure) ||
    !upstream.ok
  ) return null
  try {
    const text = await bufferedUpstreamText(upstream, provider)
    if (!upstream.headers.get('content-type')?.includes('text/event-stream') && !bodyHasSseFraming(text) && !provider.bufferJsonResponse) return null
    if (provider.classifyBufferedFailure) {
      return await provider.classifyBufferedFailure(text, model, upstream.headers)
    }
    return await classifyBufferedResponsesFailure(provider.id, text, model, upstream.headers)
  } catch (error) {
    if (error instanceof UpstreamResourceError || error instanceof UpstreamMemoryError) throw error
    return null
  }
}

/**
 * OpenAI rate-limit scope heuristic: the Codex backend reports account-wide
 * 5h/weekly quota windows via response headers. A rate-limit response WITHOUT
 * that evidence (e.g. a plan-gated model's 400/429) is most likely scoped to
 * the requested model, so we cool down only that model instead of blanking
 * the whole account for every other model. The trade-off leans deliberately
 * toward availability: a mis-scoped account-wide limit just retries other
 * models against the same account, while the reverse (account-wide cooldown
 * for a model-only limit) takes the account out of rotation entirely.
 */
function isOpenaiModelScopedLimit(provider: string, response: Response, text = '', model = ''): boolean {
  if (provider !== 'openai') return false
  if (isOpenaiSparkModel(model)) return !textLooksAccountBalanceExhausted(text)
  if (
    response.status === 429 &&
    (parseCodexReset(response.headers) != null || isOpenaiQuotaExhaustedBody(text))
  ) {
    return false
  }
  return parseCodexReset(response.headers) == null
}

type RelayAccount = NonNullable<Awaited<ReturnType<typeof pickAccount>>>

function imageModelAllowed(key: AuthedApiKey, requestedModel: string, mappedModel: string): boolean {
  return isGroupModelAllowed(requestedModel, key.groupAllowedModels) &&
    isAnyAllowedModel([requestedModel, mappedModel], key.allowedModels)
}

async function pickOpenAIImageAccount(request: FastifyRequest, body: OpenAIImagesRequestBody, mappedModel: string) {
  const key = request.apiKey!
  if (!config.OPENAI_IMAGE_GENERATION_ENABLED || !isProviderAllowed('openai', key) || !imageModelAllowed(key, body.model, mappedModel)) return null

  const mapped = bodyWithMappedModel(body, mappedModel)
  const session = computeSessionInfo('openai', key.id, request.headers, mapped)
  try {
    return await pickAccount('openai', [], session?.key ?? null, key.accountGroupId, mappedModel, requestedImageTier(mapped, true) ?? 'auto')
  } catch (error) {
    if (jsonRecord(error)?.code === 'image_size_tier_unavailable') return null
    throw error
  }
}

function executeImageRelay(
  request: FastifyRequest, reply: FastifyReply, provider: ProviderHandler,
  body: OpenAIImagesRequestBody, mappedModel: string, initialAccount?: RelayAccount,
): Promise<void> {
  const key = request.apiKey!
  return withLiveImageRequest({ apiKeyId: key.id, userId: key.userId, provider: provider.id,
    model: mappedModel, requestedModel: body.model, requestInput: summarizeOpenAIImagesRequest(body) },
  () => executeRelay(request, reply, provider, body, initialAccount), () => reply.statusCode)
}

function executeOpenAIImageRelay(
  request: FastifyRequest, reply: FastifyReply, body: OpenAIImagesRequestBody,
  mappedRequest: OpenAIImagesRequestBody, initialAccount?: RelayAccount,
): Promise<void> {
  const native = isNativeImageModel(mappedRequest.model)
  return executeImageRelay(request, reply, {
    id: 'openai',
    forceStream: false,
    parseRoute: () => ({ model: body.model, action: `images.${body.__image_endpoint}` }),
    callUpstream: (token, input, ctx) => relayOpenaiImages(token, input,
      (ctx.account.metadata as { openai?: { chatgptAccountId?: string } } | null)?.openai?.chatgptAccountId),
    classifyUpstreamFailure: (response, model) => classifyOpenAIImageUpstreamFailure(response, model),
    classifyBufferedFailure: (text, model) => classifyBufferedOpenAIImageFailure(text, mappedRequest, model),
    createStreamParser: () => native ? createNativeImagesUsageParser(mappedRequest) : createOpenAIImagesUsageParser(mappedRequest),
    parseJsonUsage: () => emptyUsage(),
    parseStreamEventsFrom: 'upstream',
    bufferSseResponse: (text) => native ? convertNativeImageResponse(text, mappedRequest) : convertOpenAIImagesSse(text, mappedRequest),
    ...(native ? { bufferJsonResponse: (text: string) => convertNativeImageResponse(text, mappedRequest) } : {}),
    createStreamTransform: () => native ? createNativeImagesStreamTransform(mappedRequest) : createOpenAIImagesStreamTransform(mappedRequest),
    summarizeRequestInput: summarizeOpenAIImagesRequest,
  }, body, mappedRequest.model, initialAccount)
}

/** Reuse the synchronous Images relay for the Studio's automatic selection. */
export async function tryStudioOpenAIImage(
  request: FastifyRequest, reply: FastifyReply,
  input: Pick<GrsaiGenerateRequest, 'prompt' | 'aspectRatio' | 'quality' | 'images' | 'mask' | 'background'>,
): Promise<boolean> {
  const { prompt, aspectRatio, quality, images, mask, background } = input
  const endpoint = images?.length ? 'edits' : 'generations'
  const flare = 'gpt-image-2.6-flare'
  const sunburst = 'gpt-image-2.6-sunburst'
  const preferredModels = endpoint === 'edits' ? [sunburst, flare] : [flare, sunburst]
  const key = request.apiKey!
  const model = [...preferredModels, DEFAULT_IMAGE_MODEL].find(candidate => imageModelAllowed(key, candidate, candidate))
  if (!model) return false

  const body = parseOpenAIImagesRequest({ model, prompt, size: aspectRatio, quality, images, mask, background,
    response_format: 'url' }, 'application/json', endpoint, { deferModelValidation: true })
  const account = await pickOpenAIImageAccount(request, body, body.model)
  if (!account) return false

  try { validateOpenAIImagesRequestModel(body, body.model) }
  catch (error) {
    await sendInvalidImageRequest(reply, error)
    return true
  }
  await executeOpenAIImageRelay(request, reply, body, body, account)
  return true
}

async function sendInvalidImageRequest(reply: FastifyReply, error: unknown): Promise<void> {
  await reply.code(400).send({ error: { type: 'invalid_request_error', code: 'invalid_image_request', message: (error as Error).message } })
}

/** Registers the provider relay endpoints. */
export function registerRelayRoutes(app: FastifyInstance): void {
  registerResponsesUtf8Validation(app)
  registerRequestFieldConflictValidation(app)
  const imageBodyLimit = 128 * 1024 * 1024
  // DeepSeek vision accepts up to 48 MiB JSON requests (base64 images included).
  // Keep headroom for JSON encoding while leaving the global limit unchanged.
  const multimodalBodyLimit = 64 * 1024 * 1024
  app.addContentTypeParser(/^multipart\/form-data\b/i, { parseAs: 'buffer' }, (request, body, done) => {
    const contentType = Array.isArray(request.headers['content-type'])
      ? request.headers['content-type'][0] ?? ''
      : request.headers['content-type'] ?? ''
    const conflict = findConflictingRequestField(contentType, body)
    if (conflict) {
      done(new RequestFieldConflictError(conflict))
      return
    }
    done(null, body)
  })
  const claudeHandler = (request: FastifyRequest, reply: FastifyReply) =>
    executeRelay(request, reply, PROVIDERS.claude!)
  const claudeChatHandler = (request: FastifyRequest, reply: FastifyReply) =>
    executeRelay(request, reply, PROVIDERS['claude-chat']!)
  const openaiHandler = (request: FastifyRequest, reply: FastifyReply) =>
    executeRelay(request, reply, PROVIDERS.openai!)
  const openaiChatHandler = (request: FastifyRequest, reply: FastifyReply) =>
    executeRelay(request, reply, PROVIDERS['openai-chat']!)
  const openaiImagesHandler = (endpoint: OpenAIImagesEndpoint, explicitProvider?: 'openai' | 'grsai' | 'minimax') =>
    async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
      // Retain the supplier fallback for keys with GrsAI and no OpenAI permission.
      // A MiniMax model ID can still select MiniMax below.
      // Explicit provider paths always select that provider, even for shared IDs.
      const allowed = request.apiKey!.allowedProviders
      let imageProvider: 'openai' | 'grsai' | 'minimax' = explicitProvider ?? (
        allowed?.includes('grsai') && !allowed.includes('openai') ? 'grsai'
          : allowed?.includes('minimax') && !allowed.includes('openai') ? 'minimax'
            : 'openai'
      )
      let body: OpenAIImagesRequestBody
      try {
        const contentType = Array.isArray(request.headers['content-type'])
          ? request.headers['content-type'][0] ?? ''
          : request.headers['content-type'] ?? ''
        body = parseOpenAIImagesRequest(request.body, contentType, endpoint, {
          deferModelValidation: true,
          ...(imageProvider === 'minimax' ? { defaultModel: MINIMAX_IMAGE_MODEL } : {}),
        })
      } catch (error) {
        await sendInvalidImageRequest(reply, error)
        return
      }
      const requestedModel = body.model
      const key = request.apiKey!
      const mappedRequest: OpenAIImagesRequestBody = { ...body, model: mapRequestedModel(requestedModel, key.modelMappings) }
      if (!explicitProvider) {
        const inferred = inferProviderForModel(mappedRequest.model)
        if (inferred === 'grsai' || inferred === 'minimax') imageProvider = inferred
      }
      // The neutral path can route the shared default before any billable call.
      const canUseGrsaiFallback = !explicitProvider && imageProvider === 'openai' && mappedRequest.model === DEFAULT_IMAGE_MODEL &&
        isProviderAllowed('grsai', key) && imageModelAllowed(key, requestedModel, mappedRequest.model)
      const initialAccount = canUseGrsaiFallback ? await pickOpenAIImageAccount(request, body, mappedRequest.model) : null
      if (canUseGrsaiFallback && !initialAccount) imageProvider = 'grsai'

      try {
        if (imageProvider === 'grsai') buildGrsaiImageRequest(mappedRequest)
        else if (imageProvider === 'minimax') buildMiniMaxImageRequest(mappedRequest)
        else validateOpenAIImagesRequestModel(body, mappedRequest.model)
      } catch (error) {
        await sendInvalidImageRequest(reply, error)
        return
      }
      if (imageProvider === 'openai' && !config.OPENAI_IMAGE_GENERATION_ENABLED) {
        await reply.code(403).send({ error: { type: 'permission_error', code: 'image_generation_disabled', message: 'OpenAI image generation is disabled on this gateway.' } })
        return
      }
      if (imageProvider === 'grsai') {
        const parser = () => createGrsaiImageStream(mappedRequest)
        await executeImageRelay(request, reply, {
          id: 'grsai', forceStream: false,
          parseRoute: () => ({ model: requestedModel, action: `images.${endpoint}` }),
          callUpstream: (token, input, ctx) => relayGrsaiImages(token, input as OpenAIImagesRequestBody, ctx.account.proxyUrl),
          // A submission timeout can hide an accepted paid generation. Return
          // the failure instead of automatically submitting a duplicate task.
          classifyUpstreamFailure: async response => ({ ...(await classifyUpstreamFailure('grsai', response, mappedRequest.model)), retryable: false }),
          createStreamParser: parser, parseJsonUsage: grsaiImageUsage,
          parseStreamEventsFrom: 'upstream', createStreamTransform: () => {
            const stream = parser()
            return { transform: raw => { stream.feed(raw); return stream.transform(raw) }, flush: stream.flush,
              status: () => stream.result().imageCount ? 'success' : 'error' }
          },
          summarizeRequestInput: summarizeOpenAIImagesRequest,
        }, body, mappedRequest.model)
        return
      }
      if (imageProvider === 'minimax') {
        await executeImageRelay(request, reply, {
          id: 'minimax', forceStream: false,
          parseRoute: () => ({ model: requestedModel, action: `images.${endpoint}` }),
          callUpstream: (token, input, ctx) => relayMiniMaxImages(token, input as OpenAIImagesRequestBody, ctx.account.proxyUrl),
          classifyUpstreamFailure: (response, model) => classifyMiniMaxImageUpstreamFailure(response, model),
          createStreamParser: () => createMiniMaxImagesStreamParser(mappedRequest),
          parseJsonUsage: payload => parseMiniMaxImageUsage(
            payload,
            mappedRequest.model,
            typeof mappedRequest.size === 'string' && mappedRequest.size !== 'auto' ? mappedRequest.size : undefined,
          ),
          summarizeRequestInput: summarizeOpenAIImagesRequest,
        }, body, mappedRequest.model)
        return
      }
      await executeOpenAIImageRelay(request, reply, body, mappedRequest, initialAccount ?? undefined)
    }
  const geminiHandler = (request: FastifyRequest, reply: FastifyReply) =>
    executeRelay(request, reply, PROVIDERS.gemini!)
  const deepseekHandler = (request: FastifyRequest, reply: FastifyReply) =>
    executeRelay(request, reply, PROVIDERS.deepseek!)
  const deepseekChatHandler = (request: FastifyRequest, reply: FastifyReply) =>
    executeRelay(request, reply, PROVIDERS['deepseek-chat']!)
  const deepseekResponsesHandler = (request: FastifyRequest, reply: FastifyReply) =>
    executeRelay(request, reply, PROVIDERS['deepseek-responses']!)
  const xiaomiHandler = (request: FastifyRequest, reply: FastifyReply) =>
    executeRelay(request, reply, PROVIDERS.xiaomi!)
  const xiaomiChatHandler = (request: FastifyRequest, reply: FastifyReply) =>
    executeRelay(request, reply, PROVIDERS['xiaomi-chat']!)
  const xiaomiResponsesHandler = (request: FastifyRequest, reply: FastifyReply) =>
    executeRelay(request, reply, PROVIDERS['xiaomi-responses']!)
  const zhipuHandler = (request: FastifyRequest, reply: FastifyReply) =>
    executeRelay(request, reply, PROVIDERS.zhipu!)
  const zhipuChatHandler = (request: FastifyRequest, reply: FastifyReply) =>
    executeRelay(request, reply, PROVIDERS['zhipu-chat']!)
  const zhipuResponsesHandler = (request: FastifyRequest, reply: FastifyReply) =>
    executeRelay(request, reply, PROVIDERS['zhipu-responses']!)
  const qwenHandler = (request: FastifyRequest, reply: FastifyReply) =>
    executeRelay(request, reply, PROVIDERS.qwen!)
  const qwenChatHandler = (request: FastifyRequest, reply: FastifyReply) =>
    executeRelay(request, reply, PROVIDERS['qwen-chat']!)
  const qwenResponsesHandler = (request: FastifyRequest, reply: FastifyReply) =>
    executeRelay(request, reply, PROVIDERS['qwen-responses']!)
  const kimiHandler = (request: FastifyRequest, reply: FastifyReply) =>
    executeRelay(request, reply, PROVIDERS.kimi!)
  const kimiChatHandler = (request: FastifyRequest, reply: FastifyReply) =>
    executeRelay(request, reply, PROVIDERS['kimi-chat']!)
  const kimiResponsesHandler = (request: FastifyRequest, reply: FastifyReply) =>
    executeRelay(request, reply, PROVIDERS['kimi-responses']!)
  const grokHandler = (request: FastifyRequest, reply: FastifyReply) =>
    executeRelay(request, reply, PROVIDERS.grok!)
  const grokChatHandler = (request: FastifyRequest, reply: FastifyReply) =>
    executeRelay(request, reply, PROVIDERS['grok-chat']!)
  const sub2apiHandler = (request: FastifyRequest, reply: FastifyReply) =>
    executeRelay(request, reply, PROVIDERS.sub2api!)
  const sub2apiChatHandler = (request: FastifyRequest, reply: FastifyReply) =>
    executeRelay(request, reply, PROVIDERS['sub2api-chat']!)
  const sub2apiGeminiHandler = (request: FastifyRequest, reply: FastifyReply) =>
    executeRelay(request, reply, PROVIDERS['sub2api-gemini']!)
  const sub2apiInteractionsHandler = (request: FastifyRequest, reply: FastifyReply) =>
    executeRelay(request, reply, PROVIDERS['sub2api-interactions']!)
  const sub2apiResponsesHandler = (request: FastifyRequest, reply: FastifyReply) =>
    executeRelay(request, reply, PROVIDERS['sub2api-responses']!)

  app.post('/api/claude/v1/messages', { preHandler: requireApiKey }, claudeHandler)
  // Claude via the OpenAI Chat Completions surface: OpenAI clients can point
  // base URL=https://your-host/api/claude/v1 and call a Claude subscription.
  app.post('/api/claude/v1/chat/completions', { preHandler: requireApiKey }, claudeChatHandler)
  app.post('/api/openai/v1/responses', { preHandler: requireApiKey }, openaiHandler)
  app.post('/api/openai/v1/responses/input_tokens', { preHandler: requireApiKey }, sendResponsesInputTokens)
  app.post('/api/minimax/v1/responses/input_tokens', { preHandler: requireApiKey }, sendResponsesInputTokens)
  app.post('/api/openai/v1/chat/completions', { preHandler: requireApiKey }, openaiChatHandler)
  app.post('/api/openai/v1/images/generations', { preHandler: requireApiKey, bodyLimit: imageBodyLimit }, openaiImagesHandler('generations', 'openai'))
  app.post('/api/openai/v1/images/edits', { preHandler: requireApiKey, bodyLimit: imageBodyLimit }, openaiImagesHandler('edits', 'openai'))
  app.post('/api/grsai/v1/images/generations', { preHandler: requireApiKey, bodyLimit: imageBodyLimit }, openaiImagesHandler('generations', 'grsai'))
  app.post('/api/grsai/v1/images/edits', { preHandler: requireApiKey, bodyLimit: imageBodyLimit }, openaiImagesHandler('edits', 'grsai'))
  app.get('/api/grsai/v1/models', { preHandler: requireApiKey }, (request, reply) => sendOpenAIStyleModelList(request, reply, 'grsai'))
  const studioImageOptions = { preHandler: requireApiKey, bodyLimit: imageBodyLimit, onSend: withStudioFiles('image') }
  app.post('/api/media/v1/images/generations', studioImageOptions, openaiImagesHandler('generations', 'grsai'))
  app.post('/api/media/v1/images/edits', studioImageOptions, openaiImagesHandler('edits', 'grsai'))
  for (const { prefix, admin } of studioScopes) {
    const options = { ...studioImageOptions, preHandler: requireStudioSession(admin) }
    app.post(`${prefix}/images/generations`, options, openaiImagesHandler('generations', 'grsai'))
    app.post(`${prefix}/images/edits`, options, openaiImagesHandler('edits', 'grsai'))
  }
  app.get('/api/media/v1/models', { preHandler: requireApiKey }, (request, reply) => sendOpenAIStyleModelList(request, reply, 'grsai'))
  // Gemini API surface: /v1beta/models/{model}:{action}. The wildcard
  // captures `{model}:{action}` in a single segment.
  app.post('/api/gemini/v1beta/models/*', { preHandler: requireApiKey }, geminiHandler)
  app.post('/api/antigravity/v1/messages', { preHandler: requireApiKey, bodyLimit: multimodalBodyLimit },
    (request, reply) => executeRelay(request, reply, PROVIDERS.antigravity!))
  app.post('/api/antigravity/v1/messages/count_tokens', { preHandler: requireApiKey }, sendAntigravityInputTokens)
  app.post('/v1/messages/count_tokens', { preHandler: requireApiKey }, (request, reply) => {
    if (request.apiKey?.allowedProviders?.length !== 1 || request.apiKey.allowedProviders[0] !== 'antigravity') return reply.code(404).send({ error: 'not found' })
    return sendAntigravityInputTokens(request, reply)
  })
  app.post('/api/antigravity/v1beta/models/*', { preHandler: requireApiKey, bodyLimit: multimodalBodyLimit },
    (request, reply) => executeRelay(request, reply, PROVIDERS['antigravity-gemini']!))
  app.get('/api/antigravity/v1/models', { preHandler: requireApiKey }, (request, reply) => sendOpenAIStyleModelList(request, reply, 'antigravity'))
  app.get('/api/antigravity/v1beta/models', { preHandler: requireApiKey }, sendGeminiModelList)
  app.get('/api/antigravity/v1beta/models/*', { preHandler: requireApiKey }, sendGeminiModel)

  // DeepSeek: Anthropic-compatible endpoint under /api/deepseek prefix.
  // Claude Code: ANTHROPIC_BASE_URL=https://your-host/api/deepseek
  app.post('/api/deepseek/v1/messages', { preHandler: requireApiKey, bodyLimit: multimodalBodyLimit }, deepseekHandler)
  // DeepSeek: OpenAI-compatible Chat Completions compatibility endpoint. The
  // gateway converts the request to native Responses upstream, then converts
  // the result back for older OpenAI clients.
  // OpenAI clients: base URL=https://your-host/api/deepseek/v1
  app.post('/api/deepseek/v1/chat/completions', { preHandler: requireApiKey, bodyLimit: multimodalBodyLimit }, deepseekChatHandler)
  // DeepSeek: native OpenAI Responses-API surface for Codex CLI.
  // Codex: configure base_url=https://your-host/api/deepseek
  app.post('/api/deepseek/v1/responses', { preHandler: requireApiKey, bodyLimit: multimodalBodyLimit }, deepseekResponsesHandler)
  // Xiaomi MiMo: Anthropic-compatible endpoint under /api/xiaomi prefix.
  // Claude Code: ANTHROPIC_BASE_URL=https://your-host/api/xiaomi
  app.post('/api/xiaomi/v1/messages', { preHandler: requireApiKey }, xiaomiHandler)
  // Xiaomi MiMo: OpenAI-compatible Chat Completions endpoint.
  // OpenAI clients: base URL=https://your-host/api/xiaomi/v1
  app.post('/api/xiaomi/v1/chat/completions', { preHandler: requireApiKey }, xiaomiChatHandler)
  // Xiaomi MiMo: OpenAI Responses-API surface for Codex CLI. The relay rewrites
  // requests into chat/completions and translates the SSE stream back.
  // Codex: configure base_url=https://your-host/api/xiaomi
  app.post('/api/xiaomi/v1/responses', { preHandler: requireApiKey }, xiaomiResponsesHandler)
  // Zhipu GLM: Anthropic-compatible endpoint under /api/zhipu prefix.
  // Claude Code: ANTHROPIC_BASE_URL=https://your-host/api/zhipu
  app.post('/api/zhipu/v1/messages', { preHandler: requireApiKey }, zhipuHandler)
  // Zhipu GLM: OpenAI-compatible Chat Completions endpoint.
  // OpenAI clients: base URL=https://your-host/api/zhipu/v1
  app.post('/api/zhipu/v1/chat/completions', { preHandler: requireApiKey }, zhipuChatHandler)
  // Zhipu GLM: OpenAI Responses-API surface for Codex CLI. The relay rewrites
  // requests into chat/completions and translates the SSE stream back.
  // Codex: configure base_url=https://your-host/api/zhipu
  app.post('/api/zhipu/v1/responses', { preHandler: requireApiKey }, zhipuResponsesHandler)
  // Qwen (通义千问): Anthropic-compatible endpoint under /api/qwen prefix.
  // Claude Code: ANTHROPIC_BASE_URL=https://your-host/api/qwen
  app.post('/api/qwen/v1/messages', { preHandler: requireApiKey }, qwenHandler)
  // Qwen: OpenAI-compatible Chat Completions endpoint.
  // OpenAI clients: base URL=https://your-host/api/qwen/v1
  app.post('/api/qwen/v1/chat/completions', { preHandler: requireApiKey }, qwenChatHandler)
  // Qwen: OpenAI Responses-API surface for Codex CLI. The relay rewrites
  // requests into chat/completions and translates the SSE stream back.
  // Codex: configure base_url=https://your-host/api/qwen
  app.post('/api/qwen/v1/responses', { preHandler: requireApiKey }, qwenResponsesHandler)
  // Kimi (月之暗面): Anthropic-compatible endpoint under /api/kimi prefix.
  // Claude Code: ANTHROPIC_BASE_URL=https://your-host/api/kimi
  app.post('/api/kimi/v1/messages', { preHandler: requireApiKey }, kimiHandler)
  // Kimi: OpenAI-compatible Chat Completions endpoint.
  // OpenAI clients: base URL=https://your-host/api/kimi/v1
  app.post('/api/kimi/v1/chat/completions', { preHandler: requireApiKey }, kimiChatHandler)
  // Kimi: OpenAI Responses-API surface for Codex CLI. The relay rewrites
  // requests into chat/completions and translates the SSE stream back.
  // Codex: configure base_url=https://your-host/api/kimi
  app.post('/api/kimi/v1/responses', { preHandler: requireApiKey }, kimiResponsesHandler)
  // MiniMax exposes all three native protocols plus H3-Image generation/editing.
  for (const [path, handler] of [
    ['messages', 'minimax'], ['chat/completions', 'minimax-chat'], ['responses', 'minimax-responses'],
  ] as const) {
    app.post(`/api/minimax/v1/${path}`, { preHandler: requireApiKey }, (request, reply) =>
      executeRelay(request, reply, PROVIDERS[handler]!))
  }
  app.post('/api/minimax/v1/images/generations', { preHandler: requireApiKey, bodyLimit: imageBodyLimit }, openaiImagesHandler('generations', 'minimax'))
  app.post('/api/minimax/v1/images/edits', { preHandler: requireApiKey, bodyLimit: imageBodyLimit }, openaiImagesHandler('edits', 'minimax'))
  app.get('/api/minimax/v1/models', { preHandler: requireApiKey }, (request, reply) =>
    sendOpenAIStyleModelList(request, reply, 'minimax'))

  // Grok (xAI): OpenAI Responses-API surface for Codex CLI.
  // Codex: configure base_url=https://your-host/api/grok
  app.post('/api/grok/v1/responses', { preHandler: requireApiKey }, grokHandler)
  for (const path of ['/api/grok/v1/responses/compact', '/v1/responses/compact', '/responses/compact']) {
    app.post(path, { preHandler: requireApiKey, bodyLimit: multimodalBodyLimit }, (request, reply) => {
      const model = jsonRecord(request.body)?.model
      if (!path.startsWith('/api/grok/') &&
          (typeof model !== 'string' || !/^grok/i.test(mapRequestedModel(model, request.apiKey!.modelMappings)))) {
        return reply.code(404).send({ error: 'Compact endpoint unavailable for this model.' })
      }
      return grokHandler(request, reply)
    })
  }
  // Grok: OpenAI-compatible Chat Completions endpoint.
  // OpenAI clients: base URL=https://your-host/api/grok/v1
  app.post('/api/grok/v1/chat/completions', { preHandler: requireApiKey }, grokChatHandler)
  // Sub2API: relay-to-relay upstream. Configure each account with the target
  // Sub2API Base URL and API Key; requests are forwarded without model rewrites.
  app.post('/api/sub2api/v1/messages', { preHandler: requireApiKey }, sub2apiHandler)
  app.post('/api/sub2api/v1/chat/completions', { preHandler: requireApiKey }, sub2apiChatHandler)
  app.post('/api/sub2api/v1/responses', { preHandler: requireApiKey }, sub2apiResponsesHandler)
  app.post('/api/sub2api/v1beta/models/*', { preHandler: requireApiKey, bodyLimit: multimodalBodyLimit }, sub2apiGeminiHandler)
  app.post('/api/sub2api/v1beta/interactions', { preHandler: requireApiKey, bodyLimit: multimodalBodyLimit }, sub2apiInteractionsHandler)
  app.get('/api/sub2api/v1beta/models', { preHandler: requireApiKey }, sendGeminiModelList)
  app.get('/api/sub2api/v1beta/models/*', { preHandler: requireApiKey }, sendGeminiModel)


  for (const provider of ['claude', 'openai', 'deepseek', 'xiaomi', 'zhipu', 'qwen', 'kimi', 'minimax', 'grok', 'sub2api', 'antigravity'] as ProviderId[]) {
    app.get(`/api/${provider}/v1/models/:model`, { preHandler: requireApiKey }, (request, reply) => sendOpenAIStyleModelList(request, reply, provider))
  }
  app.get('/v1/models/:model', { preHandler: requireApiKey }, (request, reply) => sendOpenAIStyleModelList(request, reply))
  app.get('/models/:model', { preHandler: requireApiKey }, (request, reply) => sendOpenAIStyleModelList(request, reply))
  // ── Model discovery (GET /v1/models) ───────────────────
  app.get('/api/claude/v1/models', { preHandler: requireApiKey }, (request, reply) =>
    sendOpenAIStyleModelList(request, reply, 'claude'),
  )
  app.get('/api/openai/v1/models', { preHandler: requireApiKey }, (request, reply) =>
    sendOpenAIStyleModelList(request, reply, 'openai'),
  )
  app.get('/api/deepseek/v1/models', { preHandler: requireApiKey }, (request, reply) =>
    sendOpenAIStyleModelList(request, reply, 'deepseek'),
  )
  app.get('/api/xiaomi/v1/models', { preHandler: requireApiKey }, (request, reply) =>
    sendOpenAIStyleModelList(request, reply, 'xiaomi'),
  )
  app.get('/api/zhipu/v1/models', { preHandler: requireApiKey }, (request, reply) =>
    sendOpenAIStyleModelList(request, reply, 'zhipu'),
  )
  app.get('/api/qwen/v1/models', { preHandler: requireApiKey }, (request, reply) =>
    sendOpenAIStyleModelList(request, reply, 'qwen'),
  )
  app.get('/api/kimi/v1/models', { preHandler: requireApiKey }, (request, reply) =>
    sendOpenAIStyleModelList(request, reply, 'kimi'),
  )
  app.get('/api/sub2api/v1/models', { preHandler: requireApiKey }, (request, reply) =>
    sendOpenAIStyleModelList(request, reply, 'sub2api'),
  )
  app.get('/api/gemini/v1beta/models', { preHandler: requireApiKey }, sendGeminiModelList)
  app.get('/api/gemini/v1beta/models/*', { preHandler: requireApiKey }, sendGeminiModel)

  app.get('/v1/models', { preHandler: requireApiKey }, (request, reply) =>
    sendOpenAIStyleModelList(request, reply),
  )
  app.get('/models', { preHandler: requireApiKey }, (request, reply) =>
    sendOpenAIStyleModelList(request, reply),
  )
  app.get('/v1beta/models', { preHandler: requireApiKey }, sendGeminiModelList)
  app.get('/v1beta/models/*', { preHandler: requireApiKey }, sendGeminiModel)

  // Clean provider-native aliases so one bare base URL serves every provider:
  // - Claude:       ANTHROPIC_BASE_URL = https://api.example.com  (+ /v1/messages)
  // - OpenAI/Codex: base_url           = https://api.example.com  (+ /responses)
  // - Gemini:       base URL           = https://api.example.com  (+ /v1beta/...)
  // DeepSeek (deepseek-*), Xiaomi MiMo (mimo-*) and Zhipu GLM (glm-*) share these
  // paths and are selected by model name, so they need no separate prefix — see
  // dispatchByModel.
  const messagesHandler = dispatchByModel(PROVIDERS.claude!, [
    { test: /^deepseek/i, handler: PROVIDERS.deepseek! },
    { test: /^mimo/i, handler: PROVIDERS.xiaomi! },
    { test: /^glm/i, handler: PROVIDERS.zhipu! },
    { test: /^qwen/i, handler: PROVIDERS.qwen! },
    { test: /^minimax-/i, handler: PROVIDERS['minimax']! },
    { test: /^(kimi|moonshot)/i, handler: PROVIDERS.kimi! },
    { test: /^(k3|k3-256k|k3\.1-pro(?:-highspeed)?)$/i, handler: PROVIDERS.kimi! },
  ], PROVIDERS.sub2api!, PROVIDERS.antigravity!)
  const responsesHandler = dispatchByModel(PROVIDERS.openai!, [
    { test: /^deepseek/i, handler: PROVIDERS['deepseek-responses']! },
    { test: /^mimo/i, handler: PROVIDERS['xiaomi-responses']! },
    { test: /^glm/i, handler: PROVIDERS['zhipu-responses']! },
    { test: /^qwen/i, handler: PROVIDERS['qwen-responses']! },
    { test: /^minimax-/i, handler: PROVIDERS['minimax-responses']! },
    { test: /^(kimi|moonshot)/i, handler: PROVIDERS['kimi-responses']! },
    { test: /^(k3|k3-256k|k3\.1-pro(?:-highspeed)?)$/i, handler: PROVIDERS['kimi-responses']! },
    { test: /^grok/i, handler: PROVIDERS.grok! },
  ], PROVIDERS['sub2api-responses']!)
  const chatHandler = dispatchByModel(PROVIDERS['openai-chat']!, [
    { test: /^claude/i, handler: PROVIDERS['claude-chat']! },
    { test: /^deepseek/i, handler: PROVIDERS['deepseek-chat']! },
    { test: /^mimo/i, handler: PROVIDERS['xiaomi-chat']! },
    { test: /^glm/i, handler: PROVIDERS['zhipu-chat']! },
    { test: /^qwen/i, handler: PROVIDERS['qwen-chat']! },
    { test: /^minimax-/i, handler: PROVIDERS['minimax-chat']! },
    { test: /^(kimi|moonshot)/i, handler: PROVIDERS['kimi-chat']! },
    { test: /^(k3|k3-256k|k3\.1-pro(?:-highspeed)?)$/i, handler: PROVIDERS['kimi-chat']! },
    { test: /^grok/i, handler: PROVIDERS['grok-chat']! },
  ], PROVIDERS['sub2api-chat']!)
  app.post('/v1/messages', { preHandler: requireApiKey, bodyLimit: multimodalBodyLimit }, messagesHandler)
  app.post('/v1/responses/input_tokens', { preHandler: requireApiKey }, sendResponsesInputTokens)
  app.post('/v1/responses', { preHandler: requireApiKey, bodyLimit: multimodalBodyLimit }, responsesHandler)
  app.post('/v1/chat/completions', { preHandler: requireApiKey, bodyLimit: multimodalBodyLimit }, chatHandler)
  app.post('/v1/images/generations', { preHandler: requireApiKey, bodyLimit: imageBodyLimit }, openaiImagesHandler('generations'))
  app.post('/v1/images/edits', { preHandler: requireApiKey, bodyLimit: imageBodyLimit }, openaiImagesHandler('edits'))
  // Codex appends `/responses` to its base_url; OpenAI-compatible clients hit
  // `/chat/completions`. Register the un-prefixed forms too so the base URL can
  // be the bare domain (no trailing /v1).
  app.post('/responses', { preHandler: requireApiKey, bodyLimit: multimodalBodyLimit }, responsesHandler)
  app.post('/responses/input_tokens', { preHandler: requireApiKey }, sendResponsesInputTokens)
  app.post('/chat/completions', { preHandler: requireApiKey, bodyLimit: multimodalBodyLimit }, chatHandler)
  app.post('/v1beta/models/*', { preHandler: requireApiKey, bodyLimit: multimodalBodyLimit }, (request, reply) =>
    geminiGatewayProvider(request) === 'sub2api' ? sub2apiGeminiHandler(request, reply)
      : geminiGatewayProvider(request) === 'antigravity' ? executeRelay(request, reply, PROVIDERS['antigravity-gemini']!)
      : geminiHandler(request, reply))
  app.post('/v1beta/interactions', { preHandler: requireApiKey, bodyLimit: multimodalBodyLimit }, (request, reply) => {
    if (geminiGatewayProvider(request) === 'sub2api') return sub2apiInteractionsHandler(request, reply)
    return reply.code(400).send({
      error: {
        code: 400,
        status: 'INVALID_ARGUMENT',
        message: 'Gemini Interactions API (/v1beta/interactions) is not supported by Code Assist OAuth accounts; route via a Sub2API upstream account.',
      },
    })
  })
}

/**
 * Clean-endpoint dispatch: route by the (mapping-applied) model name so a
 * single bare base URL serves every provider. Model-routed backends are tried
 * in order (e.g. `deepseek-*` → DeepSeek, `mimo-*` → Xiaomi); anything that
 * matches none uses the path's default provider. This is a cheap in-memory
 * check (no extra upstream round-trip), so it adds no latency.
 */
function dispatchByModel(
  defaultHandler: ProviderHandler,
  routed: Array<{ test: RegExp; handler: ProviderHandler }>,
  sub2apiHandler?: ProviderHandler,
  antigravityHandler?: ProviderHandler,
) {
  return (request: FastifyRequest, reply: FastifyReply) => {
    const apiKey = request.apiKey!
    if (antigravityHandler && apiKey.allowedProviders?.length === 1 && apiKey.allowedProviders[0] === 'antigravity') {
      return executeRelay(request, reply, antigravityHandler)
    }
    // A key scoped exclusively to sub2api routes every bare-domain request to
    // its sub2api upstream. Sub2API forwards model names verbatim and they
    // overlap with the native providers, so there is no way to tell them apart
    // by model name — the key's allow-list is the only unambiguous signal.
    if (
      sub2apiHandler &&
      apiKey.allowedProviders?.length === 1 &&
      apiKey.allowedProviders[0] === 'sub2api'
    ) {
      return executeRelay(request, reply, sub2apiHandler)
    }
    const body = (request.body ?? {}) as Record<string, unknown>
    const raw = typeof body.model === 'string' ? body.model : ''
    const mapped = mapRequestedModel(raw, apiKey.modelMappings)
    const match = routed.find((r) => r.test.test(mapped))
    return executeRelay(request, reply, match ? match.handler : defaultHandler)
  }
}

async function sendOpenAIStyleModelList(
  request: FastifyRequest,
  reply: FastifyReply,
  provider?: ProviderId,
): Promise<void> {
  const apiKey = request.apiKey!
  if (provider && !isProviderAllowed(provider, apiKey)) {
    void reply.code(403).send({ error: `this API key may not use ${publicModelProvider(provider)}` })
    return
  }
  // Codex's model_catalog_url asks for its own manifest format.
  const query = request.query as Record<string, unknown> | undefined
  const clientVersion = codexClientVersion(query?.client_version) ?? (query?.format === 'codex' ? CODEX_CLIENT_VERSION : null)
  const modelId = (request.params as { model?: string })?.model
  if (clientVersion && !modelId && (provider === 'minimax' ||
      (!provider && apiKey.allowedProviders?.length === 1 && apiKey.allowedProviders[0] === 'minimax'))) {
    const models = listOpenAIStyleModels(await modelDiscoveryKey(request, 'minimax'), 'minimax')
      .filter(model => !isMiniMaxImageModel(mapRequestedModel(model.id, apiKey.modelMappings)))
    void reply.header('cache-control', 'no-store').send(buildLocalCodexManifest(models, apiKey.modelMappings))
    return
  }
  if (clientVersion && !modelId && (!provider || provider === 'openai')) {
    await sendCodexModelsManifest(request, reply, clientVersion)
    return
  }
  const models = listOpenAIStyleModels(await modelDiscoveryKey(request, provider), provider)
  if (modelId) {
    const model = models.find(item => item.id === modelId)
    void (model ? reply.send(model) : reply.code(404).send({ error: { code: 'model_not_found', message: 'Model not found.' } }))
    return
  }
  void reply.send({
    object: 'list',
    data: models,
  })
}

/** Serves upstream capabilities where possible and falls back to scoped model discovery. */
async function sendCodexModelsManifest(request: FastifyRequest, reply: FastifyReply, clientVersion: string): Promise<void> {
  const apiKey = request.apiKey!
  if (!isProviderAllowed('openai', apiKey)) {
    void reply.code(403).send({ error: 'this API key may not use openai' })
    return
  }
  const allowed = (model: string, target: string) => isAnyAllowedModel([model, target], apiKey.allowedModels)
    && isGroupModelAllowed(model, apiKey.groupAllowedModels) && !isRetiredOpenAISubscriptionModel(target)
  const account = await pickAccount('openai', [], null, apiKey.accountGroupId ?? null, null)
  let upstream: Awaited<ReturnType<typeof fetchCodexManifest>> | undefined
  if (account) {
    try {
      const token = await ensureFreshToken(account)
      upstream = await fetchCodexManifest({
        accountId: account.id, token, clientVersion,
        chatgptAccountId: openAIAccountIdFromMetadata(account.metadata),
      })
    } catch (err) {
      request.log.warn(`codex model catalog failed via ${account.id}: ${err instanceof Error ? err.message : String(err)}`)
      upstream = lastGoodCodexManifest(account.id, clientVersion)
    }
  }
  if (upstream && account) {
    const { catalogModels } = await cachedAccountCatalogs(apiKey.accountGroupId, ['openai'],
      { accountId: account.id, manifest: upstream })
    void reply.header('cache-control', 'no-store').send(projectCodexManifest(upstream, apiKey.modelMappings, allowed, catalogModels.openai))
    return
  }
  const discovery = await modelDiscoveryKey(request, 'openai')
  // An empty upstream snapshot cannot supply the degraded catalog either.
  const providerModels = discovery.providerModels.openai?.length ? discovery.providerModels : {}
  const local = listOpenAIStyleModels({ ...discovery, providerModels }, 'openai').flatMap(model => {
    const target = mapRequestedModel(model.id, apiKey.modelMappings)
    if (!allowed(model.id, target) || /^(?:gpt-image-|dall-e-)/i.test(target)) return []
    return [target === model.id ? model : { ...model, display_name: model.id }]
  })
  void reply.header('cache-control', 'no-store').send(buildLocalCodexManifest(local, apiKey.modelMappings))
}

async function sendGeminiModelList(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const apiKey = request.apiKey!
  const provider = geminiGatewayProvider(request)
  if (!isProviderAllowed(provider, apiKey)) {
    void reply.code(403).send({ error: `this API key may not use ${publicModelProvider(provider)}` })
    return
  }
  const models = listGeminiModels(await modelDiscoveryKey(request, provider), provider)
  const page = paginateGeminiModels(models, request.query as Record<string, unknown>)
  if (page.error) {
    void reply.code(400).send({ error: { code: 400, status: 'INVALID_ARGUMENT', message: page.error } })
    return
  }
  void reply.send(page)
}

async function sendGeminiModel(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const apiKey = request.apiKey!
  const provider = geminiGatewayProvider(request)
  if (!isProviderAllowed(provider, apiKey)) {
    void reply.code(403).send({ error: `this API key may not use ${publicModelProvider(provider)}` })
    return
  }
  const modelName = (request.params as { '*'?: string } | undefined)?.['*'] ?? ''
  const normalized = modelName.startsWith('models/') ? modelName : `models/${modelName}`
  const model = listGeminiModels(await modelDiscoveryKey(request, provider), provider).find((item) => item.name === normalized)
  if (!model) {
    void reply.code(404).send({ error: `model ${modelName || '(missing)'} not found` })
    return
  }
  void reply.send(model)
}

function sendResponsesInputTokens(request: FastifyRequest, reply: FastifyReply): void {
  const apiKey = request.apiKey!
  const body = (request.body ?? {}) as Record<string, unknown>
  const requestedModel = typeof body.model === 'string' ? body.model.trim() : ''
  if (!requestedModel) {
    void reply.code(400).send({
      error: {
        type: 'invalid_request_error',
        code: 'model_required',
        message: 'model is required',
      },
    })
    return
  }

  if (!enforceGroupModel(requestedModel, request, reply)) return
  const mappedModel = mapRequestedModel(requestedModel, apiKey.modelMappings)
  if (!isAnyAllowedModel([requestedModel, mappedModel], apiKey.allowedModels)) {
    void reply.code(403).send({ error: `this API key may not use model ${mappedModel}` })
    return
  }

  // The clean Responses endpoint defaults unknown model names to OpenAI, so
  // the preflight route must enforce the same provider restriction.
  const inferredProvider = inferProviderForModel(mappedModel) ?? 'openai'
  const sub2apiOnly = apiKey.allowedProviders?.length === 1 && apiKey.allowedProviders[0] === 'sub2api'
  if (inferredProvider && !sub2apiOnly && !isProviderAllowed(inferredProvider, apiKey)) {
    void reply.code(403).send({ error: `this API key may not use ${inferredProvider}` })
    return
  }
  if (inferredProvider === 'openai' && !sub2apiOnly) {
    try {
      validateOpenAISubscriptionModel(mappedModel)
    } catch (err) {
      if (isClientModelError(err)) {
        void reply.code(err.statusCode).send({ error: { type: 'invalid_request_error', code: err.code, message: err.message } })
        return
      }
      throw err
    }
  }

  void reply.send({
    object: 'response.input_tokens',
    input_tokens: estimateResponsesInputTokens(body),
  })
}

/**
 * Providers signal a bad client-supplied model by throwing an error carrying an
 * HTTP status and a machine-readable code (DeepseekRequestError,
 * AntigravityRequestError, ...). Matched structurally so a provider that adds
 * its own error class is handled without another `instanceof` here — the bug
 * this guards against is exactly one of these escaping unhandled.
 */
function isClientModelError(err: unknown): err is Error & { statusCode: number; code: string } {
  if (!(err instanceof Error)) return false
  const candidate = err as { statusCode?: unknown; code?: unknown }
  return typeof candidate.statusCode === 'number' && typeof candidate.code === 'string'
}

/**
 * Entry point: enforces per-key provider allow-list, rate limit and
 * concurrency gate, then runs the relay loop while holding a concurrency slot.
 */
async function executeRelay(
  request: FastifyRequest,
  reply: FastifyReply,
  provider: ProviderHandler,
  bodyOverride?: Record<string, unknown>,
  initialAccount?: RelayAccount,
): Promise<void> {
  const apiKey = request.apiKey!
  if (
    !bodyOverride &&
    (Buffer.isBuffer(request.body) || (request.body != null && (typeof request.body !== 'object' || Array.isArray(request.body))))
  ) {
    await reply.code(400).send({
      error: {
        type: 'invalid_request_error',
        message: 'Request body must be a JSON object.',
      },
    })
    return
  }
  const originalBody = bodyOverride ?? (request.body ?? {}) as Record<string, unknown>
  const route = provider.parseRoute(request, originalBody)
  let body = route.action === 'responses' ? normalizeCodexPageContext(originalBody) : originalBody
  if (!enforceGroupModel(route.model, request, reply)) return
  const mappedModel = mapRequestedModel(route.model, apiKey.modelMappings)
  // normalizeModel can reject a model outright (a provider whitelist, an
  // explicit-name requirement). Catch it here: thrown from inside the object
  // literal below it would escape this function entirely — past the
  // concurrency gate and the try block — and reach Fastify's default error
  // handler, which neither shapes the body like the other relay errors nor
  // records which model was refused.
  let normalizedModel: string
  let thinking: ReturnType<typeof antigravityThinking> | undefined
  try {
    normalizedModel = provider.normalizeModel ? provider.normalizeModel(mappedModel) : mappedModel
    if (provider.id === 'antigravity') thinking = antigravityThinking(body, normalizedModel)
  } catch (err) {
    if (isClientModelError(err)) {
      request.log.warn(`rejected model ${mappedModel} for provider ${provider.id}: ${err.message}`)
      void reply.code(err.statusCode).send({
        error: { type: 'invalid_request_error', code: err.code, message: err.message },
      })
      return
    }
    throw err
  }
  const parsed: ParsedRoute = { ...route, model: normalizedModel,
    ...(provider.id === 'antigravity' ? {
      thinkingLevel: thinking!.level,
      thinkingExplicit: thinking!.explicit,
      preserveModel: findModelMapping(route.model, apiKey.modelMappings) !== undefined,
    } : {}),
  }
  if (provider === PROVIDERS['kimi-responses'] && supportsNativeKimiResponses(parsed.model)) {
    provider = {
      ...provider,
      forceStream: false,
      callUpstream: (token, input) => relayNativeKimiResponses(token, input),
      createStreamTransform: undefined,
      createStreamParser: kimiResponsesUsage.createStreamParser,
    }
  }

  if (apiKey.allowedProviders && !apiKey.allowedProviders.includes(provider.id)) {
    await reply.code(403).send({ error: `this API key may not use ${publicModelProvider(provider.id)}` })
    return
  }
  if (!isAnyAllowedModel([route.model, mappedModel, parsed.model], apiKey.allowedModels)) {
    await reply.code(403).send({ error: `this API key may not use model ${parsed.model || '(missing)'}` })
    return
  }

  // Check access on the requested/mapped IDs first. Scheduling, admission
  // and usage must then agree on the same upstream snapshot and effort.
  if ((provider.id === 'openai' || provider.id === 'sub2api') &&
      (route.action === 'responses' || route.action === 'chat.completions')) {
    try {
      body = normalizeOpenAITextRequest(bodyWithMappedModel(body, parsed.model), provider.id, route.action)
      if (typeof body.model === 'string') parsed.model = body.model
    } catch (err) {
      if (!(err instanceof ProviderRequestError)) throw err
      await reply.code(err.statusCode).send({ error: { type: 'invalid_request_error', code: err.code, message: err.message } })
      return
    }
  }

  // Per-key request-rate limit (requests / minute).
  if (apiKey.rateLimit != null && !(await checkRateLimit(apiKey.id, apiKey.rateLimit))) {
    await reply.code(429).send({ error: 'rate limit exceeded for this API key' })
    return
  }

  // Concurrency gates. Hold a slot for the whole request (including the streamed
  // body) and release it once the response is fully sent. Streaming hijacks the
  // reply, so onResponse hooks can't be relied on — release here.
  //
  // Two independent gates apply, outermost first:
  //   - per-user: caps in-flight requests across ALL of the user's keys, so one
  //     tenant can't starve the shared account pool.
  //   - per-key: caps a single key.
  // Acquire user → key; release key → user (reverse order) so a failed inner
  // acquire never leaks the outer slot.
  const userLimit = apiKey.userConcurrencyLimit
  const userSlotKey = apiKey.userId ? userConcurrencyKey(apiKey.userId) : null
  if (userSlotKey && userLimit != null && !(await acquireSlot(userSlotKey, userLimit))) {
    await reply.code(429).send({ error: 'too many concurrent requests for this user' })
    return
  }
  const concurrencyLimit = apiKey.concurrencyLimit
  if (concurrencyLimit != null && !(await acquireSlot(apiKey.id, concurrencyLimit))) {
    if (userSlotKey && userLimit != null) await releaseSlot(userSlotKey)
    await reply.code(429).send({ error: 'too many concurrent requests for this API key' })
    return
  }
  try {
    let admission: RelayAdmission
    retainIngressUntilSettled(request)
    try {
      admission = await reserveRequestAdmission(apiKey, provider.id, parsed.model, body, request.headers['content-length'])
    } catch (error) {
      if (error instanceof RequestAdmissionError) {
        await reply.code(error.statusCode).send({ error: error.message })
      } else {
        request.log.error('request admission storage unavailable')
        await reply.code(503).send({ error: 'request admission temporarily unavailable' })
      }
      return
    }
    try {
      const mapped = bodyWithMappedModel(body, parsed.model)
      const mappedBody = provider.relayToRelay ? mapped : sanitizeToolSchemas(mapped)
      const preparedBody = provider.prepareBody
        ? provider.prepareBody(mappedBody, {
            apiKeyId: apiKey.id,
            userId: apiKey.userId,
            action: parsed.action,
            model: parsed.model,
          })
        : mappedBody
      const controller = new AbortController()
      let drainTimer: ReturnType<typeof setTimeout> | undefined
      const onClose = () => {
        if (reply.raw.writableEnded) return
        if (reply.raw.headersSent && config.STREAM_DRAIN_TIMEOUT_MS > 0) {
          drainTimer ??= setTimeout(() => controller.abort(new Error('client_disconnected')), config.STREAM_DRAIN_TIMEOUT_MS)
          drainTimer.unref()
        } else controller.abort(new Error('client_disconnected'))
      }
      reply.raw.once('close', onClose)
      if (reply.raw.destroyed) onClose()
      try {
        await withUpstreamMemory(() => withRequestAdmission(admission.id, () => withUpstreamSignal(AbortSignal.any([controller.signal, admission.signal]),
          () => runRelayLoop(request, reply, provider, preparedBody, parsed, initialAccount))))
      } finally {
        clearTimeout(drainTimer)
        reply.raw.off('close', onClose)
        controller.abort()
      }
    } finally {
      // Usage has been settled by now, so the wallet already reflects the charge.
      await admission.release()
    }
  } finally {
    try {
      if (concurrencyLimit != null) await releaseSlot(apiKey.id)
      if (userSlotKey && userLimit != null) await releaseSlot(userSlotKey)
    } finally { releaseIngressMemory(request) }
  }
}

/**
 * Persist relay capacity and cost estimates in the same admission pool as media.
 * The optional balance setting retains its policy for relay-only traffic.
 */
async function reserveRequestAdmission(
  apiKey: AuthedApiKey,
  provider: string,
  model: string,
  body: Record<string, unknown>,
  contentLength: string | undefined,
): Promise<RelayAdmission> {
  if (!apiKey.userId) throw new RequestAdmissionError(401, 'API key owner is unavailable')
  const declaredBytes = Number(contentLength)
  const estimate = estimateReservationMicros({
    provider,
    model,
    body,
    bodyBytes: Number.isFinite(declaredBytes) && declaredBytes > 0 ? declaredBytes : JSON.stringify(body).length,
    multiplier: apiKey.groupMultiplier ?? 1,
    defaultOutputTokens: config.BALANCE_INFLIGHT_DEFAULT_OUTPUT_TOKENS,
  })
  return admitRelayRequest({ apiKeyId: apiKey.id, userId: apiKey.userId,
    keyLimit: apiKey.concurrencyLimit, userLimit: apiKey.userConcurrencyLimit,
    estimateMicros: estimate ?? 0, billTo: apiKey.billTo,
    enforceBalance: config.BALANCE_INFLIGHT_RESERVATION_ENABLED })
}

/** Concurrency-gate key for a user's aggregate in-flight requests. */
const userConcurrencyKey = (userId: string): string => `user:${userId}`

function isAnyAllowedModel(models: string[], allowedModels: string[] | null | undefined): boolean {
  if (!allowedModels || allowedModels.length === 0) return true
  return [...new Set(models.map((model) => model.trim()).filter(Boolean))]
    .some((model) => isAllowedModel(model, allowedModels))
}

function bodyWithMappedModel(body: Record<string, unknown>, model: string): Record<string, unknown> {
  if (!model || typeof body.model !== 'string' || body.model === model) return body
  return { ...body, model }
}

async function acquireSlotWithStickyWait(
  acquire: () => Promise<boolean>,
  waitMs: number,
): Promise<boolean> {
  if (await acquire()) return true
  if (waitMs <= 0) return false

  const deadline = Date.now() + waitMs
  while (Date.now() < deadline) {
    if (upstreamSignal()?.aborted) return false
    try { await sleep(Math.min(STICKY_SLOT_POLL_MS, Math.max(1, deadline - Date.now())), undefined, { signal: upstreamSignal() }) }
    catch { return false }
    if (upstreamSignal()?.aborted) return false
    if (await acquire()) return true
  }
  return false
}

/** Provider-generic relay loop: pick → call upstream → retry → stream/buffer. */
async function runRelayLoop(
  request: FastifyRequest,
  reply: FastifyReply,
  provider: ProviderHandler,
  body: Record<string, unknown>,
  parsed: ParsedRoute,
  initialAccount?: RelayAccount,
): Promise<void> {
  const apiKey = request.apiKey!
  if (provider.id === 'gemini' && apiKey.accountGroupId && (apiKey.geminiSearchPricePer1k ?? 0) > 0 &&
      ['generateContent', 'streamGenerateContent'].includes(parsed.action)) {
    const search = { model: parsed.model, pricePer1k: apiKey.geminiSearchPricePer1k! }
    provider = { ...provider, createStreamParser: () => geminiUsage.createStreamParser(search),
      parseJsonUsage: body => geminiUsage.parseJsonUsage(body, search) }
  }
  if (parsed.action.startsWith('images.') && provider.id === 'openai') {
    const original = provider
    const decorate = (usage: UsageData): UsageData => ({ ...usage, imageBillingMode: apiKey.imageBillingMode ?? 'both' })
    const wrap = (convert: NonNullable<ProviderHandler['bufferSseResponse']>) => (text: string, meta: RelayMeta) => { const result = convert(text, meta); return { ...result, usage: decorate(result.usage) } }
    provider = { ...original, createStreamParser: () => { const parser = original.createStreamParser(); return { ...parser, result: () => decorate(parser.result()) } }, parseJsonUsage: body => decorate(original.parseJsonUsage(body)),
      bufferSseResponse: original.bufferSseResponse && wrap(original.bufferSseResponse), bufferJsonResponse: original.bufferJsonResponse && wrap(original.bufferJsonResponse) }
  }
  const grokCompact = provider.id === 'grok' && parsed.action === 'responses' &&
    (request.routeOptions.url?.endsWith('/responses/compact') || hasCompactionTrigger(body.input))
  if (grokCompact) {
    provider = { ...provider, forceStream: false, streamStartVerdict: undefined,
      callUpstream: (token, value) => relayGrokResponses(token, value, true) }
  }
  const wantStream =
    provider.forceStream || body.stream === true || parsed.action === 'streamGenerateContent'
  const session = computeSessionInfo(provider.id, apiKey.id, request.headers, body)
  const sessionKey = session?.key ?? null
  const tried: string[] = []
  let terminalFailureRecorded = false
  let lastRoutingFailure: { response: Response; meta: RelayMeta } | null = null
  // When a sticky account is temporarily full, a one-request spillover may be
  // selected. Keep the durable session binding on the original account so a
  // short capacity burst does not migrate the whole conversation to a
  // cache-cold account.
  let stickyCapacitySpillover = false
  let unsupportedStickyId: string | null = null
  // sub2api & friends: a transient upstream error means "retry the same account"
  // (the gateway rotates its own backends), not "blackball this credential".
  const relayToRelay = provider.relayToRelay === true

  let attempts = 0
  let retryDelayMs = 0
  const maxAttempts = provider.id === 'gemini' ? MAX_ATTEMPTS + config.GEMINI_SAME_ACCOUNT_RETRIES : MAX_ATTEMPTS
  const imageTier = requestedImageTier(body, parsed.action.startsWith('images.')) ?? ((parsed.action.startsWith('images.') || (Array.isArray(body.tools) && body.tools.some(tool => tool?.type === 'image_generation'))) ? 'auto' : undefined)
  const boundCache = provider.id === 'gemini' && !!(body.cachedContent || body.cached_content)
  let boundCacheAccount: string | undefined
  const sameAccountRetries = new Map<string, number>()
  // Antigravity bare 429s can be caused by a single request rather than the account;
  // allow this request to cool at most one account so failover cannot drain the pool.
  let bare429CooledAccountId: string | null = null
  const scopeFailureForRequest = (f: UpstreamFailure, accountId: string): UpstreamFailure => {
    if (!f.bare429 || !f.penalty) return f
    if (bare429CooledAccountId === null || bare429CooledAccountId === accountId) {
      bare429CooledAccountId = accountId
      return f
    }
    request.log.info(`antigravity bare_429_cooldown_skipped account=${accountId} (request already cooled ${bare429CooledAccountId})`)
    return { ...f, penalty: null }
  }
  // OpenAI pre-output idle timeout failover is bounded to one account switch so
  // one stalled request cannot propagate penalties across the pool.
  let openAiPreOutputIdleSwitches = 0
  const canReplayOpenAi = provider.id === 'openai' && ['responses', 'chat.completions'].includes(parsed.action) &&
    !(Array.isArray(body.tools) && body.tools.some(tool => tool?.type === 'image_generation'))
  const streamStartVerdict = canReplayOpenAi ? openAIResponsesStreamStartVerdict : provider.streamStartVerdict
  const acceptsResponsesJson = provider.responsesProtocol === true || provider.bufferedResponsesProtocol === true
  let connectionResetRetried = false
  let compatibilityRetried = false
  const upstreamAttemptCount = () => Math.max(1, attempts + Number(connectionResetRetried) + Number(compatibilityRetried))
  const poolAvailability = () => accountAvailability(provider.id, tried, parsed.model, apiKey.accountGroupId ?? null, Date.now(), imageTier)
  while (attempts < maxAttempts) {
    // The previous attempt's finally has already released its account slots.
    // A disconnected client cancels the wait without starting another request.
    if (retryDelayMs > 0) {
      try { await sleep(retryDelayMs, undefined, { signal: upstreamSignal() }) }
      catch (error) { if (!upstreamSignal()?.aborted) throw error }
      retryDelayMs = 0
    }
    if (upstreamSignal()?.aborted) {
      request.log.info(`client disconnected; skipping further ${provider.id} attempts`)
      return
    }
    const account = initialAccount ?? await pickAccount(
      provider.id,
      tried,
      sessionKey,
      apiKey.accountGroupId ?? null,
      parsed.model,
      imageTier,
    )
    initialAccount = undefined
    if (account && boundCacheAccount && account.id !== boundCacheAccount) {
      await reply.code(503).send({ error: 'Explicit cache owner is temporarily unavailable; retry on the original account.' })
      return
    }
    if (boundCache && account) boundCacheAccount ??= account.id
    if (!account) {
      if (lastRoutingFailure) {
        const { response, meta } = lastRoutingFailure
        if (relayToRelay && !provider.responsesProtocol) await sendSanitizedRelayError(request, reply, response, meta)
        else if (wantStream) await sendStreaming(reply, response, meta, provider)
        else await sendBuffered(reply, response, meta, provider)
        return
      }
      // An empty pool and a cooling-down pool are different operational
      // problems: saying "no account configured" while the account exists and
      // is merely in cooldown sends operators to check settings that are fine.
      const available = await poolAvailability()
      const unavailableMessage = unavailableAccountMessage(publicProviderLabel(provider.id), available, tried.length)
      setRetryAfterUntil(reply.raw, poolCooldownUntil(available))
      await recordUsage({
        apiKeyId: apiKey.id,
        userId: apiKey.userId,
        accountId: null,
        provider: provider.id,
        model: parsed.model,
        multiplier: apiKey.groupMultiplier ?? 1,
        billTo: apiKey.billTo,
        subscriptionId: apiKey.subscriptionId, subscriptionQuotaMode: apiKey.subscriptionQuotaMode,
        usage: { ...emptyUsage(), usageSource: 'missing' },
        status: 'error',
        errorCode: 'no_available_account',
        errorMessage: unavailableMessage,
        upstreamStatus: 503,
        attemptCount: upstreamAttemptCount(),
        latencyMs: 0,
        requestInput: provider.summarizeRequestInput
          ? provider.summarizeRequestInput(body)
          : summarizeRequestInput(body),
        sessionKeyHash: session?.hash ?? null,
        sessionSource: session?.source ?? null,
      })
      // Preserve the underlying 503 and reason in usage logs. Only a grouped
      // request with no selected account can have its public response customized.
      const rule = apiKey.accountGroupId ? (await getGroupUnavailableResponses())[provider.id] : undefined
      await reply.code(rule?.status ?? 503).send({
        error: publicMediaError(rule?.message ?? unavailableMessage),
      })
      return
    }

    const accountLimit = account.concurrencyLimit
    const accountSlotKey = accountConcurrencyKey(account.id)
    const isStickySelection = account.stickyAccountId === account.id
    const acquireAccountSlot = async (): Promise<boolean> => {
      if (accountLimit != null && !await acquireSlot(accountSlotKey, accountLimit)) return false
      try {
        if (await acquireAdmittedAccount(account.id, accountLimit)) return true
      } catch (error) {
        if (accountLimit != null) await releaseSlot(accountSlotKey)
        throw error
      }
      if (accountLimit != null) await releaseSlot(accountSlotKey)
      return false
    }
    const acquired = isStickySelection
      ? await acquireSlotWithStickyWait(acquireAccountSlot, config.STICKY_SESSION_WAIT_MS)
      : await acquireAccountSlot()
    if (!acquired) {
      if (isStickySelection) stickyCapacitySpillover = true
      tried.push(account.id)
      continue
    }
    // Capacity checks do not contact the upstream. Search past full accounts
    // without spending the retry budget reserved for actual account attempts.
    const attempt = attempts++
    tried.push(account.id)

    // Bookkeeping writes that only steer FUTURE routing (quota snapshot, LRU
    // timestamp, sticky-session binding). None of them affect this response,
    // but awaiting them in-line puts a Postgres/Redis round trip between
    // "upstream's first SSE frame is readable" and "the gateway writes its
    // first byte downstream". Claude Code resets its tokens/s counter only
    // when `message_start` arrives, so every millisecond spent here is a
    // millisecond the previous turn's rate stays frozen on screen. Issue them
    // concurrently instead and reap them in this attempt's finally, which
    // runs after the stream is done (success) or right away (retry).
    const deferredBookkeeping: Promise<unknown>[] = []
    const defer = (task: Promise<unknown>): void => {
      deferredBookkeeping.push(
        task.catch((err: unknown) => {
          request.log.warn(
            `bookkeeping write failed for ${account.id}: ${err instanceof Error ? err.message : String(err)}`,
          )
        }),
      )
    }

    try {
      let token: string
      try {
        token = await ensureFreshToken(account)
      } catch (err) {
        if (err instanceof PermanentRefreshError) {
          // Account was already disabled inside refreshAccountToken. Do NOT
          // penalize — that would overwrite `disabled` with `error` + cooldown
          // and revive the dead token into the pool. Just release and move on.
          request.log.warn(`account ${account.id} disabled: refresh token invalid (${err.signal})`)
          if (sessionKey) await clearStickyAccount(sessionKey, account.id)
          continue
        }
        request.log.warn(`token refresh failed for ${account.id}: ${(err as Error).message}`)
        await penalizeAccount(account.id, 'error')
        continue
      }

      const startedAt = Date.now()
      const callUpstream = (accessToken: string, payload = body): Promise<Response> =>
        provider.callUpstream(accessToken, payload, {
          apiKeyId: apiKey.id,
          headers: request.headers,
          sessionKeyHash: session?.hash ?? null,
          model: parsed.model,
          action: parsed.action,
          thinkingLevel: parsed.thinkingLevel,
          thinkingExplicit: parsed.thinkingExplicit,
          preserveModel: parsed.preserveModel,
          account: { id: account.id, metadata: account.metadata, proxyUrl: account.proxyUrl },
        })
      let preflight: PeekResult | undefined
      const invokeUpstream = async (accessToken: string): Promise<Response> => {
        preflight = undefined
        if (!canReplayOpenAi) return callUpstream(accessToken)
        try {
          const response = await callUpstream(accessToken)
          if (!response.ok || !streamStartVerdict) return response
          if (!isNonStreamContentType(response.headers.get('content-type'))) {
            preflight = await peekSseStart(response, streamStartVerdict, STREAM_START_PEEK_MS, acceptsResponsesJson)
            // Inspect a same-account replay too, so a second read failure
            // can still be routed to another account before committing output.
            if (connectionResetRetried || !isUpstreamConnectionReset(preflight.readError)) return preflight.response
            await cancelUpstreamResponse(response)
            await cancelUpstreamResponse(preflight.response)
            throw preflight.readError
          }
          // JSON replies (e.g. compact) are also buffered before anything is written.
          try { await bufferedUpstreamText(response, provider) }
          catch (error) { if (isUpstreamConnectionReset(error)) throw error }
          return response
        } catch (error) {
          if (connectionResetRetried || !isUpstreamConnectionReset(error) || reply.raw.headersSent || upstreamSignal()?.aborted) throw error
          connectionResetRetried = true
          request.log.info(`retrying ${provider.id} account ${account.id} after a pre-output connection reset`)
          return invokeUpstream(accessToken)
        }
      }
      let upstream: Response
      try {
        upstream = await invokeUpstream(token)
        // Limit compatibility replays to one per request, always on the
        // rejecting account and only before any response has been committed.
        if (upstream.status === 400 && !compatibilityRetried && !upstreamSignal()?.aborted &&
            (provider === PROVIDERS['sub2api-responses'] || provider === PROVIDERS['claude-chat'])) {
          const text = await readErrorText(upstream)
          const error = parsedErrorObject(text)
          let retryBody: Record<string, unknown> | undefined
          if (provider.id === 'claude') retryBody = withoutRejectedThinking(body, error)
          else if (Object.hasOwn(body, 'max_tool_calls') && rejectedMaxToolCalls(text)) {
            const { max_tool_calls: _, ...rest } = body
            retryBody = rest
          } else retryBody = selfContainedHistory(body, error)
          if (retryBody && !upstreamSignal()?.aborted) {
            await cancelUpstreamResponse(upstream)
            compatibilityRetried = true
            upstream = await callUpstream(token, retryBody)
          }
        }
        // If a background refresh or another replica rotated this OAuth token
        // while our request was in flight, replay once with the freshly stored
        // token before applying 401 cooldown/disable side effects.
        if (upstream.status === 401 && OAUTH_ROTATION_PROVIDERS.has(provider.id) && !upstreamSignal()?.aborted) {
          const rotatedToken = await reloadRotatedAccessToken(account.id, token).catch(() => null)
          if (rotatedToken) {
            await cancelUpstreamResponse(upstream)
            request.log.info(`retrying ${provider.id} account ${account.id} once with concurrently rotated OAuth token`)
            token = rotatedToken
            upstream = await invokeUpstream(rotatedToken)
          }
        }
      } catch (err) {
        if (err instanceof UpstreamResourceError || err instanceof UpstreamMemoryError) throw err
        if (err instanceof ProviderRequestError) {
          await recordUsage({ apiKeyId: apiKey.id, userId: apiKey.userId, accountId: account.id,
            provider: provider.id, model: parsed.model, usage: { ...emptyUsage(), usageSource: 'missing' }, status: 'error',
            errorCode: err.code, errorMessage: err.message, latencyMs: Date.now() - startedAt })
          await reply.code(400).send({ error: { type: 'invalid_request_error', code: err.code, message: err.message } })
          return
        }
        if (upstreamSignal()?.aborted) {
          await recordUsage({
            apiKeyId: apiKey.id, userId: apiKey.userId, accountId: account.id,
            provider: provider.id, model: parsed.model, multiplier: apiKey.groupMultiplier ?? 1,
            billTo: apiKey.billTo, subscriptionId: apiKey.subscriptionId, subscriptionQuotaMode: apiKey.subscriptionQuotaMode,
            usage: { ...emptyUsage(), usageSource: 'missing' }, status: 'error', errorCode: 'client_disconnected',
            errorMessage: 'Client disconnected before upstream response headers.',
            attemptCount: upstreamAttemptCount(), latencyMs: Date.now() - startedAt,
          })
          return
        }
        const upstreamError = err instanceof Error ? err.message : String(err)
        request.log.warn(`upstream call failed for ${account.id}: ${upstreamError}`)
        if (relayToRelay && attempt < maxAttempts - 1) {
          // Transient network error reaching the sub2api gateway: retry the same
          // account (don't cool it down or exclude it) so the next attempt can
          // land on a healthy backend behind the gateway.
          tried.pop()
          continue
        }
        await penalizeAccount(
          account.id,
          'error',
          relayToRelay ? Date.now() + RELAY_TO_RELAY_COOLDOWN_MS : undefined,
        )
        if (attempt === maxAttempts - 1) {
          await recordUsage({
            apiKeyId: apiKey.id,
            userId: apiKey.userId,
            accountId: account.id,
            provider: provider.id,
            model: parsed.model,
            multiplier: apiKey.groupMultiplier ?? 1,
            billTo: apiKey.billTo,
            subscriptionId: apiKey.subscriptionId, subscriptionQuotaMode: apiKey.subscriptionQuotaMode,
            usage: { ...emptyUsage(), usageSource: 'missing' },
            status: 'error',
            errorCode: 'upstream_network_error',
            errorMessage: redactUrls(upstreamError),
            attemptCount: upstreamAttemptCount(),
            latencyMs: Date.now() - startedAt,
            requestInput: provider.summarizeRequestInput
              ? provider.summarizeRequestInput(body)
              : summarizeRequestInput(body),
            sessionKeyHash: session?.hash ?? null,
            sessionSource: session?.source ?? null,
          })
          terminalFailureRecorded = true
        }
        continue
      }
      const forwardedModel = provider.id === 'antigravity'
        ? resolveAntigravityModel(parsed.model, (account.metadata as { antigravityModels?: unknown } | null)?.antigravityModels,
            parsed.thinkingLevel, parsed.preserveModel, parsed.thinkingExplicit)
        : parsed.model
      const meta: RelayMeta = {
        imageToolMode: (provider.id === 'openai' || provider.id === 'sub2api') &&
          (parsed.action === 'responses' || parsed.action === 'chat.completions') ? apiKey.imageBillingMode ?? 'both' : undefined,
        restoreInstructions: provider.id === 'openai' && provider.responsesProtocol === true,
        clientInstructions: (request.body as Record<string, unknown>)?.instructions ?? null,
        apiKeyId: apiKey.id,
        userId: apiKey.userId,
        accountId: account.id,
        provider: provider.id,
        model: parsed.model,
        requestInput: provider.summarizeRequestInput
          ? provider.summarizeRequestInput(body)
          : summarizeRequestInput(body),
        sessionKeyHash: session?.hash ?? null,
        sessionSource: session?.source ?? null,
        startedAt,
        multiplier: apiKey.groupMultiplier ?? 1,
        billTo: apiKey.billTo,
        subscriptionId: apiKey.subscriptionId, subscriptionQuotaMode: apiKey.subscriptionQuotaMode,
        attemptCount: upstreamAttemptCount(),
        upstreamRequestId: upstreamRequestId(upstream.headers, (account.metadata as Record<string, unknown> | null)?.upstreamRequestIdHeader),
        reasoningEffort: provider.id === 'antigravity' ? antigravityThinkingLevel(body, forwardedModel)
          : provider === PROVIDERS['zhipu-responses'] ? zhipuResponsesEffort(body, parsed.model) ?? null
          : extractRequestedReasoningEffort(body, forwardedModel),
        legacyFunctionCall: usesLegacyFunctions(body),
      }

      if (parsed.model.toLowerCase().startsWith('gemini-') && ['gemini', 'antigravity', 'sub2api'].includes(provider.id)) {
        meta.geminiServiceTier = geminiUsage.geminiServiceTier(upstream.headers.get('x-gemini-service-tier'))
      }
      const quota = extractAccountQuota(provider.id, upstream.headers)
      if (quota) defer(updateAccountQuota(account.id, quota))

      if (provider.id === 'grok' && upstream.status === 400) {
        const contextError = grokContextLengthError(await readErrorText(upstream), upstream.headers)
        if (contextError) {
          // Grok clients use this HTTP error to compact and resend the prompt before streaming starts.
          await cancelUpstreamResponse(upstream)
          if (contextError.window != null) reply.header(GROK_CONTEXT_WINDOW_HEADER, String(contextError.window))
          await sendBuffered(reply, Response.json({ error: contextError.error }, { status: 400 }), meta, provider)
          return
        }
      }

      // Only the pre-reader sees errors here. Once content passes its
      // verdict, the streaming writer owns the response and cannot replay it.
      const anthropicStream = streamStartVerdict === anthropicStreamStartVerdict && wantStream &&
        upstream.ok && !isNonStreamContentType(upstream.headers.get('content-type'))
      if (anthropicStream) {
        preflight = await peekSseStart(upstream, anthropicStreamStartVerdict, STREAM_START_PEEK_MS)
        upstream = preflight.response
      }
      const readError = preflight?.readError
      if (readError instanceof UpstreamResourceError || readError instanceof UpstreamMemoryError) throw readError
      const noMessage = anthropicStream && (!upstream.body || preflight?.retryReason === 'empty_stream')
      if ((noMessage || (readError && (canReplayOpenAi || anthropicStream))) &&
          !reply.raw.headersSent && !upstreamSignal()?.aborted &&
          !(readError instanceof Error && ['AbortError', 'TimeoutError'].includes(readError.name))) {
        await cancelUpstreamResponse(upstream)
        const response = Response.json({
          ...(anthropicStream && parsed.action === 'messages' ? { type: 'error' } : {}),
          error: { type: anthropicStream ? 'api_error' : 'upstream_error', code: 'upstream_stream_read_error',
            message: 'Upstream stream was interrupted before output.' },
        }, { status: 502 })
        if (attempt < maxAttempts - 1) {
          lastRoutingFailure = { response, meta }
          continue
        }
        if (wantStream) await sendStreaming(reply, response, meta, provider)
        else await sendBuffered(reply, response, meta, provider)
        return
      }

      const failure = provider.classifyUpstreamFailure
        ? await provider.classifyUpstreamFailure(upstream, parsed.model)
        : await classifyUpstreamFailure(provider.id, upstream, parsed.model)
      const lastAttempt = attempt === MAX_ATTEMPTS - 1
      lastRoutingFailure = failure.modelUnavailable || failure.locationUnsupported
        ? { response: new Response(await readErrorText(upstream), { status: upstream.status, headers: upstream.headers }), meta }
        : null

      if (provider.id === 'openai' && isStickySelection && failure.modelUnavailable) unsupportedStickyId = account.id
      if (failure.retryable && !lastAttempt) {
        const scoped = scopeFailureForRequest(failure, account.id)
        const retryMode = await applyFailureSideEffects(
          scoped,
          account.id,
          parsed.model,
          sessionKey,
          relayToRelay,
          true,
        )
        if (retryMode === 'same-account') {
          const count = sameAccountRetries.get(account.id) ?? 0
          if (provider.id !== 'gemini' || count < config.GEMINI_SAME_ACCOUNT_RETRIES) { tried.pop(); sameAccountRetries.set(account.id, count + 1) }
        }
        await cancelUpstreamResponse(upstream)
        retryDelayMs = scoped.retryDelayMs ?? 0
        continue
      }

      if (grokCompact && upstream.ok) {
        const requested = jsonRecord(request.body)?.model
        try {
          const compact = await grokCompactResponse(upstream, typeof requested === 'string' ? requested : parsed.model, wantStream)
          meta.compactUpstreamModel = compact.upstreamModel
          upstream = compact.response
        } catch (error) {
          if (error instanceof UpstreamResourceError || error instanceof UpstreamMemoryError || upstreamSignal()?.aborted) throw error
          // The upstream may already have generated and billed a summary.
          // Never replay a broken conversion on a second account.
          upstream = Response.json({ error: { type: 'upstream_error', code: 'upstream_stream_read_error',
            message: 'Grok compaction response ended unexpectedly.' } }, { status: 502 })
        }
      }

      // Some upstreams reply 200 with an empty stream (Antigravity's
      // MALFORMED_FUNCTION_CALL, an OpenAI/Grok response.completed with no
      // output). Read up to the first content before any byte is sent so the
      // attempt can be retried. It is a model flake rather than an account
      // fault, so the same account stays eligible. A JSON body (e.g. Codex
      // remote-compact) has no SSE events to judge and is never retried here.
      let streamFailure: UpstreamFailure | null = null
      if (wantStream && upstream.ok && streamStartVerdict &&
        !isNonStreamContentType(upstream.headers.get('content-type'))) {
        const peeked = preflight ?? await peekSseStart(upstream, streamStartVerdict, STREAM_START_PEEK_MS, acceptsResponsesJson)
        upstream = peeked.response
        if (peeked.failureEvent !== undefined) {
          streamFailure = await classifyBufferedResponsesFailure(provider.id,
            `data: ${JSON.stringify(peeked.failureEvent)}\n\n`, parsed.model, upstream.headers)
        } else if (peeked.retryReason) {
          streamFailure = { penalty: null, retryable: true, transientResponse: true, reasoningOnly: peeked.retryReason === 'reasoning_only' }
        } else if (
          provider.id === 'openai' &&
          peeked.timedOutWithoutBytes &&
          openAiPreOutputIdleSwitches < 1 &&
          !lastAttempt &&
          !upstreamSignal()?.aborted
        ) {
          openAiPreOutputIdleSwitches++
          request.log.warn(`openai stream idle timeout before first byte on account ${account.id}; failing over once`)
          await cancelUpstreamResponse(upstream)
          continue
        }
      }

      // Some Responses-compatible upstreams return HTTP 200 with a semantic
      // response.failed/error event. Cache the transcript for sendBuffered(),
      // so a transient terminal can rotate accounts without teeing the body.
      const bufferedFailure = streamFailure ?? (!wantStream
        ? await inspectBufferedUpstreamFailure(upstream, provider, parsed.model)
        : null)
      let skipStickyBind = account.preserveStickyBinding ||
        (!account.stickyAccountUnavailable && unsupportedStickyId !== null && account.stickyAccountId === unsupportedStickyId)
      if (bufferedFailure) {
        if (provider.id === 'openai' && isStickySelection && bufferedFailure.modelUnavailable) unsupportedStickyId = account.id
        const emptyResponse = bufferedFailure.reasoningOnly
          ? Response.json({ error: OPENAI_EMPTY_RESPONSE_ERROR }, { status: 502 }) : null
        if (emptyResponse) lastRoutingFailure = { response: emptyResponse, meta }
        if (bufferedFailure.retryable && !lastAttempt && !upstreamSignal()?.aborted) {
          const retryMode = await applyFailureSideEffects(
            bufferedFailure,
            account.id,
            parsed.model,
            sessionKey,
            relayToRelay,
            true,
          )
          if (retryMode === 'same-account') {
            const count = sameAccountRetries.get(account.id) ?? 0
            if (provider.id !== 'gemini' || count < config.GEMINI_SAME_ACCOUNT_RETRIES) { tried.pop(); sameAccountRetries.set(account.id, count + 1) }
          }
          await cancelUpstreamResponse(upstream)
          retryDelayMs = bufferedFailure.retryDelayMs ?? 0
          continue
        }
        if (emptyResponse) {
          await cancelUpstreamResponse(upstream)
          upstream = emptyResponse
        }
        if (bufferedFailure.disable || bufferedFailure.penalty) {
          await applyFailureSideEffects(
            bufferedFailure,
            account.id,
            parsed.model,
            sessionKey,
            relayToRelay,
            false,
          )
        }
      } else if (failure.disable || failure.penalty) {
        const scoped = scopeFailureForRequest(failure, account.id)
        if (scoped.disable || scoped.penalty) {
          await applyFailureSideEffects(
            scoped,
            account.id,
            parsed.model,
            sessionKey,
            relayToRelay,
            false,
          )
        }
      } else if (upstream.ok) {
        // Auto-pause: shift traffic off an account whose 5h/7d usage has reached
        // the configured threshold, until the breaching window resets. Only costs
        // a settings lookup when the upstream actually reported a quota snapshot.
        defer((async () => {
          let quotaCooldown: number | null = null
          if (quota) {
            const threshold = resolveAutopausePercent(account.metadata, await getQuotaAutopausePercent())
            quotaCooldown = quotaPauseUntil(quota, threshold)
            if (provider.id === 'claude') {
              const fableWindow = quota.windows.find(w => w.key === 'weekly_fable')
              if (
                fableWindow &&
                isQuotaWindowRecovered(fableWindow, threshold) &&
                (modelCooldownUntil(account.metadata, 'claude-fable-5') ?? 0) > Date.now()
              ) {
                await clearAccountModelCooldown(account.id, 'claude-fable-5')
              }
            }
          }
          if (quotaCooldown) {
            await penalizeAccount(account.id, 'rate_limited', quotaCooldown)
            return
          }
          await markAccountUsed(account.id)
          // Pin this conversation to the account so its prompt cache stays warm.
          if (sessionKey && !stickyCapacitySpillover && !skipStickyBind) {
            await bindStickyAccount(sessionKey, account.id, account.stickyAccountId)
          }
        })())
      }


      // Relay-to-relay upstreams are third-party gateways: their error bodies
      // can embed backend hosts, channel names or other internal config. Send
      // this gateway's own sanitized envelope instead of the verbatim body
      // (the Responses-protocol path sanitizes inside sendStreaming). The full
      // upstream body stays server-side in the log for troubleshooting.
      if (upstream.status === 429 && !failure.transientResponse) {
        const text = await readErrorText(upstream)
        if (!isCapacityShedError(text)) {
          const resetAt = provider.id === 'antigravity' ? failure.resetAt : null
          setRetryAfterUntil(reply.raw, resetAt ?? parseRetryHeaders(upstream.headers) ?? parseBodyRetryReset(text))
        }
      }
      if (relayToRelay && !upstream.ok && !provider.responsesProtocol) {
        await sendSanitizedRelayError(request, reply, upstream, meta)
        return
      }
      try {
        if (wantStream) {
          await sendStreaming(reply, upstream, meta, provider, sessionKey, {
            alreadyPenalized: !!(bufferedFailure || failure.disable || failure.penalty),
            restoreStickyAccountId: account.stickyAccountId,
            onClearSticky: () => { skipStickyBind = true },
          })
        } else {
          await sendBuffered(reply, upstream, meta, provider)
        }
      } catch (error) {
        if (!upstreamSignal()?.aborted) throw error
        await recordUsage({
          ...meta, usage: { ...emptyUsage(), usageSource: 'missing' }, status: 'error', errorCode: 'client_disconnected',
          errorMessage: 'Client disconnected before buffered usage was available.',
          latencyMs: Date.now() - meta.startedAt,
        })
      }
      return
    } finally {
      // Reaped here rather than left floating: a rejected bookkeeping write must
      // not surface as an unhandled rejection, and the request must not outlive
      // its own writes. On the success path the stream has already finished, so
      // this await costs nothing.
      if (deferredBookkeeping.length) await Promise.all(deferredBookkeeping)
      try { await releaseAdmittedAccount() }
      finally { if (accountLimit != null) await releaseSlot(accountSlotKey) }
    }
  }

  if (!terminalFailureRecorded) {
    await recordUsage({
      apiKeyId: apiKey.id,
      userId: apiKey.userId,
      accountId: tried.at(-1) ?? null,
      provider: provider.id,
      model: parsed.model,
      multiplier: apiKey.groupMultiplier ?? 1,
      billTo: apiKey.billTo,
      subscriptionId: apiKey.subscriptionId, subscriptionQuotaMode: apiKey.subscriptionQuotaMode,
      usage: { ...emptyUsage(), usageSource: 'missing' },
      status: 'error',
      errorCode: 'all_accounts_failed',
      errorMessage: `All ${provider.id} accounts failed before a response was available.`,
      upstreamStatus: 503,
      attemptCount: upstreamAttemptCount(),
      latencyMs: 0,
      requestInput: provider.summarizeRequestInput
        ? provider.summarizeRequestInput(body)
        : summarizeRequestInput(body),
      sessionKeyHash: session?.hash ?? null,
      sessionSource: session?.source ?? null,
    })
  }
  setRetryAfterUntil(reply.raw, poolCooldownUntil(await poolAvailability()))
  await reply.code(503).send({ error: `all ${publicModelProvider(provider.id)} accounts failed` })
}

/**
 * Streams an SSE response back. Three modes, selected per provider:
 *   - `createStreamTransform` (DeepSeek Responses): stateful transform that
 *     emits 0-N downstream events per upstream event, plus a flush at end.
 *   - `transformEventData` (Gemini): 1:1 payload rewrite per event.
 *   - neither: raw byte passthrough with side-channel usage parsing.
 */
// Interval for keepalive comment frames on an SSE stream while the upstream is
// silent, short enough to stay under typical reverse-proxy idle timeouts (~60s).
const STREAM_HEARTBEAT_MS = 15_000
// Longest wait for a stream's first content before headers are sent. Kept
// under common reverse-proxy idle timeouts, since no heartbeat runs yet.
const STREAM_START_PEEK_MS = 20_000

function jsGenAIVersionRejectsSseComments(versionAfterPrefix: string): boolean {
  const token = versionAfterPrefix.split(/\s/, 1)[0] ?? ''
  const match = /^(\d+)\.(\d+)/.exec(token)
  if (!match) return false
  const major = Number(match[1])
  const minor = Number(match[2])
  return major < 1 || (major === 1 && minor < 32)
}

export function geminiClientRejectsSseComments(headers: FastifyRequest['headers']): boolean {
  const values = [headers['user-agent'], headers['x-goog-api-client']].flatMap(value =>
    Array.isArray(value) ? value : value == null ? [] : [value],
  )
  return values.some(value => {
    const hint = String(value).trim().toLowerCase()
    const marker = 'google-genai-sdk/'
    const idx = hint.indexOf(marker)
    if (idx < 0) return false
    if (/gl-(go|python)\//.test(hint)) return true
    if (hint.includes('gl-node/')) {
      return jsGenAIVersionRejectsSseComments(hint.slice(idx + marker.length))
    }
    return false
  })
}

function withoutSseComments(block: string): string {
  return block.split('\n').filter(line => !line.startsWith(':')).join('\n')
}

/**
 * Starts an SSE response without allowing intermediary proxies to coalesce
 * events. Claude Code derives live OTPS (tokens/s) from event arrival times,
 * so buffered chunks make the metric unavailable even when final usage is
 * otherwise complete.
 */
export function startStreamingResponse(
  raw: ServerResponse,
  status: number,
  contentType = 'text/event-stream',
): boolean {
  if (raw.destroyed || raw.writableEnded) return false
  try {
    raw.socket?.setNoDelay(true)
    raw.writeHead(status, {
      'content-type': contentType,
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    raw.flushHeaders()
    return true
  } catch {
    // A client can close between the state check and header write. Callers
    // see the request cancellation signal through the upstream transport.
    return false
  }
}

/** True when a content-type is present and is not an SSE stream. */
function isNonStreamContentType(contentType: string | null): boolean {
  return !!contentType && !contentType.includes('text/event-stream')
}

/**
 * Writes one complete SSE event as a separate response write. Keeping the
 * event boundary here is important for Claude Code: it derives live output
 * tokens/sec from the arrival time of each streamed event, not only from the
 * final usage object.
 */
export async function writeSseEventBlock(raw: ServerResponse, block: string): Promise<boolean> {
  if (!block.trim()) return true
  return writeStreamChunk(raw, `${block}\n\n`, upstreamSignal())
}

/**
 * Parses a Responses-API JSON body into the response object for a synthesized
 * `response.completed` event, or null if it doesn't look like one. Accepts a
 * bare response object or a `{ response: {...} }` envelope.
 */
function parseResponseObject(text: string): Record<string, unknown> | null {
  try {
    const body = JSON.parse(text) as Record<string, unknown>
    if (!body || typeof body !== 'object') return null
    const resp = (body.response ?? body) as Record<string, unknown>
    if (!resp || typeof resp !== 'object') return null
    if ('output' in resp || 'usage' in resp || resp.object === 'response') return resp
    return null
  } catch {
    return null
  }
}

function responsesJsonTerminal(response: Record<string, unknown>) {
  const type = response.status === 'failed' ? 'response.failed'
    : response.status === 'incomplete' ? 'response.incomplete' : 'response.completed'
  return { type, response }
}

function withReportedTier(usage: UsageData, meta: RelayMeta): UsageData {
  if (meta.imageToolMode && ((usage.imageCount ?? 0) > 0 || (usage.imageOutputTokens ?? 0) > 0)) {
    return { ...usage, imageTool: true, imageBillingMode: meta.imageToolMode }
  }
  return meta.geminiServiceTier ? { ...usage, serviceTier: meta.geminiServiceTier } : usage
}

async function sendStreaming(
  reply: FastifyReply,
  upstream: Response,
  meta: RelayMeta,
  provider: ProviderHandler,
  sessionKey: string | null = null,
  options: { alreadyPenalized?: boolean; restoreStickyAccountId?: string | null; onClearSticky?: () => void } = {},
): Promise<void> {
  if (provider.id === 'antigravity' && !upstream.ok) {
    return sendAntigravityUpstreamError(reply, upstream, meta, provider)
  }
  if ((!upstream.ok && (bufferedTranscripts.has(upstream) || provider.bufferedResponsesProtocol)) ||
      (provider.createStreamParser().failure && isNonStreamContentType(upstream.headers.get('content-type')))) {
    return sendBuffered(reply, upstream, meta, provider)
  }
  if (upstream.ok && provider.bufferedResponsesProtocol && provider.createStreamTransform &&
      isNonStreamContentType(upstream.headers.get('content-type'))) {
    const transcript = await bufferedUpstreamText(upstream, provider)
    const headers = new Headers(upstream.headers)
    if (bodyHasSseFraming(transcript)) headers.set('content-type', 'text/event-stream')
    upstream = new Response(transcript, { status: upstream.status, headers })
  }
  reply.hijack()
  const raw = reply.raw
  const responsesProtocol = provider.responsesProtocol === true
  const checkCompletion = provider.id === 'openai' && provider.streamStartVerdict === responsesStreamStartVerdict
    ? createOpenAIResponsesCompletionCheck() : undefined
  const responseFields = createResponsesFieldNormalizer({
    restoreInstructions: !!meta.restoreInstructions, instructions: meta.clientInstructions, mapEvent: checkCompletion,
  })

  // Responses-protocol providers (Codex backend): an upstream error body is
  // usually JSON, not Responses SSE. Streaming it verbatim makes Codex reconnect
  // forever without ever showing the cause. Emit a synthetic `response.failed`
  // stream carrying the real error message instead.
  if (responsesProtocol && !upstream.ok) {
    const errorText = await readBoundedText(upstream).catch(() => '')
    const extracted = extractUpstreamError(errorText, upstream.status)
    const code = extracted.code
    // Relay-to-relay: the gateway's error text may name internal backends —
    // log the original server-side, forward a URL-redacted message.
    let message = extracted.message
    if (provider.relayToRelay) {
      reply.log.warn(
        `sub2api upstream error for account ${meta.accountId}: HTTP ${upstream.status} ${errorText.slice(0, 2_000)}`,
      )
      message = redactUpstreamError(message)
    }
    startStreamingResponse(raw, 200)
    const errorEvents = buildResponsesErrorEvents(message, code, { response: { model: meta.model }, errorFields: extracted })
    for (const event of errorEvents) await writeSseData(raw, event)
    raw.end()
    await recordStreamUsage({
      apiKeyId: meta.apiKeyId,
      userId: meta.userId,
      accountId: meta.accountId,
      provider: meta.provider,
      model: meta.model,
      multiplier: meta.multiplier,
      billTo: meta.billTo,
      subscriptionId: meta.subscriptionId, subscriptionQuotaMode: meta.subscriptionQuotaMode,
      usage: { ...emptyUsage(), usageSource: 'missing' },
      status: 'error',
      errorCode: code,
      errorMessage: redactUrls(message),
      upstreamStatus: upstream.status,
      attemptCount: meta.attemptCount,
      upstreamRequestId: meta.upstreamRequestId,
      reasoningEffort: meta.reasoningEffort,
      requestStartedAt: meta.startedAt,
      latencyMs: Date.now() - meta.startedAt,
      requestInput: meta.requestInput,
      sessionKeyHash: meta.sessionKeyHash,
      sessionSource: meta.sessionSource,
    })
    return
  }

  // Responses-protocol upstream that answers 200 with a non-stream (JSON) body
  // instead of an SSE stream — e.g. Codex remote-compact. Streaming the raw JSON
  // would look like a broken stream (no terminal event) and make the client
  // retry, burning upstream quota. Buffer it and synthesize a proper Responses
  // SSE terminal so the client sees a completed (or cleanly failed) response.
  if (
    responsesProtocol &&
    upstream.ok &&
    isNonStreamContentType(upstream.headers.get('content-type'))
  ) {
    const bodyText = await (bufferedTranscripts.get(upstream) ?? readBoundedText(upstream)).catch(() => '')
    startStreamingResponse(raw, 200)
    const jsonParser = trackUsageParser(provider.createStreamParser())
    const jsonState = newResponsesStreamState()
    const responseObject = parseResponseObject(bodyText)
    const upstreamModel = extractDeclaredModel(responseObject)
    if (responseObject) {
      const event = responseFields.event(responsesJsonTerminal(responseObject))
      jsonParser.feed(event)
      noteResponsesTerminal(event, jsonState)
      await writeSseData(raw, event)
    } else {
      const error = extractUpstreamError(bodyText, upstream.status)
      const message = provider.relayToRelay ? redactUpstreamError(error.message) : error.message
      for (const event of buildResponsesErrorEvents(message, error.code, { response: { model: meta.model }, errorFields: error })) {
        noteResponsesTerminal(event, jsonState)
        await writeSseData(raw, event)
      }
    }
    raw.end()
    await recordStreamUsage({
      apiKeyId: meta.apiKeyId,
      userId: meta.userId,
      accountId: meta.accountId,
      provider: meta.provider,
      model: meta.model,
      multiplier: meta.multiplier,
      billTo: meta.billTo,
      subscriptionId: meta.subscriptionId, subscriptionQuotaMode: meta.subscriptionQuotaMode,
      usage: withReportedTier(jsonParser.result(), meta),
      status: responsesStreamStatus(upstream.ok, responsesProtocol, jsonState),
      errorCode: jsonState.errorCode ?? (jsonState.sawFailure ? 'invalid_upstream_response' : null),
      errorMessage: jsonState.errorMessage ?? (jsonState.sawFailure ? 'Upstream returned an invalid non-stream response.' : null),
      upstreamStatus: upstream.status,
      attemptCount: meta.attemptCount,
      upstreamRequestId: meta.upstreamRequestId,
      reasoningEffort: meta.reasoningEffort,
      requestStartedAt: meta.startedAt,
      upstreamModel,
      modelMismatch: upstreamModel != null
        && !upstreamModelsMatchForAudit(meta.model, upstreamModel),
      latencyMs: Date.now() - meta.startedAt,
      requestInput: meta.requestInput,
      sessionKeyHash: meta.sessionKeyHash,
      sessionSource: meta.sessionSource,
    })
    return
  }

  const useStreamTransform = provider.createStreamTransform && upstream.ok
  let downstreamClosed = !startStreamingResponse(
    raw,
    upstream.status,
    responsesProtocol || useStreamTransform
      ? 'text/event-stream'
      : (upstream.headers.get('content-type') ?? 'text/event-stream'),
  )
  // SSE output means we can safely inject keepalive comment frames while the
  // upstream is silent (e.g. Codex processing a remote-compact) so idle-timeout
  // proxies don't drop the connection. Raw non-SSE passthrough can't take them.
  const anthropicSse = upstream.ok && provider.streamStartVerdict === anthropicStreamStartVerdict &&
    !isNonStreamContentType(upstream.headers.get('content-type'))
  const rawMessages = anthropicSse && !useStreamTransform
  const sseOutput =
    anthropicSse || responsesProtocol ||
    !!useStreamTransform ||
    (upstream.headers.get('content-type')?.includes('text/event-stream') ?? false)
  const omitComments = provider.geminiProtocol && geminiClientRejectsSseComments(reply.request.headers)

  const parser = trackUsageParser(provider.createStreamParser())
  const transform = provider.transformEventData
  const streamTransform = useStreamTransform ? provider.createStreamTransform!(meta) : null
  // Chat->Responses adapters must still read the trailing Chat usage chunk.
  // Only native Responses upstreams finish at these semantic terminals.
  const stopAtTerminal = upstream.ok && (provider.bufferedResponsesProtocol || (responsesProtocol && !streamTransform))
  const parseUpstreamStream = provider.parseStreamEventsFrom === 'upstream'
  let buffer = ''
  let firstTokenMs: number | null = null
  const markFirstToken = () => {
    firstTokenMs ??= Date.now() - meta.startedAt
  }
  // For Responses-protocol providers, track whether a terminal event reached
  // the client (and whether it was a failure) so we can synthesize one if the
  // stream drops early and record the right usage status.
  const streamState: ResponsesStreamState = { sawTerminal: false, sawFailure: false }
  const modelAudit: ModelAuditState = { upstreamModel: null }
  let streamReadFailed = false
  let reachedUpstreamTerminal = false
  const eventBudget = new SseBudget()
  let transformedBytes = 0
  let bodyKind: 'unknown' | 'sse' | 'json' = stopAtTerminal && sseOutput ? 'unknown' : 'sse'
  let jsonBytes = 0

  if (upstream.body) {
    const reader = upstream.body.getReader()
    const decoder = new TextDecoder()
    // Time of the last downstream write. The heartbeat protects the client
    // connection, so upstream traffic that a stream transform drops (Anthropic
    // pings, thinking deltas) must not count: the client sees no bytes from it.
    let lastActivity = Date.now()
    const markEmitted = () => {
      lastActivity = Date.now()
      markFirstToken()
    }
    let heartbeatPending = false
    const heartbeat = sseOutput && !omitComments
      ? setInterval(() => {
          if (!downstreamClosed && !heartbeatPending && !raw.writableNeedDrain && Date.now() - lastActivity >= STREAM_HEARTBEAT_MS) {
            heartbeatPending = true
            void writeStreamChunk(raw, ': keepalive\n\n', upstreamSignal()).then(wrote => {
              if (wrote) lastActivity = Date.now()
              else downstreamClosed = true
            }).finally(() => { heartbeatPending = false })
          }
        }, STREAM_HEARTBEAT_MS)
      : null
    try {
      readLoop: for (;;) {
        const { done, value } = await readWithDeadline(reader)
        if (done) break
        const chunkText = decoder.decode(value, { stream: true })
        // The pre-read may have timed out before a mislabeled JSON response began.
        if (bodyKind === 'unknown') {
          const first = chunkText.trimStart()[0]
          if (first !== undefined) bodyKind = first === '{' ? 'json' : 'sse'
        }
        if (bodyKind === 'json') {
          jsonBytes += value.byteLength
          if (jsonBytes > config.UPSTREAM_BUFFER_MAX_BYTES) throw new UpstreamResourceError('response_too_large', 'Buffered response is too large.')
          accountUpstreamMemory(jsonBytes)
          buffer += chunkText
          continue
        }
        if (streamTransform) {
          transformedBytes += value.byteLength
          if (transformedBytes > config.UPSTREAM_BUFFER_MAX_BYTES) throw new UpstreamResourceError('response_too_large', 'Converted stream exceeds its retention budget.')
          accountUpstreamMemory(transformedBytes)
        }
        if (sseOutput) eventBudget.feed(chunkText)
        buffer += chunkText
        // Normalise CRLF so SSE block splitting and multi-line data handling
        // work regardless of the upstream server's newline convention.
        buffer = buffer.replace(/\r\n/g, '\n')
        if (streamTransform) {
          // Stateful multi-event transform: drain whole SSE blocks, feed
          // upstream JSON events to the transform, write each result as its
          // own `data:` line, and feed it to the usage parser.
          let sep: number
          while ((sep = buffer.indexOf('\n\n')) !== -1) {
            const block = buffer.slice(0, sep)
            const wrote = await emitFromStreamTransform(
              downstreamClosed ? null : raw,
              block,
              streamTransform,
              parser,
              parseUpstreamStream,
              markEmitted,
              streamState,
              modelAudit,
              checkCompletion,
            )
            if (!wrote) downstreamClosed = true
            buffer = buffer.slice(sep + 2)
            if (stopAtTerminal && isResponsesTerminalBlock(block)) {
              reachedUpstreamTerminal = true
              buffer = ''
              break readLoop
            }
          }
        } else if (transform) {
          // Event-buffered: only emit complete events, rewriting payloads.
          let sep: number
          while ((sep = buffer.indexOf('\n\n')) !== -1) {
            const block = provider.id === 'antigravity'
              ? sanitizeAntigravitySseBlock(buffer.slice(0, sep)) : buffer.slice(0, sep)
            const wrote = await rewriteAndEmit(
              downstreamClosed ? null : raw,
              omitComments ? withoutSseComments(block) : block,
              transform,
              parser,
              markEmitted,
              modelAudit,
            )
            if (!wrote) downstreamClosed = true
            buffer = buffer.slice(sep + 2)
          }
        } else {
          // Raw SSE passthrough; side-channel parse for usage. Write one
          // complete event at a time instead of forwarding the fetch read
          // buffer as-is. A single read commonly contains several SSE events,
          // and coalescing them hides their arrival timing from Claude Code's
          // live tokens/sec calculation.
          if (sseOutput) {
            let sep: number
            while ((sep = buffer.indexOf('\n\n')) !== -1) {
              const rawBlock = buffer.slice(0, sep)
              buffer = buffer.slice(sep + 2)
              if (responsesProtocol && isEmptyResponsesHeartbeatBlock(rawBlock)) continue
              let block = responsesProtocol ? responseFields.sseBlock(rawBlock) : rawBlock
              const eventType = feedSseBlock(block, parser, streamState, modelAudit)
              if (rawMessages && eventType === 'message_stop') streamState.sawTerminal = true
              if (rawMessages && eventType === 'error' && !/^event:/m.test(block)) block = `event: error\n${block}`
              if (!downstreamClosed && !await writeSseEventBlock(raw, omitComments ? withoutSseComments(block) : block)) {
                // The request close listener aborts the upstream transport.
                downstreamClosed = true
              }
              markEmitted()
              if (stopAtTerminal && isResponsesTerminalBlock(block)) {
                reachedUpstreamTerminal = true
                buffer = ''
                break readLoop
              }
            }
          } else if (value.byteLength > 0 && !downstreamClosed) {
            // Non-SSE error/body passthrough still needs byte fidelity.
            if (!await writeStreamChunk(raw, Buffer.from(value), upstreamSignal())) downstreamClosed = true
            // No SSE parsing is needed for a byte-for-byte non-stream body.
            buffer = ''
          }
        }
      }
    } catch (error) {
      streamReadFailed = !(rawMessages && streamState.sawTerminal)
      buffer = ''
      if (streamReadFailed && (error instanceof UpstreamResourceError || error instanceof UpstreamMemoryError)) {
        streamState.errorCode = error.code
        streamState.errorMessage = error.message
        streamState.sawFailure = true
        if (!responsesProtocol && !anthropicSse && !downstreamClosed) await writeSseData(raw, { type: 'error', error: { type: 'upstream_error', code: error.code, message: error.message } })
      }
      void reader.cancel().catch(() => {})
    } finally {
      if (heartbeat) clearInterval(heartbeat)
      reader.releaseLock()
      if (reachedUpstreamTerminal) await cancelUpstreamResponse(upstream)
    }
  }
  if (bodyKind === 'json' && !streamReadFailed) {
    const response = parseResponseObject(buffer)
    const event = response ? responsesJsonTerminal(response) : { type: 'response.failed', error: extractUpstreamError(buffer, upstream.status) }
    buffer = `data: ${JSON.stringify(event)}`
  }
  // Some upstreams close immediately after the final SSE line without the
  // customary blank separator. Preserve that final event instead of dropping
  // it while still keeping the normal event-level write path.
  if (sseOutput && buffer.trim()) {
    if (provider.id === 'antigravity' && !streamTransform) buffer = sanitizeAntigravitySseBlock(buffer)
    if (omitComments) buffer = withoutSseComments(buffer)
    if (streamTransform) {
      if (!await emitFromStreamTransform(downstreamClosed ? null : raw, buffer, streamTransform, parser,
        parseUpstreamStream, markFirstToken, streamState, modelAudit, checkCompletion)) downstreamClosed = true
    } else if (transform) {
      if (!await rewriteAndEmit(downstreamClosed ? null : raw, buffer, transform, parser, markFirstToken, modelAudit)) downstreamClosed = true
    } else {
      if (!(responsesProtocol && isEmptyResponsesHeartbeatBlock(buffer))) {
        if (responsesProtocol) buffer = responseFields.sseBlock(buffer)
        const eventType = feedSseBlock(buffer, parser, streamState, modelAudit)
        if (rawMessages && eventType === 'message_stop') streamState.sawTerminal = true
        if (rawMessages && eventType === 'error' && !/^event:/m.test(buffer)) buffer = `event: error\n${buffer}`
        if (!downstreamClosed && !await writeSseEventBlock(raw, buffer)) downstreamClosed = true
        markFirstToken()
      }
    }
  }
  if (streamTransform) {
    for (const event of streamTransform.flush({ interrupted: streamReadFailed, clientCanceled: !!upstreamSignal()?.aborted })) {
      if (!parseUpstreamStream && event !== '[DONE]') parser.feed(event)
      noteResponsesTerminal(event, streamState, false)
      markFirstToken()
      if (!downstreamClosed && !await writeSseData(raw, event)) downstreamClosed = true
    }
  }
  // Messages needs an explicit message_stop. After committing a frame we
  // cannot replay or change the HTTP status, even on a clean premature EOF.
  if (rawMessages && !streamState.sawTerminal && !upstreamSignal()?.aborted && !raw.destroyed) {
    streamState.sawFailure = true
    streamState.errorCode ??= streamReadFailed ? 'upstream_stream_closed' : 'upstream_stream_truncated'
    streamState.errorMessage ??= 'Upstream Messages stream ended before message_stop.'
    if (!downstreamClosed) await writeSseData(raw, {
      __modelBridgeSseEvent: true, event: 'error',
      data: { type: 'error', error: { type: 'api_error', code: streamState.errorCode, message: streamState.errorMessage } },
    })
  }
  // Stream ended without a terminal event (upstream dropped mid-response) —
  // append one so Codex stops and reports it instead of reconnecting.
  if (responsesProtocol && !streamState.sawTerminal) {
    streamState.sawFailure = true
    for (const event of buildResponsesErrorEvents(
      'Upstream stream closed before completion.',
      streamState.errorCode ?? 'upstream_stream_closed',
      responseFields.errorContext(meta.model),
    )) {
      if (!downstreamClosed && !await writeSseData(raw, event)) downstreamClosed = true
    }
  }
  const parsedFailure = upstream.ok ? parser.failure?.() : null
  const providerFailure = parsedFailure?.closingEvent && streamState.sawFailure ? null : parsedFailure
  if (providerFailure?.closingEvent && !downstreamClosed) {
    if (!await writeSseData(raw, providerFailure.closingEvent)) downstreamClosed = true
  }
  if (!downstreamClosed && !raw.writableEnded) {
    try {
      raw.end()
    } catch {
      // The response may close while the upstream is being drained.
      downstreamClosed = true
    }
  }

  const clientCanceled = (upstreamSignal()?.aborted || (raw.destroyed && !raw.writableEnded)) && !streamState.sawTerminal
  const streamStatus = streamReadFailed || clientCanceled
    ? 'error'
    : providerFailure ? 'error' : streamTransform?.status?.() ?? responsesStreamStatus(upstream.ok, responsesProtocol, streamState)
  if (meta.compactUpstreamModel !== undefined) modelAudit.upstreamModel = meta.compactUpstreamModel
  const finalUsage = withReportedTier(parser.result(streamReadFailed || !!clientCanceled), meta)
  // A committed stream that ended in error without producing output should roll
  // back a tentative sticky binding so the next turn does not stay stuck on a
  // broken account while restoring any prior healthy binding.
  if (streamStatus === 'error' && !clientCanceled && finalUsage.outputTokens === 0 && sessionKey) {
    options.onClearSticky?.()
    if (options.restoreStickyAccountId && options.restoreStickyAccountId !== meta.accountId) {
      await rollbackStickyAccount(sessionKey, meta.accountId, options.restoreStickyAccountId)
    } else {
      await clearStickyAccount(sessionKey, meta.accountId)
    }
  }
  // Apply account/model side effects when a stream emits a terminal error
  // (e.g. quota exhaustion, rate limit, or revoked token) after output started.
  if (upstream.ok && !options.alreadyPenalized && !clientCanceled && streamState.terminalFailureEvent &&
      streamState.errorCode !== OPENAI_EMPTY_RESPONSE_ERROR.code) {
    const midStreamFailure = await classifyMidStreamTerminalFailure(
      provider.id,
      streamState.terminalFailureEvent,
      meta.model,
      upstream.headers,
    )
    if (midStreamFailure && (midStreamFailure.disable || midStreamFailure.penalty)) {
      if (midStreamFailure.disable || midStreamFailure.accountScoped) options.onClearSticky?.()
      await applyFailureSideEffects(
        midStreamFailure,
        meta.accountId,
        meta.model,
        sessionKey,
        provider.relayToRelay === true,
        false,
      )
    }
  }
  await recordStreamUsage({
    apiKeyId: meta.apiKeyId,
    userId: meta.userId,
    accountId: meta.accountId,
    provider: meta.provider,
    model: meta.model,
    multiplier: meta.multiplier,
    billTo: meta.billTo,
    subscriptionId: meta.subscriptionId, subscriptionQuotaMode: meta.subscriptionQuotaMode,
    usage: finalUsage,
    // Responses-protocol success requires a `response.completed` terminal. A
    // `response.failed` / `response.incomplete` (incl. `cyber_policy` blocks) or
    // a dropped stream is an error. Non-Responses providers use upstream.ok.
    status: streamStatus,
    errorCode: streamStatus === 'error'
      ? clientCanceled ? 'client_disconnected' : providerFailure?.code ?? streamState.errorCode ?? (!upstream.ok
        ? `upstream_${upstream.status}`
        : streamState.sawTerminal ? 'upstream_stream_failed' : 'upstream_stream_closed')
      : null,
    errorMessage: streamStatus === 'error'
      ? clientCanceled ? 'Client disconnected during upstream generation; recorded usage may be partial.' : providerFailure ? redactUpstreamError(providerFailure.message) : streamState.errorMessage ?? (!upstream.ok
        ? `Upstream returned HTTP ${upstream.status}.`
        : streamState.sawTerminal
          ? 'Upstream stream reported an unsuccessful terminal event.'
          : 'Upstream stream closed before completion.')
      : null,
    upstreamStatus: upstream.status,
    attemptCount: meta.attemptCount,
    upstreamRequestId: meta.upstreamRequestId,
    reasoningEffort: meta.reasoningEffort,
    requestStartedAt: meta.startedAt,
    upstreamModel: modelAudit.upstreamModel,
    modelMismatch: modelAudit.upstreamModel != null
      && !upstreamModelsMatchForAudit(meta.model, modelAudit.upstreamModel),
    latencyMs: Date.now() - meta.startedAt,
    firstTokenMs,
    requestInput: meta.requestInput,
    sessionKeyHash: meta.sessionKeyHash,
    sessionSource: meta.sessionSource,
  })
}

const RESPONSES_TERMINAL_EVENTS = new Set([
  'response.completed',
  'response.failed',
  'response.incomplete',
])

/**
 * Classifies a Responses-API SSE event's terminal kind, or null if it isn't a
 * terminal event. `response.completed` is the only success terminal; `failed`
 * and `incomplete` are error terminals.
 */
function responsesTerminalKind(event: unknown): 'completed' | 'failed' | 'incomplete' | null {
  if (!event || typeof event !== 'object') return null
  const type = (event as { type?: unknown }).type
  if (typeof type !== 'string' || !RESPONSES_TERMINAL_EVENTS.has(type)) return null
  if (type === 'response.completed') return 'completed'
  return type === 'response.failed' ? 'failed' : 'incomplete'
}

/**
 * Tracks Responses-protocol terminal events across a stream so usage can be
 * recorded with the right status: a stream is a success only when it reaches
 * `response.completed`; `response.failed` / `response.incomplete` (e.g. a
 * `cyber_policy` hard block) are errors, and a stream that drops with no
 * terminal at all is also an error.
 */
interface ResponsesStreamState {
  sawTerminal: boolean
  sawFailure: boolean
  errorCode?: string
  errorMessage?: string
  /** Last upstream terminal failure event (`response.failed` / `error`) for post-stream side effects. */
  terminalFailureEvent?: Record<string, unknown>
}

/** A fresh stream state for tracking Responses terminal events. */
export function newResponsesStreamState(): ResponsesStreamState {
  return { sawTerminal: false, sawFailure: false }
}

/** Records an event's terminal kind into the stream state. */
export function noteResponsesTerminal(
  event: unknown,
  state: ResponsesStreamState,
  recordUpstreamFailure = true,
): void {
  const row = jsonRecord(event)
  if (recordUpstreamFailure && row && (row.type === 'response.failed' || row.type === 'error')) {
    state.terminalFailureEvent = row
  }
  const error = streamFailureDetails(event)
  if (error) {
    state.errorCode = error.code
    state.errorMessage = error.message
    state.sawFailure = true
    state.sawTerminal = true
  }
  const kind = responsesTerminalKind(event)
  if (!kind) return
  state.sawTerminal = true
  if (kind !== 'completed') state.sawFailure = true
}

/**
 * The usage-log status for a finished stream. Non-Responses providers key off
 * `upstreamOk` alone; Responses providers additionally require a successful
 * `response.completed` terminal (no failure terminal, no early drop).
 */
export function responsesStreamStatus(
  upstreamOk: boolean,
  responsesProtocol: boolean,
  state: ResponsesStreamState,
): 'success' | 'error' {
  if (!upstreamOk || state.sawFailure) return 'error'
  if (!responsesProtocol) return 'success'
  return state.sawTerminal && !state.sawFailure ? 'success' : 'error'
}

/** Redacts URLs from a message so upstream hosts/paths never reach clients. */
export function redactUrls(text: string): string {
  return text.replace(/https?:\/\/[^\s"'<>)\]]+/gi, '[redacted-url]')
}

/**
 * Final-failure response for relay-to-relay (sub2api) upstreams: keep the HTTP
 * status plus a URL-redacted code/message extracted from the error body, and
 * rewrite everything else into this gateway's own envelope. The envelope
 * carries both Anthropic-style (`type`/`error.type`) and OpenAI-style
 * (`error.code`/`error.message`) fields so either client family can render it.
 */
async function sendSanitizedRelayError(
  request: FastifyRequest,
  reply: FastifyReply,
  upstream: Response,
  meta: RelayMeta,
): Promise<void> {
  const text = await readBoundedText(upstream).catch(() => '')
  request.log.warn(
    `sub2api upstream error for account ${meta.accountId}: HTTP ${upstream.status} ${text.slice(0, 2_000)}`,
  )
  const extracted = extractUpstreamError(text, upstream.status)
  const code = extracted.code
  const message = redactUpstreamError(extracted.message)
  const usageWrite = recordUsage({
    apiKeyId: meta.apiKeyId,
    userId: meta.userId,
    accountId: meta.accountId,
    provider: meta.provider,
    model: meta.model,
    multiplier: meta.multiplier,
    billTo: meta.billTo,
    subscriptionId: meta.subscriptionId, subscriptionQuotaMode: meta.subscriptionQuotaMode,
    usage: { ...emptyUsage(), usageSource: 'missing' },
    status: 'error',
    errorCode: code,
    errorMessage: message,
    upstreamStatus: upstream.status,
    attemptCount: meta.attemptCount,
    upstreamRequestId: meta.upstreamRequestId,
    reasoningEffort: meta.reasoningEffort,
    requestStartedAt: meta.startedAt,
    latencyMs: Date.now() - meta.startedAt,
    requestInput: meta.requestInput,
    sessionKeyHash: meta.sessionKeyHash,
    sessionSource: meta.sessionSource,
  })
  await reply.code(upstream.status).send({
    type: 'error',
    error: { ...extracted, type: extracted.type ?? code, message },
  })
  await usageWrite
}

/** Native Google errors must not expose the identities behind the account pool. */
async function sendAntigravityUpstreamError(
  reply: FastifyReply,
  upstream: Response,
  meta: RelayMeta,
  provider: ProviderHandler,
): Promise<void> {
  const text = await readBoundedText(upstream).catch(() => '')
  reply.log.warn({ accountId: meta.accountId, upstreamStatus: upstream.status, upstreamError: text.slice(0, 2_000) },
    'Antigravity upstream error')
  let payload: unknown = text
  try { payload = JSON.parse(text) } catch { /* Non-JSON upstream failures also need a valid error envelope. */ }
  const body = antigravityClientError(payload, upstream.status)
  const locationUnsupported = isGoogleLocationUnsupported(upstream.status, text)
  if (locationUnsupported) body.error.message = googleErrorMessage(upstream.status, text)
  const code = locationUnsupported ? 'google_location_unsupported' : body.error.status ?? `upstream_${upstream.status}`
  await recordUsage({
    ...meta,
    requestStartedAt: meta.startedAt,
    usage: withReportedTier({ ...parseAntigravityUsage(sanitizeAntigravityResponse(payload)), usageSource: jsonUsageSource(payload) }, meta),
    status: 'error', errorCode: code, errorMessage: body.error.message,
    upstreamStatus: upstream.status, latencyMs: Date.now() - meta.startedAt,
  })
  await reply.code(upstream.status).send(provider.geminiProtocol ? body : {
    type: 'error', error: { type: 'upstream_error', code, message: body.error.message },
  })
}

function extractUpstreamError(text: string, status: number): UpstreamErrorDetails {
  if (isGoogleLocationUnsupported(status, text)) return { code: 'google_location_unsupported', message: googleErrorMessage(status, text) }
  const code = `upstream_${status}`
  const fallback = `Upstream returned HTTP ${status}.`
  // Some gateways send a Responses event (or an SSE transcript) on HTTP errors.
  // Build the client error from its public fields before considering plain text.
  const publicError = (value: unknown): UpstreamErrorDetails | null => {
    const item = jsonRecord(value)
    if (!item) return null
    const response = jsonRecord(item.response)
    const detail = jsonRecord(item.error) ?? jsonRecord(response?.error)
    if (detail) return normalizeUpstreamError(detail, code, fallback)
    if (item.type === 'error' || item.type === 'response.failed' || item.status === 'failed' ||
        response?.status === 'failed' || Object.hasOwn(item, 'misalignment')) return normalizeUpstreamError(item, code, fallback)
    return null
  }
  if (/^(?:event:|data:|id:|retry:|:)/.test(text.trimStart())) {
    for (const event of sseDataEvents(text)) {
      const error = publicError(event)
      if (error) return error
    }
    return { code, message: fallback }
  }
  try {
    const error = publicError(JSON.parse(text))
    if (error) return error
  } catch { /* Ordinary upstream errors may contain plain text. */ }
  return { code, message: text.trim().slice(0, 500) || fallback }
}

/** Buffers a non-streaming response, optionally rewriting the JSON body, and records usage. */
async function sendBuffered(
  reply: FastifyReply,
  upstream: Response,
  meta: RelayMeta,
  provider: ProviderHandler,
): Promise<void> {
  if (provider.id === 'antigravity' && !upstream.ok) {
    return sendAntigravityUpstreamError(reply, upstream, meta, provider)
  }
  let contentType = upstream.headers.get('content-type') ?? 'application/json'
  let bufferedText = await bufferedUpstreamText(upstream, provider)
  const responsesUpstream = provider.id === 'openai' || provider.responsesProtocol || provider.bufferedResponsesProtocol
  if (responsesUpstream && contentType.includes('text/event-stream') && bufferedText.trimStart().startsWith('{') && parseResponseObject(bufferedText)) {
    contentType = 'application/json'
  }
  const isSse = contentType.includes('text/event-stream') || bodyHasSseFraming(bufferedText)
  const bufferResponse = isSse ? provider.bufferSseResponse : provider.bufferJsonResponse
  if (responsesUpstream && isSse && (!bufferResponse || !upstream.ok)) {
    const fields = createResponsesFieldNormalizer({ restoreInstructions: !!meta.restoreInstructions, instructions: meta.clientInstructions })
    bufferedText = bufferedText.split(/(\r?\n\r?\n)/).map((part, i) => i % 2 ? part : fields.sseBlock(part)).join('')
  } else if (responsesUpstream && !upstream.ok && !isSse) {
    try {
      const json: unknown = JSON.parse(bufferedText)
      const safe = publicResponsesPayload(json, undefined, true)
      if (safe !== json) bufferedText = JSON.stringify(safe)
    } catch { /* Text-only upstream errors have no structured error fields. */ }
  }
  if (bufferResponse) {
    const sseText = bufferedText
    const audit: ModelAuditState = { upstreamModel: null }
    const observe = (event: unknown) => noteDeclaredModel(event, audit)
    let responseText = sseText
    let usage: UsageData = { ...emptyUsage(), usageSource: 'missing' }
    let responseContentType = contentType
    let convertedStatus: 'error' | undefined
    let convertedHttpStatus: number | undefined
    let errorDetails: { code: string; message: string } | null = null
    if (upstream.ok) {
      const converted = bufferResponse(sseText, meta)
      responseText = JSON.stringify(converted.body)
      usage = { ...converted.usage, usageSource: bufferedUsageSource(sseText, isSse, observe) }
      responseContentType = 'application/json'
      convertedStatus = converted.status
      convertedHttpStatus = converted.httpStatus
      if (convertedStatus) {
        const body = jsonRecord(converted.body)
        const error = body ? jsonRecord(body.error) : null
        const message = error?.message
        if (typeof message === 'string' && message.trim()) {
          const code = error?.code ?? error?.type
          errorDetails = {
            code: typeof code === 'string' && code.trim() ? code : 'upstream_response_failed',
            message,
          }
        }
      }
    } else {
      errorDetails = extractUpstreamError(sseText, upstream.status)
      if (provider.bufferJsonResponse) usage = { ...bufferResponse(sseText, meta).usage, usageSource: bufferedUsageSource(sseText, false, observe) }
    }
    const recorded = await recordUsage({
      apiKeyId: meta.apiKeyId,
      userId: meta.userId,
      accountId: meta.accountId,
      provider: meta.provider,
      model: meta.model,
      multiplier: meta.multiplier,
      billTo: meta.billTo,
      subscriptionId: meta.subscriptionId, subscriptionQuotaMode: meta.subscriptionQuotaMode,
      usage: withReportedTier(usage, meta),
      status: convertedStatus ?? (upstream.ok ? 'success' : 'error'),
      upstreamModel: audit.upstreamModel,
      modelMismatch: audit.upstreamModel != null && !upstreamModelsMatchForAudit(meta.model, audit.upstreamModel),
      errorCode: errorDetails?.code ?? (convertedStatus ? 'upstream_response_failed' : null),
      errorMessage: errorDetails ? redactUpstreamError(errorDetails.message) : null,
      upstreamStatus: upstream.status,
      attemptCount: meta.attemptCount,
      upstreamRequestId: meta.upstreamRequestId,
      reasoningEffort: meta.reasoningEffort,
      requestStartedAt: meta.startedAt,
      latencyMs: Date.now() - meta.startedAt,
      requestInput: meta.requestInput,
      sessionKeyHash: meta.sessionKeyHash,
      sessionSource: meta.sessionSource,
    })
    if (!recorded && upstream.ok && meta.userId) {
      await reply.code(503).send({ error: 'usage billing failed; response withheld' })
      return
    }
    await reply
      .code(convertedHttpStatus ?? upstream.status)
      .header('content-type', responseContentType)
      .send(responseText)
    return
  }

  let text = bufferedText
  let usage: UsageData = { ...emptyUsage(), usageSource: 'missing' }
  let upstreamModel: string | null = null
  let semanticFailure = false
  let convertedFailure: ReturnType<typeof streamFailureDetails> = null
  const responseParser = provider.createStreamParser()
  try {
    const rawJson: unknown = JSON.parse(text)
    let json = rawJson
    upstreamModel = meta.compactUpstreamModel !== undefined ? meta.compactUpstreamModel : extractDeclaredModel(json)
    if (provider.transformEventData) {
      json = provider.transformEventData(json, meta)
      text = JSON.stringify(json)
    }
    if (provider.responsesProtocol || provider.bufferedResponsesProtocol) {
      const normalized = provider.responsesProtocol
        ? createResponsesFieldNormalizer({ restoreInstructions: !!meta.restoreInstructions, instructions: meta.clientInstructions }).json(json, !upstream.ok)
        : publicResponsesPayload(json, undefined, !upstream.ok)
      if (normalized !== json) text = JSON.stringify(normalized)
      json = normalized
    }
    const usageBody = provider.parseStreamEventsFrom === 'upstream' ? rawJson : json
    usage = { ...provider.parseJsonUsage(usageBody), usageSource: jsonUsageSource(usageBody) }
    responseParser.feed(json)
    if (provider.id === 'antigravity' && jsonRecord(json)?.error) {
      semanticFailure = true
      convertedFailure = streamFailureDetails(json)
    }
    if (provider.responsesProtocol) {
      const object = parseResponseObject(text)
      semanticFailure = object?.status === 'failed' || object?.status === 'incomplete'
    }
  } catch {
    // Error responses aren't valid JSON — leave usage empty.
  }
  if (upstream.ok && responseParser.failure) {
    convertedFailure = responseParser.failure()
    semanticFailure = !!convertedFailure
  }
  const errorDetails = convertedFailure ?? (semanticFailure
    ? { code: 'upstream_response_failed', message: 'Upstream returned an unsuccessful Responses result.' }
    : upstream.ok ? null : extractUpstreamError(text, upstream.status))
  const recorded = await recordUsage({
    apiKeyId: meta.apiKeyId,
    userId: meta.userId,
    accountId: meta.accountId,
    provider: meta.provider,
    model: meta.model,
    multiplier: meta.multiplier,
    billTo: meta.billTo,
    subscriptionId: meta.subscriptionId, subscriptionQuotaMode: meta.subscriptionQuotaMode,
    usage: withReportedTier(usage, meta),
    status: upstream.ok && !semanticFailure ? 'success' : 'error',
    errorCode: errorDetails?.code ?? null,
    errorMessage: errorDetails ? redactUpstreamError(errorDetails.message) : null,
    upstreamStatus: upstream.status,
    attemptCount: meta.attemptCount,
    upstreamRequestId: meta.upstreamRequestId,
    reasoningEffort: meta.reasoningEffort,
    requestStartedAt: meta.startedAt,
    upstreamModel,
    modelMismatch: upstreamModel != null && !upstreamModelsMatchForAudit(meta.model, upstreamModel),
    latencyMs: Date.now() - meta.startedAt,
    requestInput: meta.requestInput,
    sessionKeyHash: meta.sessionKeyHash,
    sessionSource: meta.sessionSource,
  })
  if (!recorded && upstream.ok && meta.userId) {
    await reply.code(503).send({ error: 'usage billing failed; response withheld' })
    return
  }
  await reply
    .code(provider.id === 'antigravity' && provider.bufferSseResponse && semanticFailure ? 502 : upstream.status)
    .header('content-type', contentType)
    .send(text)
}

function extractDeclaredModel(value: unknown): string | null {
  const root = jsonRecord(value)
  if (!root) return null
  const nested = jsonRecord(root.type === 'message_start' ? root.message : root.response)
  // Only inspect protocol envelopes. A name in tool arguments or generated
  // content is not evidence of which model served the request.
  for (const model of [root.model, root.modelVersion, root.model_version, nested?.model, nested?.modelVersion, nested?.model_version]) {
    if (typeof model === 'string' && model.trim()) return model.trim()
  }
  return null
}

interface ModelAuditState {
  upstreamModel: string | null
}

function noteDeclaredModel(value: unknown, state?: ModelAuditState): void {
  if (!state || state.upstreamModel) return
  state.upstreamModel = extractDeclaredModel(value)
}

function summarizeRequestInput(body: Record<string, unknown>): string | null {
  const sanitized = sanitizeRequestValue(body)
  const text = typeof sanitized === 'string' ? sanitized : JSON.stringify(sanitized, null, 2)
  if (!text || text === '{}') return null
  return text.length > 12_000 ? `${text.slice(0, 12_000)}\n...[truncated]` : text
}

function sanitizeRequestValue(value: unknown): unknown {
  if (isRawJSON(value)) return value
  if (Array.isArray(value)) return value.map(sanitizeRequestValue)
  if (!value || typeof value !== 'object') return value
  if ((value as { type?: unknown }).type === 'input_audio') return { type: 'input_audio', data: '[redacted]' }

  const out: Record<string, unknown> = {}
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const lower = key.toLowerCase()
    if (
      lower === 'reasoning_details' || lower === 'encrypted_content' ||
      lower.includes('token') ||
      lower.includes('secret') ||
      lower.includes('password') ||
      lower.includes('authorization') ||
      lower === 'key' ||
      lower === 'api_key'
    ) {
      out[key] = '[redacted]'
      continue
    }
    out[key] = sanitizeRequestValue(child)
  }
  return out
}

/**
 * Passthrough mode: parses each event for usage without rewriting, and records
 * any Responses-API terminal event (and its success/failure kind) into `state`.
 */
function feedSseBlock(
  block: string,
  parser: { feed(event: unknown): void },
  state: ResponsesStreamState,
  modelAudit?: ModelAuditState,
): unknown {
  const dataLines: string[] = []
  for (const line of block.split('\n')) {
    const trimmed = line.trimStart()
    if (!trimmed.startsWith('data:')) continue
    dataLines.push(trimmed.slice(5).trimStart())
  }
  const payload = dataLines.join('\n').trim()
  if (!payload || payload === '[DONE]') return
  try {
    const parsed = withResponsesFrameType(JSON.parse(payload), block)
    noteDeclaredModel(parsed, modelAudit)
    parser.feed(parsed)
    noteResponsesTerminal(parsed, state)
    return jsonRecord(parsed)?.type
  } catch {
    // Ignore non-JSON data blocks.
  }
}

/**
 * Stateful transform mode: parses each upstream `data:` JSON event, feeds it
 * to the stream transform, and writes each emitted event as its own SSE
 * frame. Non-data lines and `[DONE]` are dropped (the downstream protocol
 * has its own completion signal). Terminal events are recorded into `state`.
 */
async function emitFromStreamTransform(
  raw: ServerResponse | null,
  block: string,
  xform: StreamTransform,
  parser: { feed(event: unknown): void },
  parseUpstream: boolean,
  onEmit: (() => void) | undefined,
  state: ResponsesStreamState,
  modelAudit?: ModelAuditState,
  mapEvent?: (event: unknown) => unknown,
): Promise<boolean> {
  const dataLines: string[] = []
  for (const line of block.split('\n')) {
    const trimmed = line.trimStart()
    if (!trimmed.startsWith('data:')) continue
    dataLines.push(trimmed.slice(5).trimStart())
  }
  const payload = dataLines.join('\n').trim()
  if (!payload || payload === '[DONE]') return true
  let parsed: unknown
  try {
    parsed = withResponsesFrameType(JSON.parse(payload), block)
  } catch {
    return true
  }
  if (mapEvent) parsed = mapEvent(parsed)
  noteDeclaredModel(parsed, modelAudit)
  if (parseUpstream) noteResponsesTerminal(parsed, state)
  if (parseUpstream) parser.feed(parsed)
  let wrote = true
  for (const event of xform.transform(parsed)) {
    if (!parseUpstream && event !== '[DONE]') parser.feed(event)
    noteResponsesTerminal(event, state)
    onEmit?.()
    if (!await writeSseData(raw, event)) { wrote = false; break }
  }
  return wrote
}

async function writeSseData(raw: ServerResponse | null, event: unknown): Promise<boolean> {
  if (!raw) return true
  if (event === '[DONE]') {
    return writeStreamChunk(raw, 'data: [DONE]\n\n', upstreamSignal())
  }
  if (
    event &&
    typeof event === 'object' &&
    (event as { __modelBridgeSseEvent?: unknown }).__modelBridgeSseEvent === true
  ) {
    const named = event as { event?: unknown; data?: unknown }
    const prefix = typeof named.event === 'string' && named.event.trim() ? `event: ${named.event.trim()}\n` : ''
    return writeStreamChunk(raw, `${prefix}data: ${JSON.stringify(named.data)}\n\n`, upstreamSignal())
  }
  return writeStreamChunk(raw, `data: ${JSON.stringify(event)}\n\n`, upstreamSignal())
}

/** Transform mode: parses each event, applies transform, re-emits SSE. */
async function rewriteAndEmit(
  raw: ServerResponse | null,
  block: string,
  transform: (data: unknown) => unknown,
  parser: { feed(event: unknown): void },
  onEmit?: () => void,
  modelAudit?: ModelAuditState,
): Promise<boolean> {
  if (!block.trim()) return true
  const out: string[] = []
  for (const line of block.split('\n')) {
    const trimmed = line.trimStart()
    if (!trimmed.startsWith('data:')) {
      out.push(line) // event:, id:, retry:, … unchanged
      continue
    }
    const payload = trimmed.slice(5).trim()
    if (!payload || payload === '[DONE]') {
      out.push(line)
      continue
    }
    try {
      const parsed = JSON.parse(payload)
      noteDeclaredModel(parsed, modelAudit)
      const transformed = transform(parsed)
      parser.feed(transformed)
      out.push(`data: ${JSON.stringify(transformed)}`)
    } catch {
      out.push(line) // keep the original if we can't parse
    }
  }
  if (out.length > 0) onEmit?.()
  if (!raw) return true
  return writeStreamChunk(raw, out.join('\n') + '\n\n', upstreamSignal())
}

function enforceGroupModel(model: string, request: FastifyRequest, reply: FastifyReply): boolean {
  if (isGroupModelAllowed(model, request.apiKey?.groupAllowedModels)) return true
  void reply.code(404).send({ error: {
    type: 'invalid_request_error', code: 'model_not_allowed',
    message: 'This account group does not allow the requested model.',
  } })
  return false
}


function parseGeminiRoute(request: FastifyRequest): ParsedRoute {
  const wild = (request.params as { '*'?: string })['*'] ?? ''
  const colon = wild.lastIndexOf(':')
  const model = colon >= 0 ? wild.slice(0, colon) : wild
  const action = colon >= 0 ? wild.slice(colon + 1) : 'generateContent'
  if (!model || model.length > 200 || !['generateContent', 'streamGenerateContent', 'countTokens'].includes(action)) {
    throw Object.assign(new Error('Unsupported Gemini model or action'), { statusCode: 400 })
  }
  return { model, action }
}

function geminiGatewayProvider(request: FastifyRequest): 'gemini' | 'sub2api' | 'antigravity' {
  if (request.url.startsWith('/api/antigravity/')) return 'antigravity'
  if (!request.url.startsWith('/api/') && request.apiKey?.allowedProviders?.length === 1 && request.apiKey.allowedProviders[0] === 'antigravity') return 'antigravity'
  if (request.url.startsWith('/api/sub2api/')) return 'sub2api'
  if (!request.url.startsWith('/api/gemini/') && request.apiKey?.allowedProviders?.length === 1
    && request.apiKey.allowedProviders[0] === 'sub2api') return 'sub2api'
  return 'gemini'
}

async function readErrorTextForLocation(response: Response): Promise<string> {
  return response.status === 400 || response.status === 403 ? readErrorText(response) : ''
}


function validateAntigravityModel(model: string): string {
  const normalized = model.trim().replace(/^models\//, '')
  if (!/^(gemini|claude)-[a-z\d._-]+$/i.test(normalized)) throw new AntigravityRequestError('Antigravity requires an explicit Gemini or Claude model name')
  return normalized
}

/** A buffered Antigravity transcript with no content is retried like an empty stream. */
async function classifyAntigravityBufferedFailure(text: string): Promise<UpstreamFailure | null> {
  const reason = antigravityEmptyTranscriptReason(sseDataEvents(text))
  return reason ? { penalty: null, retryable: true, transientResponse: true } : null
}

/** Chat adapters answer a legacy `functions` caller with `function_call` instead of `tool_calls`. */
function legacyChatBuffered<R extends { body: unknown }>(result: R, meta: RelayMeta): R {
  return meta.legacyFunctionCall ? { ...result, body: legacyFunctionCallCompletion(result.body) } : result
}

function legacyChatStream(transform: StreamTransform, meta: RelayMeta): StreamTransform {
  return meta.legacyFunctionCall ? legacyFunctionCallStream(transform) : transform
}

/** A buffered OpenAI transcript ending in an empty completion is retried like the stream path. */
async function classifyOpenAIChatBufferedFailure(text: string, model: string, headers: Headers): Promise<UpstreamFailure | null> {
  const reason = responsesSseEmptyCompletionReason(text, openAIResponsesStreamStartVerdict)
  if (reason) return { penalty: null, retryable: true, transientResponse: true, reasoningOnly: reason === 'reasoning_only' }
  return classifyBufferedResponsesFailure('openai', text, model, headers)
}

function callAntigravity(token: string, body: Record<string, unknown>, ctx: UpstreamContext): Promise<Response> {
  const project = (ctx.account.metadata as { project?: unknown } | null)?.project
  if (typeof project !== 'string' || !project) throw new Error('Antigravity account is missing project metadata; refresh its quota or authorize again')
  const models = (ctx.account.metadata as { antigravityModels?: unknown } | null)?.antigravityModels
  return relayAntigravity(token, body, { apiKeyId: ctx.apiKeyId, accountId: ctx.account.id, model: ctx.model, project, action: ctx.action,
    sessionKeyHash: ctx.sessionKeyHash, models, thinkingLevel: ctx.thinkingLevel,
    thinkingExplicit: ctx.thinkingExplicit, preserveModel: ctx.preserveModel })
}


async function modelDiscoveryKey(request: FastifyRequest, provider?: ProviderId) {
  const key = request.apiKey!
  const providers = provider ? [provider] : key.allowedProviders ?? ['claude', 'openai', 'gemini', 'antigravity', 'deepseek', 'xiaomi', 'qwen', 'zhipu', 'kimi', 'minimax', 'grok', 'sub2api']
  const catalog = await cachedAccountCatalogs(key.accountGroupId, providers)
  if (providers.includes('antigravity')) {
    const models = await cachedAntigravityModels(key.accountGroupId)
    if (models != null) catalog.providerModels.antigravity = models
  }
  return { ...key, ...catalog }
}

function sendAntigravityInputTokens(request: FastifyRequest, reply: FastifyReply): void {
  const key = request.apiKey!
  if (!isProviderAllowed('antigravity', key)) { void reply.code(403).send({ error: 'this API key may not use antigravity' }); return }
  const body = (request.body ?? {}) as Record<string, unknown>
  const requested = typeof body.model === 'string' ? body.model : ''
  const model = validateAntigravityModel(mapRequestedModel(requested, key.modelMappings))
  if (!enforceGroupModel(requested, request, reply)) return
  if (!isAnyAllowedModel([requested, model], key.allowedModels)) { void reply.code(403).send({ error: 'this API key may not use the requested model' }); return }
  if (!Array.isArray(body.messages)) { void reply.code(400).send({ error: 'messages must be an array' }); return }
  void reply.header('x-model-bridge-token-estimate', 'approximate').send({
    input_tokens: estimateResponsesInputTokens({ messages: body.messages, system: body.system, tools: body.tools }),
  })
}
