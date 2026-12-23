/**
 * Static model catalog for the Model Plaza (模型广场).
 *
 * Frontend-only display data — it does NOT drive relaying. Model ids, tiers
 * and prices mirror src/providers/modelDiscovery.ts and src/usage/pricing.ts
 * so the plaza stays consistent with what the relay actually exposes and
 * bills. When a backend `/models` catalog endpoint lands, swap `MODEL_CATALOG`
 * for a fetch that returns the same `PlazaModel` shape.
 */

export type ProviderId = 'claude' | 'openai' | 'gemini' | 'deepseek' | 'xiaomi' | 'zhipu' | 'qwen' | 'kimi' | 'minimax' | 'grok'

export interface ProviderMeta {
  id: ProviderId
  /** Short label shown on cards (the upstream vendor brand). */
  label: string
  /** 1–2 letter mark for the logo chip. */
  initials: string
  /** Tailwind classes for the logo chip background/text. */
  chipClass: string
}

export interface CategoryMeta {
  key: string
  label: string
}

export interface PlazaModel {
  audioInput?: boolean
  video?: boolean
  imageRequestPrice?: number
  videoSecond480Price?: number
  videoSecond768Price?: number
  videoSecond1080Price?: number
  image?: boolean
  imageInputPrice?: number
  imageOutputPrice?: number
  imageCacheReadPrice?: number
  /** Model id used when calling the relay (body.model). */
  id: string
  /** Human-friendly display name. */
  name: string
  /** Model manufacturer, independent of the channel serving the request. */
  provider: ProviderId
  /** Public supply channel for the platform's listed media inventory. */
  channel?: 'modelbridge'
  /** Category keys this model belongs to (see CATEGORIES). */
  categories: string[]
  /** Capability chips shown on the card. */
  tags: string[]
  description: string
  /** Context window, display string (e.g. "200K"). */
  context: string
  /** USD list price per 1M tokens. */
  inputPrice: number
  outputPrice: number
  cacheReadPrice?: number
  priceChange?: ModelPriceChange
  priceSchedule?: ModelPriceSchedule
  /** Later schedules, applied at their effective instant. */
  priceSchedules?: ModelPriceSchedule[]
  /** Optional highlight badge. */
  badge?: 'new' | 'recommended'
}

export interface ModelTokenPrice {
  imageRequestPrice?: number
  videoSecond480Price?: number
  videoSecond768Price?: number
  videoSecond1080Price?: number
  imageInputPrice?: number
  imageOutputPrice?: number
  imageCacheReadPrice?: number
  inputPrice: number
  outputPrice: number
  cacheReadPrice?: number
}

export interface ModelPriceChange {
  effectiveAt: number
  price: ModelTokenPrice
}

export interface ModelPriceSchedule {
  effectiveAt: number
  peakUtcHours: ReadonlyArray<readonly [number, number]>
  /** When true, Saturday/Sunday in Beijing are always off-peak. */
  weekendBeijingOffPeak?: boolean
  offPeak: ModelTokenPrice
  peak: ModelTokenPrice
}

export interface ResolvedModelPrice extends ModelTokenPrice {
  period: 'off-peak' | 'peak' | null
}

export function resolveModelPrice(model: PlazaModel, atMs = Date.now()): ResolvedModelPrice {
  if (model.priceChange && atMs >= model.priceChange.effectiveAt) {
    return { ...model.priceChange.price, period: null }
  }
  let schedule = model.priceSchedule
  for (const candidate of model.priceSchedules ?? []) {
    if (atMs >= candidate.effectiveAt && (!schedule || candidate.effectiveAt >= schedule.effectiveAt)) {
      schedule = candidate
    }
  }
  if (!schedule || atMs < schedule.effectiveAt) {
    return {
      inputPrice: model.inputPrice,
      outputPrice: model.outputPrice,
      cacheReadPrice: model.cacheReadPrice,
      imageInputPrice: model.imageInputPrice,
      imageOutputPrice: model.imageOutputPrice,
      imageCacheReadPrice: model.imageCacheReadPrice,
      imageRequestPrice: model.imageRequestPrice,
      videoSecond480Price: model.videoSecond480Price,
      videoSecond768Price: model.videoSecond768Price,
      videoSecond1080Price: model.videoSecond1080Price,
      period: null
    }
  }

  if (schedule.weekendBeijingOffPeak) {
    const beijingDay = new Date(atMs + 8 * 60 * 60_000).getUTCDay()
    if (beijingDay === 0 || beijingDay === 6) {
      return { ...schedule.offPeak, period: 'off-peak' }
    }
  }
  const hour = new Date(atMs).getUTCHours()
  const period = schedule.peakUtcHours.some(([start, end]) => hour >= start && hour < end) ? 'peak' : 'off-peak'
  return { ...schedule[period === 'peak' ? 'peak' : 'offPeak'], period }
}

export const PROVIDERS: Record<ProviderId, ProviderMeta> = {
  claude: {
    id: 'claude',
    label: 'Anthropic',
    initials: 'A',
    chipClass: 'bg-orange-100 text-orange-600 dark:bg-orange-500/15 dark:text-orange-300'
  },
  openai: {
    id: 'openai',
    label: 'OpenAI',
    initials: 'AI',
    chipClass: 'bg-emerald-100 text-emerald-600 dark:bg-emerald-500/15 dark:text-emerald-300'
  },
  gemini: {
    id: 'gemini',
    label: 'Google',
    initials: 'G',
    chipClass: 'bg-blue-100 text-blue-600 dark:bg-blue-500/15 dark:text-blue-300'
  },
  deepseek: {
    id: 'deepseek',
    label: 'DeepSeek',
    initials: 'DS',
    chipClass: 'bg-indigo-100 text-indigo-600 dark:bg-indigo-500/15 dark:text-indigo-300'
  },
  xiaomi: {
    id: 'xiaomi',
    label: '小米 MiMo',
    initials: 'Mi',
    chipClass: 'bg-amber-100 text-amber-600 dark:bg-amber-500/15 dark:text-amber-300'
  },
  zhipu: {
    id: 'zhipu',
    label: '智谱 GLM',
    initials: '智',
    chipClass: 'bg-violet-100 text-violet-600 dark:bg-violet-500/15 dark:text-violet-300'
  },
  qwen: {
    id: 'qwen',
    label: '通义 Qwen',
    initials: '通',
    chipClass: 'bg-cyan-100 text-cyan-600 dark:bg-cyan-500/15 dark:text-cyan-300'
  },
  minimax: {
    id: 'minimax',
    label: 'MiniMax',
    initials: 'M',
    chipClass: 'bg-rose-100 text-rose-600 dark:bg-rose-500/15 dark:text-rose-300'
  },
  kimi: {
    id: 'kimi',
    label: 'Kimi 月之暗面',
    initials: 'K',
    chipClass: 'bg-slate-200 text-slate-700 dark:bg-slate-500/15 dark:text-slate-200'
  },
  grok: {
    id: 'grok',
    label: 'xAI Grok',
    initials: 'X',
    chipClass: 'bg-neutral-200 text-neutral-800 dark:bg-neutral-500/15 dark:text-neutral-200'
  }
}

/** Capability categories used by the top filter. "all" is rendered separately. */
export const CATEGORIES: CategoryMeta[] = [
  { key: 'chat', label: '对话生成' },
  { key: 'reasoning', label: '深度推理' },
  { key: 'code', label: '代码开发' },
  { key: 'multimodal', label: '多模态' },
  { key: 'image', label: '图像生成' },
  { key: 'video', label: '视频生成' },
  { key: 'lightweight', label: '轻量高速' }
]

const DEEPSEEK_SCHEDULE_EFFECTIVE_AT = Date.parse('2026-08-23T00:00:00+08:00')
const DEEPSEEK_V41_FLASH_EFFECTIVE_AT = Date.parse('2026-09-10T12:00:00+08:00')
const DEEPSEEK_V41_FLASH_OFF_PEAK: ModelTokenPrice = {
  inputPrice: 0.15,
  outputPrice: 0.6,
  cacheReadPrice: 0.003
}
const DEEPSEEK_V41_FLASH_PEAK: ModelTokenPrice = {
  inputPrice: 0.3,
  outputPrice: 1.2,
  cacheReadPrice: 0.006
}
const GEMINI_FRONTIER_FLASH_STANDARD_AT = Date.parse('2027-01-01T00:00:00Z')
const GEMINI_FRONTIER_FLASH_STANDARD: ModelTokenPrice = {
  inputPrice: 1.5,
  outputPrice: 7.5,
  cacheReadPrice: 0.15
}
const DEEPSEEK_PEAK_WINDOWS_UTC: ReadonlyArray<readonly [number, number]> = [
  [1, 4],
  [6, 10]
]

function deepseekPriceSchedule(offPeak: ModelTokenPrice, peak: ModelTokenPrice, effectiveAt = DEEPSEEK_SCHEDULE_EFFECTIVE_AT): ModelPriceSchedule {
  return {
    effectiveAt,
    peakUtcHours: DEEPSEEK_PEAK_WINDOWS_UTC,
    weekendBeijingOffPeak: true,
    offPeak,
    peak
  }
}

export const MODEL_CATALOG: PlazaModel[] = ([
  ...(['flare', 'sunburst'] as const).map(variant => ({
    id: `gpt-image-2.6-${variant}`, name: `GPT Image 2.6 ${variant === 'flare' ? 'Flare' : 'Sunburst'}`,
    provider: 'openai' as const, image: true, categories: ['image', 'multimodal'],
    tags: ['图像生成 / 编辑', 'SVG / GIF', '复杂度调节'],
    description: variant === 'flare' ? '面向快速生成与迭代，支持标记引导编辑及 SVG、GIF 输出。按上游实际 Token 用量计费。'
      : '面向精细构图与编辑，支持标记引导编辑及 SVG、GIF 输出。按上游实际 Token 用量计费。',
    context: '1K–4K', inputPrice: 5, outputPrice: 0, cacheReadPrice: 1.25,
    imageInputPrice: 8, imageCacheReadPrice: 2, imageOutputPrice: 30, badge: 'new' as const,
  })),
  ...Object.entries({ 'gpt-image-2': 0.0042, 'gpt-image-2-vip': 0.014, 'gpt-image-2.5': 0.0042, 'gpt-image-2.6': 0.0042,
    'gpt-image-2.5-flare': 0.014, 'gpt-image-2.5-sunburst': 0.0168 }).map(([id, imageRequestPrice]): PlazaModel => ({
      id, name: id.replace('gpt-image-', 'GPT Image ').replaceAll('-', ' '), provider: 'openai', channel: 'modelbridge', image: true, categories: ['image', 'multimodal'],
      tags: ['图像生成', '生成 / 编辑', ...(id === 'gpt-image-2.6' ? ['GIF'] : [])],
      description: id === 'gpt-image-2.6' ? 'GPT Image 2.6 图片生成和编辑，支持 1K 与 GIF、图片接口及异步任务。成功后按次计费。'
        : 'GPT 图片生成和编辑，支持图片接口及异步任务。成功后按次计费。',
      context: ['gpt-image-2', 'gpt-image-2.5', 'gpt-image-2.6'].includes(id) ? '1K' : '1K–4K',
      inputPrice: 0, outputPrice: 0, imageRequestPrice,
    })),
  { id: 'minimax-h3', name: 'MiniMax H3', provider: 'minimax', channel: 'modelbridge', video: true,
    categories: ['video', 'multimodal'], tags: ['文生视频', '参考图 / 音频', '异步生成'],
    description: '支持 480p / 768p / 1080p，1–15 秒；1080p 最多 10 秒。支持最多 9 张参考图和 3 段参考音频，成功后按分辨率和时长计费。',
    context: '1–15 秒', inputPrice: 0, outputPrice: 0,
    videoSecond480Price: 0.007, videoSecond768Price: 0.0098, videoSecond1080Price: 0.021, badge: 'new' },
  // --- Anthropic / Claude --------------------------------------------------
  {
    id: 'claude-opus-5-6', name: 'Claude Opus 5.6', provider: 'claude',
    categories: ['chat', 'reasoning', 'code', 'multimodal'],
    tags: ['长程 Agent', '自适应思考', 'Fast'],
    description: '适合长时间编码和多步知识工作，支持五档推理强度，默认 medium。Fast 模式按标准价的 2 倍计费。',
    context: '1M', inputPrice: 4, outputPrice: 20, cacheReadPrice: 0.2, badge: 'new'
  },
  {
    id: 'claude-sonnet-5-6', name: 'Claude Sonnet 5.6', provider: 'claude',
    categories: ['chat', 'reasoning', 'code', 'multimodal'],
    tags: ['自适应思考', '视觉', '工具调用'],
    description: '适合日常编码、文档理解和交互式工具调用。支持 low 到 max 五档推理强度，默认 medium。',
    context: '1M', inputPrice: 2, outputPrice: 10, cacheReadPrice: 0.1, badge: 'new'
  },
  {
    id: 'claude-fable-5-2',
    name: 'Claude Fable 5.2',
    provider: 'claude',
    categories: ['chat', 'reasoning', 'code', 'multimodal'],
    tags: ['长程 Agent', '自适应思考', '视觉'],
    description: '面向复杂编码、知识工作和多阶段研究，支持 100 万 Token 上下文和最多 128K Token 输出。',
    context: '1M',
    inputPrice: 8,
    outputPrice: 40,
    cacheReadPrice: 0.2,
    badge: 'new'
  },
  {
    id: 'claude-fable-5-1',
    name: 'Claude Fable 5.1',
    provider: 'claude',
    categories: ['chat', 'reasoning', 'code', 'multimodal'],
    tags: ['最强能力', '长程 Agent', '科研'],
    description: '面向长时间自主编码、复杂知识工作与多阶段研究任务。',
    context: '1M',
    inputPrice: 10,
    outputPrice: 50,
    cacheReadPrice: 0.25
  },
  {
    id: 'claude-opus-5-5',
    name: 'Claude Opus 5.5',
    provider: 'claude',
    categories: ['chat', 'reasoning', 'code'],
    tags: ['长程 Agent', '代码迁移', '提示词缓存'],
    description: '首款 Claude 5.5 家族模型，能力接近 Fable 5.1 而成本显著更低；缓存读取仅 $0.20/百万，适合长程 Agent 与整库迁移类任务。',
    context: '1M',
    inputPrice: 4,
    outputPrice: 20,
    cacheReadPrice: 0.2,
    badge: 'new'
  },
  {
    id: 'claude-opus-5',
    name: 'Claude Opus 5',
    provider: 'claude',
    categories: ['chat', 'reasoning', 'code'],
    tags: ['旗舰', '复杂推理', 'Agent'],
    description: 'Anthropic 上一代 Opus 旗舰，擅长复杂 Agent 编码与企业级任务；如需更低成本可换 Opus 5.5。',
    context: '1M',
    inputPrice: 5,
    outputPrice: 25
  },
  {
    id: 'claude-opus-4-8',
    name: 'Claude Opus 4.8',
    provider: 'claude',
    categories: ['chat', 'reasoning', 'code'],
    tags: ['稳定', '复杂推理', '长文本'],
    description: 'Anthropic 上一代旗舰模型，擅长复杂推理、长上下文理解与高质量代码生成。',
    context: '1M',
    inputPrice: 5,
    outputPrice: 25
  },
  {
    id: 'claude-sonnet-5-5',
    name: 'Claude Sonnet 5.5',
    provider: 'claude',
    categories: ['chat', 'code', 'reasoning'],
    tags: ['均衡', '更快输出', 'Agent'],
    description: 'Sonnet 5 的继任者，价格不变、输出更快；默认开启自适应思考，不支持自定义采样参数与强制工具调用。',
    context: '1M',
    inputPrice: 2,
    outputPrice: 10,
    cacheReadPrice: 0.2,
    badge: 'new'
  },
  {
    id: 'claude-sonnet-5',
    name: 'Claude Sonnet 5',
    provider: 'claude',
    categories: ['chat', 'code', 'reasoning'],
    tags: ['均衡', '高性价比', '代码'],
    description: '性能与成本平衡的主力模型，编码与 Agent 表现接近 Opus，日常对话与中等推理的首选。',
    context: '1M',
    inputPrice: 2,
    outputPrice: 10,
    cacheReadPrice: 0.2,
    badge: 'new'
  },
  {
    id: 'claude-haiku-5-5',
    name: 'Claude Haiku 5.5',
    provider: 'claude',
    categories: ['chat', 'lightweight', 'reasoning'],
    tags: ['低延迟', '低成本', '自适应思考'],
    description: '支持 1M 上下文与自适应思考的轻量模型；输入超过 100K 时，输入、输出及缓存单价均为基础价的 5 倍。',
    context: '1M',
    inputPrice: 0.1,
    outputPrice: 0.5,
    cacheReadPrice: 0.01,
    badge: 'new'
  },
  {
    id: 'claude-haiku-4-5',
    name: 'Claude Haiku 4.5',
    provider: 'claude',
    categories: ['chat', 'lightweight'],
    tags: ['轻量', '低延迟', '低成本'],
    description: '轻量高速模型，适合高并发、低延迟与成本敏感的对话场景。',
    context: '200K',
    inputPrice: 1,
    outputPrice: 5
  },
  {
    id: 'claude-fable-5',
    name: 'Claude Fable 5',
    provider: 'claude',
    categories: ['chat', 'reasoning'],
    tags: ['Mythos 级', '创意写作'],
    description: 'Anthropic 最强模型，长文创作、叙事推理与超长程 Agent 能力突出。',
    context: '1M',
    inputPrice: 10,
    outputPrice: 50,
    cacheReadPrice: 1
  },

  // --- OpenAI --------------------------------------------------------------
  {
    id: 'gpt-6.3-astra',
    name: 'GPT-6.3 Astra',
    provider: 'openai',
    categories: ['chat', 'reasoning', 'code', 'multimodal'],
    tags: ['视觉', '音频输入', 'Fast'],
    description: '适合复杂编程、设计评审和研究。可以结合录音、图片与文字回答问题，推理强度从 low 到 max。',
    context: '1.05M',
    audioInput: true,
    inputPrice: 8,
    outputPrice: 40,
    cacheReadPrice: 0.4,
    badge: 'new'
  },
  {
    id: 'gpt-6.2-astra',
    name: 'GPT-6.2 Astra',
    provider: 'openai',
    categories: ['chat', 'reasoning', 'code', 'multimodal'],
    tags: ['深度推理', 'Agent', 'Ultrafast'],
    description: '面向高难度工程、科研与多步 Agent 任务，支持 Ultrafast 极速档。',
    context: '1.05M',
    inputPrice: 8,
    outputPrice: 40,
    cacheReadPrice: 0.4
  },
  {
    id: 'gpt-6.2-sol',
    name: 'GPT-6.2 Sol',
    provider: 'openai',
    categories: ['chat', 'reasoning', 'code', 'multimodal'],
    tags: ['主力旗舰', '高性价比', 'Agent'],
    description: 'GPT-6.1 Sol 的新一代升级版，推理与编程效率进一步提升，维持 $2 / $10 与 $0.10 缓存读取定价；原生订阅账号免收 272K 长上下文附加费。',
    context: '1.05M',
    inputPrice: 2,
    outputPrice: 10,
    cacheReadPrice: 0.1,
    badge: 'recommended'
  },
  {
    id: 'gpt-6.1-terra', name: 'GPT-6.1 Terra', provider: 'openai', categories: ['chat', 'reasoning', 'multimodal'], tags: ['视觉', '工具调用', '1M 上下文'], description: '高效视觉推理与计算机操作模型。', context: '1.05M', inputPrice: 1, outputPrice: 5, cacheReadPrice: 0.05,
  },
  {
    id: 'gpt-6.1-sol',
    name: 'GPT-6.1 Sol',
    provider: 'openai',
    categories: ['chat', 'reasoning', 'multimodal'],
    tags: ['旗舰', '缓存减半', 'Agent'],
    description: 'GPT-6 Sol 的升级版，缓存读取为 $0.10/百万，推理强度支持 low 到 max。本平台原生 OpenAI 订阅账号不收长上下文附加费；第三方 API 上游仍按其价卡执行。',
    context: '1.05M',
    inputPrice: 2,
    outputPrice: 10,
    cacheReadPrice: 0.1
  },
  {
    id: 'gpt-6-astra',
    name: 'GPT-6 Astra',
    provider: 'openai',
    categories: ['chat', 'reasoning', 'multimodal'],
    tags: ['推理', 'Agent', '图像理解'],
    description: '面向复杂推理与端到端任务；实际可用性取决于上游账号。输入超过 272K 时整次请求采用长上下文费率。',
    context: '1.05M',
    inputPrice: 10,
    outputPrice: 50,
    cacheReadPrice: 1,
    badge: 'new'
  },
  {
    id: 'gpt-6-sol',
    name: 'GPT-6 Sol',
    provider: 'openai',
    categories: ['chat', 'reasoning', 'multimodal'],
    tags: ['旗舰', '成本腰斩', 'Agent'],
    description: 'GPT-5.6 Sol 的继任者，能力持平而单价降到约一半；缓存读取按输入价的 10% 计费，适合长程 Agent 与编码任务。输入超过 272K 时整次请求采用长上下文费率。',
    context: '1.05M',
    inputPrice: 2,
    outputPrice: 10,
    cacheReadPrice: 0.2,
    badge: 'new'
  },
  {
    id: 'gpt-6-luna',
    name: 'GPT-6 Luna',
    provider: 'openai',
    categories: ['chat', 'lightweight'],
    tags: ['轻量', '极低成本', '高并发'],
    description: 'GPT-5.6 Luna 的继任者，单价降到约十分之一，是目前最低成本的 GPT 档位；适合大批量、延迟敏感的场景。缓存读取仅 $0.01/百万。',
    context: '256K',
    inputPrice: 0.1,
    outputPrice: 0.5,
    cacheReadPrice: 0.01,
    badge: 'new'
  },
  {
    id: 'gpt-5.6-sol',
    name: 'GPT-5.6 Sol',
    provider: 'openai',
    categories: ['chat', 'reasoning', 'multimodal'],
    tags: ['推理', 'Agent'],
    description: 'GPT-5.6 家族旗舰，定价对齐 GPT-5.5；新接入建议优先选用 GPT-6.2 Sol。',
    context: '256K',
    inputPrice: 5,
    outputPrice: 30
  },
  {
    id: 'gpt-5.6-terra',
    name: 'GPT-5.6 Terra',
    provider: 'openai',
    categories: ['chat', 'reasoning'],
    tags: ['主力', '性价比'],
    description: '日常主力模型，性能对标上一代旗舰而价格减半，适合大多数生产负载。',
    context: '256K',
    inputPrice: 2.5,
    outputPrice: 15
  },
  {
    id: 'gpt-5.6-luna',
    name: 'GPT-5.6 Luna',
    provider: 'openai',
    categories: ['chat', 'lightweight'],
    tags: ['低价', '高速', '高并发'],
    description: '最快最省的 GPT-5.6 档，面向分类、抽取、路由与初稿等高并发场景。',
    context: '256K',
    inputPrice: 1,
    outputPrice: 6,
    badge: 'new'
  },
  {
    id: 'gpt-5.5',
    name: 'GPT-5.5',
    provider: 'openai',
    categories: ['chat', 'reasoning', 'multimodal'],
    tags: ['多模态', '推理'],
    description: 'OpenAI 上一代旗舰多模态模型。ChatGPT 订阅账号已停用，可通过支持该模型的 API Key 上游调用。',
    context: '256K',
    inputPrice: 5,
    outputPrice: 30
  },

  ...[
    { id: 'gemini-nano-banana-3', name: 'Gemini Nano Banana 3', inputPrice: 1.5, outputPrice: 7.5, imageOutputPrice: 30, context: '1K/2K/4K/8K', badge: 'new' as const },
    { id: 'gemini-3.1-flash-lite-image', name: 'Gemini 3.1 Flash Lite Image', inputPrice: 0.25, outputPrice: 1.5, imageOutputPrice: 30 },
    { id: 'gemini-3.1-flash-image-preview', name: 'Gemini 3.1 Flash Image', inputPrice: 0.5, outputPrice: 3, imageOutputPrice: 60 },
    { id: 'gemini-3-pro-image-preview', name: 'Gemini 3 Pro Image', inputPrice: 2, outputPrice: 12, imageOutputPrice: 120 },
  ].map(model => ({ ...model, provider: 'gemini' as const, image: true, imageInputPrice: model.inputPrice, categories: ['multimodal'], tags: ['图片生成', '图片编辑'], description: model.id === 'gemini-nano-banana-3' ? '支持最高 8K、SVG 与分层输出的 Gemini 原生生图模型，图片与文本 Token 分别计费。' : '通过 Gemini 原生接口生成和编辑图片，图片与文本 Token 分别计费。', context: model.context ?? (model.id.includes('lite-image') ? '1K' : '1K/2K/4K') })),
  // --- Google / Gemini -----------------------------------------------------
  {
    id: 'gemini-4-carbon',
    name: 'Gemini 4 Carbon',
    provider: 'gemini',
    categories: ['chat', 'reasoning', 'code', 'multimodal'],
    tags: ['旗舰', '深度推理', '长程 Agent'],
    description: 'Google 旗舰长程推理与 Agent 模型，面向软件工程、深度调试、科研与安全分析，支持 low / medium / high 思考强度和隐式缓存。',
    context: '1M',
    inputPrice: 2,
    outputPrice: 10,
    cacheReadPrice: 0.1,
    priceChange: { effectiveAt: Date.parse('2026-12-01T00:00:00Z'), price: { inputPrice: 4, outputPrice: 20, cacheReadPrice: 0.2 } },
    badge: 'new'
  },
  {
    id: 'gemini-4-neon',
    name: 'Gemini 4 Neon',
    provider: 'gemini',
    categories: ['chat', 'reasoning', 'code', 'multimodal'],
    tags: ['最新旗舰', '深度编码', 'xhigh 思考'],
    description: 'Google 前沿工程与分析推理模型，定位介于 Helium 与 Carbon 之间，支持统一 1M 上下文、low / medium / high / xhigh 四档思考强度和 95% 隐式缓存折扣。',
    context: '1M',
    inputPrice: 3,
    outputPrice: 15,
    cacheReadPrice: 0.15,
    badge: 'new'
  },
  {
    id: 'gemini-helium',
    name: 'Gemini Helium',
    provider: 'gemini',
    categories: ['chat', 'reasoning', 'code', 'multimodal', 'lightweight'],
    tags: ['最新高速', '5 档思考', '高吞吐'],
    description: 'Gemini 4 Hydrogen 的继任者，面向并行子 Agent、快速编码迭代与高吞吐日常任务；支持统一 1M 上下文、minimal 至 xhigh 五档思考强度与 95% 隐式缓存折扣。',
    context: '1M',
    inputPrice: 1.5,
    outputPrice: 7.5,
    cacheReadPrice: 0.075,
    badge: 'new'
  },
  {
    id: 'gemini-4-hydrogen',
    name: 'Gemini 4 Hydrogen',
    provider: 'gemini',
    categories: ['chat', 'reasoning', 'code', 'multimodal'],
    tags: ['高速旗舰', '统一 1M', 'xhigh 思考'],
    description: 'Google 统一上下文高速推理与全模态模型，支持 low / medium / high / xhigh 四档思考强度和 95% 隐式缓存折扣；新项目推荐优先使用 Gemini Helium。',
    context: '1M',
    inputPrice: 1.5,
    outputPrice: 7.5,
    cacheReadPrice: 0.075,
  },
  {
    id: 'gemini-4-argon',
    name: 'Gemini 4 Argon',
    provider: 'gemini',
    categories: ['chat', 'reasoning', 'code', 'multimodal'],
    tags: ['已自动路由至 Carbon', '复杂推理'],
    description: '上一代 Gemini 4 旗舰，已于 2026-12-15 起在 Google 侧自动路由至 Gemini 4 Carbon 并按标准价计费；建议新接入直接选用 Carbon 或 Neon。',
    context: '1M',
    inputPrice: 2,
    outputPrice: 10,
    cacheReadPrice: 0.1,
    priceChange: { effectiveAt: Date.parse('2026-12-01T00:00:00Z'), price: { inputPrice: 4, outputPrice: 20, cacheReadPrice: 0.2 } },
  },
  {
    id: 'gemini-3.8-flash',
    name: 'Gemini 3.8 Flash',
    provider: 'gemini',
    categories: ['chat', 'reasoning', 'code', 'multimodal'],
    tags: ['最新稳定版', '长程 Agent', '代码'],
    description: 'Google 当前最强 Flash 模型，面向长程软件工程、自主 Agent 与复杂企业工作流。当前显示年末前优惠价。',
    context: '1M',
    inputPrice: 0.75,
    outputPrice: 3.75,
    cacheReadPrice: 0.075,
    priceChange: {
      effectiveAt: GEMINI_FRONTIER_FLASH_STANDARD_AT,
      price: GEMINI_FRONTIER_FLASH_STANDARD
    },
    badge: 'recommended'
  },
  // 3.6 / 3.7 只差 id 与名称，由同一份定义派生：推广价与 2027 年的标准价切换
  // 写在一处，避免逐卡手抄时改漏一张（3.8 的文案与 badge 不同，故单列）。
  ...(['3.7', '3.6'] as const).map((version) => ({
    id: `gemini-${version}-flash`,
    name: `Gemini ${version} Flash`,
    provider: 'gemini' as const,
    categories: ['chat', 'reasoning', 'code', 'multimodal'],
    tags: ['稳定版', 'Agent', '多模态'],
    description: '成熟稳定的 Flash 模型，在速度与智能之间取得平衡，适合 Agent 和多模态任务。当前显示年末前优惠价。',
    context: '1M',
    inputPrice: 0.75,
    outputPrice: 3.75,
    cacheReadPrice: 0.075,
    priceChange: {
      effectiveAt: GEMINI_FRONTIER_FLASH_STANDARD_AT,
      price: GEMINI_FRONTIER_FLASH_STANDARD
    }
  })),
  {
    id: 'gemini-3.1-pro-preview',
    name: 'Gemini 3.1 Pro Preview',
    provider: 'gemini',
    categories: ['chat', 'reasoning', 'code', 'multimodal'],
    tags: ['Pro', '复杂推理', '预览'],
    description: 'Google 当前 Pro 系列模型，适合需要广泛知识、复杂推理与多模态理解的高难度任务。',
    context: '1M',
    inputPrice: 2,
    outputPrice: 12,
    cacheReadPrice: 0.2,
    badge: 'new'
  },
  {
    id: 'gemini-3.5-flash',
    name: 'Gemini 3.5 Flash',
    provider: 'gemini',
    categories: ['chat', 'reasoning', 'code', 'multimodal'],
    tags: ['稳定版', 'Agent', '代码'],
    description: '面向持续 Agent 执行、编码和长程任务优化的高智能稳定模型。',
    context: '1M',
    inputPrice: 1.5,
    outputPrice: 9,
    cacheReadPrice: 0.15
  },
  {
    id: 'gemini-3.5-flash-lite',
    name: 'Gemini 3.5 Flash-Lite',
    provider: 'gemini',
    categories: ['chat', 'lightweight', 'multimodal'],
    tags: ['稳定版', '低延迟', '低成本'],
    description: 'Google 当前最经济的稳定模型，适合高吞吐子任务、抽取、翻译与文档解析。',
    context: '1M',
    inputPrice: 0.3,
    outputPrice: 2.5,
    cacheReadPrice: 0.03
  },
  {
    id: 'gemini-3.1-pro-preview-customtools',
    name: 'Gemini 3.1 Pro Customtools',
    provider: 'gemini',
    categories: ['chat', 'reasoning', 'multimodal'],
    tags: ['长上下文', '多模态'],
    description: '支持自定义工具调用的 Gemini Pro 模型。',
    context: '1M',
    inputPrice: 2,
    outputPrice: 12,
    cacheReadPrice: 0.2
  },
  {
    id: 'gemini-3-flash',
    name: 'Gemini 3 Flash',
    provider: 'gemini',
    categories: ['chat', 'lightweight', 'multimodal'],
    tags: ['高速', '低成本'],
    description: '轻量高速多模态模型，适合实时与高并发场景。',
    context: '1M',
    inputPrice: 0.5,
    outputPrice: 3,
    cacheReadPrice: 0.05
  },

  // --- DeepSeek ------------------------------------------------------------
  {
    id: 'deepseek-v4-pro',
    name: 'DeepSeek V4 Pro',
    provider: 'deepseek',
    categories: ['chat', 'reasoning', 'code'],
    tags: ['深度推理', '代码'],
    description: 'DeepSeek V4 Pro 持续提供 API 服务，保留独立的 Pro 价格，支持深度推理与代码任务。',
    context: '1M',
    inputPrice: 0.435,
    outputPrice: 0.87,
    cacheReadPrice: 0.003625,
    priceSchedule: deepseekPriceSchedule({ inputPrice: 0.66, outputPrice: 1.98, cacheReadPrice: 0.022 }, { inputPrice: 1.32, outputPrice: 3.96, cacheReadPrice: 0.044 })
  },
  {
    id: 'deepseek-flash',
    name: 'DeepSeek V4.1 Flash',
    provider: 'deepseek',
    categories: ['chat', 'reasoning', 'code', 'lightweight', 'multimodal'],
    tags: ['原生多模态', '图像理解', '高速', '最大输出 384K'],
    description: 'DeepSeek 新架构 Flash 模型，原生支持视觉理解、思考模式和工具调用。旧 V4 Flash 与视觉实验版名称暂时兼容，均由此模型提供服务。',
    context: '1M',
    ...DEEPSEEK_V41_FLASH_OFF_PEAK,
    priceSchedule: deepseekPriceSchedule(DEEPSEEK_V41_FLASH_OFF_PEAK, DEEPSEEK_V41_FLASH_PEAK, DEEPSEEK_V41_FLASH_EFFECTIVE_AT),
    badge: 'recommended'
  },
  // --- 小米 MiMo -----------------------------------------------------------
  // V2.5 于 2026-10-21 下线且不自动转发，V2.6 沿用 V2.5 的价格。
  {
    id: 'mimo-v2.6-pro',
    name: 'MiMo V2.6 Pro',
    provider: 'xiaomi',
    categories: ['chat', 'reasoning', 'code', 'multimodal'],
    tags: ['最新旗舰', 'Agent', '全模态'],
    description: '小米 MiMo 最新开源旗舰，支持文本、图像、视频与音频输入，适合复杂推理、编程与长程 Agent 任务。',
    context: '1M',
    inputPrice: 0.435,
    outputPrice: 0.87,
    cacheReadPrice: 0.0036,
    badge: 'recommended'
  },
  {
    id: 'mimo-v2.6-flash',
    name: 'MiMo V2.6 Flash',
    provider: 'xiaomi',
    categories: ['chat', 'reasoning', 'multimodal', 'lightweight'],
    tags: ['多模态', '高速', '低成本'],
    description: 'V2.6 系列的高效档，适合多模态理解、高吞吐对话与轻量 Agent 任务。',
    context: '1M',
    inputPrice: 0.14,
    outputPrice: 0.28,
    cacheReadPrice: 0.0028,
    badge: 'new'
  },
  {
    id: 'mimo-v2.6-pro-ultraspeed',
    name: 'MiMo V2.6 Pro UltraSpeed',
    provider: 'xiaomi',
    categories: ['chat', 'reasoning', 'code'],
    tags: ['极速', '与 Pro 同权重', '高价'],
    description: '与 V2.6 Pro 同一模型的高速推理档，输出速度显著提升，单价为 Pro 的 10 倍，适合对延迟极敏感的交互场景。',
    context: '1M',
    inputPrice: 4.35,
    outputPrice: 8.7,
    cacheReadPrice: 0.036
  },

  // --- 智谱 GLM ------------------------------------------------------------
  {
    id: 'glm-5.4',
    name: 'GLM-5.4',
    provider: 'zhipu',
    categories: ['chat', 'reasoning', 'code', 'multimodal'],
    tags: ['最新旗舰', '原生多模态', 'Loop Transformer'],
    description: '智谱首代 Loop Transformer 架构旗舰模型，原生支持文本、图片、视频与文件输入，具备 1M 上下文与深度推理档位控制，与 GLM-5.3 同档定价。',
    context: '1M',
    inputPrice: 1.12,
    outputPrice: 3.92,
    cacheReadPrice: 0.28,
    badge: 'new'
  },
  {
    id: 'glm-5.3',
    name: 'GLM-5.3',
    provider: 'zhipu',
    categories: ['chat', 'reasoning', 'code'],
    tags: ['最新旗舰', '复杂工程', 'Agent'],
    description: '智谱当前最新旗舰，面向复杂软件工程、终端操作、网络安全与长程 Agent 任务。',
    context: '1M',
    inputPrice: 1.12,
    outputPrice: 3.92,
    cacheReadPrice: 0.28,
    badge: 'recommended'
  },
  {
    id: 'glm-5.3-flash',
    name: 'GLM-5.3-Flash',
    provider: 'zhipu',
    categories: ['chat', 'reasoning', 'code', 'multimodal'],
    tags: ['原生多模态', '视觉 Coding', '低成本'],
    description: 'GLM-5 系列首个原生多模态模型，支持图片、视频、文本和文件输入及视觉 Coding。',
    context: '1M',
    inputPrice: 0.112,
    outputPrice: 0.392,
    cacheReadPrice: 0.0322,
  },
  {
    id: 'glm-5.3-flashx',
    name: 'GLM-5.3-FlashX',
    provider: 'zhipu',
    categories: ['chat', 'reasoning', 'code', 'multimodal'],
    tags: ['高速', '200 tokens/s', '原生多模态'],
    description: '与 GLM-5.3-Flash 同一模型的高速版，输出最高约 200 tokens/s，适合实时交互；Coding Plan 暂不包含。',
    context: '1M',
    inputPrice: 0.28,
    outputPrice: 0.98,
    cacheReadPrice: 0.0798,
    badge: 'new'
  },
  {
    id: 'glm-5.2',
    name: 'GLM-5.2',
    provider: 'zhipu',
    categories: ['chat', 'reasoning', 'code'],
    tags: ['上一代旗舰', 'Agent', '长上下文'],
    description: '上一代 1M 上下文旗舰，保留用于现有客户端和工作流兼容。',
    context: '1M',
    inputPrice: 1.12,
    outputPrice: 3.92,
    cacheReadPrice: 0.28
  },

  {
    id: 'glm-5.3-flashx-legal', name: 'GLM-5.3-FlashX-Legal', provider: 'zhipu',
    categories: ['chat', 'reasoning', 'multimodal'], tags: ['法律文档', '长上下文'],
    description: '面向合同审阅、跨文档比对与法律资料整理。', context: '1M',
    inputPrice: 0.28, outputPrice: 0.98, cacheReadPrice: 0.0798,
  },
  {
    id: 'glm-4.6v', name: 'GLM-4.6V', provider: 'zhipu', categories: ['chat', 'multimodal'],
    tags: ['视觉', '文档理解'], description: '支持图文混合输入，适合分析截图、表格与文档。', context: '128K',
    inputPrice: 0.3, outputPrice: 0.9, cacheReadPrice: 0.05,
  },
  {
    id: 'glm-4.6v-flash', name: 'GLM-4.6V-Flash', provider: 'zhipu', categories: ['chat', 'multimodal'],
    tags: ['视觉', '免费'], description: '轻量图文理解模型，默认输入、输出与缓存均免费。', context: '128K',
    inputPrice: 0, outputPrice: 0, cacheReadPrice: 0,
  },
  {
    id: 'glm-4.6v-flashx', name: 'GLM-4.6V-FlashX', provider: 'zhipu', categories: ['chat', 'multimodal'],
    tags: ['视觉', '高速'], description: '适合低延迟图文交互和批量识别。', context: '128K',
    inputPrice: 0.04, outputPrice: 0.4, cacheReadPrice: 0.004,
  },
  {
    id: 'glm-4.5v', name: 'GLM-4.5V', provider: 'zhipu', categories: ['chat', 'multimodal'],
    tags: ['视觉'], description: '用于图片理解、图表分析与多模态对话。', context: '64K',
    inputPrice: 0.6, outputPrice: 1.8, cacheReadPrice: 0.11,
  },
  {
    id: 'glm-4.5-airx', name: 'GLM-4.5-AirX', provider: 'zhipu', categories: ['chat', 'reasoning'],
    tags: ['高速'], description: 'GLM-4.5 Air 的高速版本，适合交互式应用。', context: '128K',
    inputPrice: 1.1, outputPrice: 4.5, cacheReadPrice: 0.22,
  },
  {
    id: 'glm-4-32b-0414-128k', name: 'GLM-4-32B-0414-128K', provider: 'zhipu', categories: ['chat'],
    tags: ['长文本'], description: '用于文本问答与长文档处理。', context: '128K',
    inputPrice: 0.1, outputPrice: 0.1, cacheReadPrice: 0,
  },

  // --- 通义 Qwen -----------------------------------------------------------
  {
    id: 'qwen4-max',
    name: 'Qwen4 Max',
    provider: 'qwen',
    categories: ['chat', 'code', 'reasoning', 'multimodal'],
    tags: ['最新旗舰', '1M 上下文', '深度思考'],
    description: '通义千问新一代 Qwen4 旗舰模型，支持 1M 上下文、原生多模态与思考/非思考同价切换（¥10 / ¥30，缓存读取 ¥0.5）。',
    context: '1M',
    inputPrice: 1.4,
    outputPrice: 4.2,
    cacheReadPrice: 0.07,
    badge: 'recommended'
  },
  {
    id: 'qwen3.8-max',
    name: 'Qwen3.8 Max',
    provider: 'qwen',
    categories: ['chat', 'code', 'reasoning', 'multimodal'],
    tags: ['上一代旗舰', '长程 Agent', '原生视觉'],
    description: '通义千问上一代旗舰，面向复杂推理、编程与长程自主规划。',
    context: '1M',
    inputPrice: 1.68,
    outputPrice: 5.04,
    cacheReadPrice: 0.21
  },
  {
    id: 'qwen3.8-flash',
    name: 'Qwen3.8 Flash',
    provider: 'qwen',
    categories: ['chat', 'code', 'reasoning', 'multimodal', 'lightweight'],
    tags: ['新架构', '多模态', '高性价比'],
    description: '通义千问新一代 Flash，采用 Qwen4 预览架构，支持文本、图像与视频理解，默认开启思考。',
    context: '1M',
    inputPrice: 0.112,
    outputPrice: 0.378,
    cacheReadPrice: 0.014,
    badge: 'new'
  },
  {
    id: 'qwen3.7-plus',
    name: 'Qwen3.7 Plus',
    provider: 'qwen',
    categories: ['chat', 'code', 'reasoning', 'multimodal'],
    tags: ['均衡', 'Agent', '高性价比'],
    description: '官方推荐的编程与 Agent 均衡档，具备完整工具调用和 1M 上下文。',
    context: '1M',
    inputPrice: 0.28,
    outputPrice: 1.12,
    cacheReadPrice: 0.056
  },
  {
    id: 'qwen3.7-flash',
    name: 'Qwen3.7 Flash',
    provider: 'qwen',
    categories: ['chat', 'code', 'reasoning', 'multimodal', 'lightweight'],
    tags: ['高速', '低成本', '多模态'],
    description: '通义千问当前推荐的低成本多模态档，面向高吞吐推理、视觉理解与轻量 Agent 任务。',
    context: '1M',
    inputPrice: 0.028,
    outputPrice: 0.112,
    cacheReadPrice: 0.0056
  },

  {
    id: 'MiniMax-H3-Image',
    name: 'MiniMax H3 Image',
    provider: 'minimax',
    image: true,
    categories: ['image', 'multimodal'],
    tags: ['文生图 / 改图', '原生 4K', '最多 16 张参考图'],
    description: 'MiniMax 新一代原生 4K 文生图与多图编辑模型，支持 1–16 张参考图和流式进度，按文本输入、图片输入与图片输出 Token 计费。',
    context: '1K–4K',
    inputPrice: 2.3,
    outputPrice: 0,
    imageInputPrice: 1.5,
    imageOutputPrice: 3.8,
    badge: 'new'
  },
  {
    id: 'MiniMax-H3-Image-Highspeed',
    name: 'MiniMax H3 Image Highspeed',
    provider: 'minimax',
    image: true,
    categories: ['image', 'multimodal'],
    tags: ['高速生图', '原生 4K', '最多 16 张参考图'],
    description: 'MiniMax H3 Image 的高速推理版本，约 10 秒级生成 4K 图像；支持文生图与最多 16 张参考图编辑。',
    context: '1K–4K',
    inputPrice: 2.3,
    outputPrice: 0,
    imageInputPrice: 3,
    imageOutputPrice: 7.6,
    badge: 'new'
  },
  {
    id: 'MiniMax-M4',
    name: 'MiniMax M4',
    provider: 'minimax',
    categories: ['chat', 'reasoning', 'code', 'multimodal'],
    tags: ['最新旗舰', '1M 统一计价', '自适应思考'],
    description: 'MiniMax 新一代 2.74T MoE 多模态旗舰，原生支持图像与视频理解、自适应思考与可调推理强度；1M 上下文全程统一单价，不收长上下文附加费。',
    context: '1M',
    inputPrice: 0.8,
    outputPrice: 3.1,
    cacheReadPrice: 0.05,
    badge: 'new'
  },
  {
    id: 'MiniMax-M4-Highspeed',
    name: 'MiniMax M4 Highspeed',
    provider: 'minimax',
    categories: ['chat', 'reasoning', 'code', 'multimodal'],
    tags: ['极速旗舰', '2–3× 吐字', '1M 上下文'],
    description: 'MiniMax M4 的高速推理版，输出速度提升约 2–3 倍，适合低延迟交互式编程与长链路 Agent；按量计费为标准版 2 倍。',
    context: '1M',
    inputPrice: 1.6,
    outputPrice: 6.2,
    cacheReadPrice: 0.1,
    badge: 'new'
  },
  {
    id: 'MiniMax-M3.1-Flash',
    name: 'MiniMax M3.1 Flash',
    provider: 'minimax',
    categories: ['chat', 'reasoning', 'code', 'multimodal', 'lightweight'],
    tags: ['轻量高速', '低成本', '1M 上下文'],
    description: '面向高频 Agent、结构化抽取与成本敏感场景的高吞吐多模态 Flash 模型，支持 1M 上下文与可调思考深度。',
    context: '1M',
    inputPrice: 0.15,
    outputPrice: 0.6,
    cacheReadPrice: 0.015,
    badge: 'new'
  },
  {
    id: 'MiniMax-M3',
    name: 'MiniMax M3',
    provider: 'minimax',
    categories: ['chat', 'reasoning', 'code', 'multimodal'],
    tags: ['工具调用', '可选思考', '1M 上下文'],
    description: '支持图像与视频输入、工具调用和原生 Responses。输入超过 512K 时计价翻倍，Priority 按标准价的 1.5 倍计费。',
    context: '1M',
    inputPrice: 0.3,
    outputPrice: 1.2,
    cacheReadPrice: 0.06,
    badge: 'new'
  },
  {
    id: 'MiniMax-M2.7',
    name: 'MiniMax M2.7',
    provider: 'minimax',
    categories: ['chat', 'reasoning', 'code'],
    tags: ['编码', '工具调用'],
    description: '面向编程和多轮工具任务，支持 Token Plan / Coding Plan 与按量密钥。',
    context: '204K',
    inputPrice: 0.3,
    outputPrice: 1.2,
    cacheReadPrice: 0.06
  },
  {
    // 与 M2.7 同代，主打低延迟，输入/输出单价为标准版的 2 倍。
    id: 'MiniMax-M2.7-highspeed',
    name: 'MiniMax M2.7 Highspeed',
    provider: 'minimax',
    categories: ['chat', 'code', 'lightweight'],
    tags: ['低延迟', '编码', '高吞吐'],
    description: 'M2.7 的高速版本，面向延迟敏感的编码与工具调用场景；单价为标准版的两倍。',
    context: '204K',
    inputPrice: 0.6,
    outputPrice: 2.4,
    cacheReadPrice: 0.06
  },
  {
    id: 'MiniMax-M2.5',
    name: 'MiniMax M2.5',
    provider: 'minimax',
    categories: ['chat', 'reasoning', 'code'],
    tags: ['上一代', '低成本', '工具调用'],
    description: 'M2 系列上一代模型，成本更低，适合大批量、对质量要求不极致的任务。',
    context: '204K',
    inputPrice: 0.3,
    outputPrice: 1.2,
    cacheReadPrice: 0.03
  },
  // --- Kimi 月之暗面 -------------------------------------------------------
  {
    id: 'kimi-k3.1-pro',
    name: 'Kimi K3.1 Pro',
    provider: 'kimi',
    categories: ['chat', 'reasoning', 'code', 'multimodal'],
    tags: ['旗舰', '1M 上下文', '原生 Responses'],
    description: '面向长程编程和复杂知识工作，支持自适应推理强度、视觉输入和工具调用。',
    context: '1M',
    inputPrice: 1.82,
    outputPrice: 9.52,
    cacheReadPrice: 0.182,
    badge: 'new',
  },
  {
    id: 'kimi-k3.1-pro-highspeed',
    name: 'Kimi K3.1 Pro 高速版',
    provider: 'kimi',
    categories: ['chat', 'reasoning', 'code', 'multimodal'],
    tags: ['高速', '1M 上下文', '原生 Responses'],
    description: 'K3.1 Pro 的高速推理档，输入和输出单价为标准版的 2 倍。',
    context: '1M',
    inputPrice: 3.64,
    outputPrice: 19.04,
    cacheReadPrice: 0.182,
  },
  {
    id: 'kimi-k3',
    name: 'Kimi K3',
    provider: 'kimi',
    categories: ['chat', 'reasoning', 'code'],
    tags: ['1M 上下文', '默认开启思考'],
    description: 'Kimi K3 支持原生 1M Token 上下文和深度思考，适合长文档与复杂 Agent 任务。',
    context: '1M',
    inputPrice: 2.8,
    outputPrice: 14.0,
    badge: 'recommended'
  },
  {
    id: 'kimi-k2.7-code',
    name: 'Kimi K2.7 Code',
    provider: 'kimi',
    categories: ['code', 'reasoning'],
    tags: ['编码', '高性价比', 'Agent'],
    description: '面向编码与 Agent 场景的模型，写码、Debug、工具调用表现稳定，性价比高。',
    context: '256K',
    inputPrice: 0.91,
    outputPrice: 3.78
  },
  {
    id: 'kimi-k2.7-code-highspeed',
    name: 'Kimi K2.7 Code 高速版',
    provider: 'kimi',
    categories: ['code', 'reasoning'],
    tags: ['编码', '高速', 'Agent'],
    description: 'K2.7 Code 的高速推理档，输出约 180 tokens/s，单价为标准版的 2 倍，适合实时交互式编码。',
    context: '256K',
    inputPrice: 1.82,
    outputPrice: 7.56,
    cacheReadPrice: 0.364
  },
  {
    id: 'kimi-k2.6',
    name: 'Kimi K2.6',
    provider: 'kimi',
    categories: ['chat', 'multimodal'],
    tags: ['通用', '视觉', '高性价比'],
    description: '支持文本与视觉输入的通用模型，日常对话与多模态任务的高性价比之选。',
    context: '256K',
    inputPrice: 0.91,
    outputPrice: 3.78
  },
  {
    // K3 的短别名。上游同时接受这些写法，因此都要能在广场里被找到。
    id: 'k3',
    name: 'Kimi K3（短别名）',
    provider: 'kimi',
    categories: ['chat', 'reasoning', 'code'],
    tags: ['别名', '旗舰', '1M 上下文'],
    description: 'kimi-k3 的短别名，能力与计费完全相同，便于客户端用更短的模型名调用。',
    context: '1M',
    inputPrice: 2.8,
    outputPrice: 14.0,
    cacheReadPrice: 0.28
  },
  {
    id: 'k3-256k',
    name: 'Kimi K3 256K',
    provider: 'kimi',
    categories: ['chat', 'reasoning', 'code'],
    tags: ['别名', '256K 上下文'],
    description: 'K3 的 256K 上下文别名，计费与旗舰版一致。',
    context: '256K',
    inputPrice: 2.8,
    outputPrice: 14.0,
    cacheReadPrice: 0.28
  },
  {
    id: 'kimi-code/k3',
    name: 'Kimi Code K3',
    provider: 'kimi',
    categories: ['code', 'reasoning'],
    tags: ['编码', '带命名空间', 'Agent'],
    description: '带服务命名空间的 K3 写法，供 Kimi Code 类客户端直接使用，计费与 K3 一致。',
    context: '1M',
    inputPrice: 2.8,
    outputPrice: 14.0,
    cacheReadPrice: 0.28
  },

  // --- xAI Grok ------------------------------------------------------------
  {
    id: 'grok-4.7',
    name: 'Grok 4.7',
    provider: 'grok',
    categories: ['chat', 'reasoning', 'code', 'multimodal'],
    tags: ['最新旗舰', '编码', '图像输入'],
    description: 'xAI 当前旗舰，面向编码与知识工作，支持函数调用、结构化输出和 low 至 xhigh 四档推理强度。',
    context: '500K',
    inputPrice: 2,
    outputPrice: 6,
    cacheReadPrice: 0.5,
    badge: 'new'
  },
  {
    id: 'grok-4.6',
    name: 'Grok 4.6',
    provider: 'grok',
    categories: ['chat', 'reasoning'],
    tags: ['上一代旗舰', '推理', '实时信息'],
    description: 'xAI 上一代旗舰，长程推理与实时信息结合出色，适合复杂分析与调研类任务。',
    context: '256K',
    inputPrice: 2,
    outputPrice: 6,
    cacheReadPrice: 0.5
  },
  {
    id: 'grok-4.5',
    name: 'Grok 4.5',
    provider: 'grok',
    categories: ['chat', 'reasoning', 'multimodal'],
    tags: ['上一代', '多模态', '均衡'],
    description: 'Grok 4 系列主力版本，推理与多模态理解均衡，价格低于旗舰。',
    context: '256K',
    inputPrice: 2,
    outputPrice: 6,
    cacheReadPrice: 0.3
  },
  {
    id: 'grok-4.3',
    name: 'Grok 4.3',
    provider: 'grok',
    categories: ['chat', 'lightweight'],
    tags: ['低成本', '低延迟', '缓存便宜'],
    description: '面向成本敏感场景的版本，单价与缓存读取价都更低，适合高并发日常对话。',
    context: '256K',
    inputPrice: 1.25,
    outputPrice: 2.5,
    cacheReadPrice: 0.2
  },
  {
    id: 'grok-build-0.1',
    name: 'Grok Build 0.1',
    provider: 'grok',
    categories: ['code'],
    tags: ['编码', '构建专用', '实验版'],
    description: '面向代码构建与工程任务的专用模型，属于实验版本，适合自动化编码流水线试跑。',
    context: '256K',
    inputPrice: 1,
    outputPrice: 2,
    cacheReadPrice: 0.2
  }
] satisfies PlazaModel[]).filter((model, index, catalog) => catalog.findIndex(candidate => candidate.id === model.id) === index)

/**
 * 从模型 id 推断模型厂商，仅用于广场归类，与实际供给渠道分开。
 *
 * 广场列表来自上面的静态常量，所以上游新发布的模型不会自动出现。这个函数
 * 用于给「已定价但静态表里没有」的模型补一个服务商归属。只认前缀，
 * 不认识的返回 null——宁可不显示，也不要错误归类。
 */
export function inferProviderFromModelId(id: string): ProviderId | null {
  const lower = id.toLowerCase()
  if (lower.startsWith('claude-')) return 'claude'
  if (lower.startsWith('gpt-') || lower.startsWith('o1') || lower.startsWith('o3')) return 'openai'
  if (lower.startsWith('gemini-')) return 'gemini'
  if (lower.startsWith('deepseek-')) return 'deepseek'
  if (lower.startsWith('mimo-')) return 'xiaomi'
  if (lower.startsWith('glm-')) return 'zhipu'
  if (lower.startsWith('qwen')) return 'qwen'
  if (
    lower.startsWith('kimi') ||
    lower.startsWith('moonshot') ||
    lower === 'k3' ||
    lower === 'k3-256k' ||
    lower === 'k3.1-pro' ||
    lower === 'k3.1-pro-highspeed'
  ) return 'kimi'
  if (lower.startsWith('minimax-')) return 'minimax'
  if (lower.startsWith('grok')) return 'grok'
  return null
}

/**
 * 把服务端已定价、但静态目录里没有的模型合成展示条目。
 *
 * 这样上游新发现的模型（服务端 /api/auth/model-prices 会带上）无需改代码
 * 就能出现在广场里。合成条目只带 id 与服务商，刻意不编造名称、能力标签和
 * 简介——价格永远由实时接口覆盖，静态表里的定价只是离线兜底。
 * 前缀无法识别的模型会被跳过，避免出现错误的服务商归类。
 */
export function withAutoSurfacedModels(
  livePrices: Record<string, { inputPrice: number; outputPrice: number; cacheReadPrice?: number }>,
  staticCatalog: PlazaModel[] = MODEL_CATALOG,
): { catalog: PlazaModel[]; autoSurfacedIds: string[] } {
  const known = new Set(staticCatalog.map((m) => m.id))
  const extra: PlazaModel[] = []
  for (const id of Object.keys(livePrices).sort()) {
    // Only explicitly curated image cards are surfaced. Native aliases and
    // snapshots may have prices, but must not create duplicate image cards.
    if (known.has(id) || id.toLowerCase().startsWith('gpt-image-')) continue
    const provider = inferProviderFromModelId(id)
    if (!provider) continue
    extra.push({
      id,
      name: id,
      provider,
      categories: [],
      tags: [],
      description: '',
      context: '—',
      inputPrice: livePrices[id]!.inputPrice,
      outputPrice: livePrices[id]!.outputPrice,
      cacheReadPrice: livePrices[id]!.cacheReadPrice
    })
  }
  return { catalog: extra.length ? [...staticCatalog, ...extra] : staticCatalog, autoSurfacedIds: extra.map((m) => m.id) }
}
