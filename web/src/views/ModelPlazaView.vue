<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { RouterLink } from 'vue-router'
import UiSearch from '../components/ui/UiSearch.vue'
import { providerIcons } from '../catalog/providerIcons'
import { useMessage } from '../composables/useMessage'
import { api } from '../api/client'
import {
  CATEGORIES,
  PROVIDERS,
  resolveModelPrice,
  withAutoSurfacedModels,
  type PlazaModel,
  type ResolvedModelPrice,
  type ProviderId,
  type ModelTokenPrice,
} from '../catalog/modelCatalog'

const message = useMessage()
const compareIds = ref<string[]>([])
const showCompare = ref(false)

const search = ref('')
const activeCategory = ref<string>('all')
const activeProvider = ref<'all' | ProviderId>('all')
const selected = ref<PlazaModel | null>(null)
const exampleMode = ref<'chat' | 'responses' | 'audio'>('chat')
const exampleOptions = computed(() => {
  const model = selected.value
  if (model?.provider !== 'openai' || model.image || model.video) return []
  return [
    { id: 'chat', label: 'Chat' },
    { id: 'responses', label: 'Responses' },
    ...(model.audioInput ? [{ id: 'audio' as const, label: '音频' }] : []),
  ] as const
})
const copiedModelId = ref<string | null>(null)
let copiedTimer: ReturnType<typeof setTimeout> | null = null
const priceClock = ref(Date.now())
const livePrices = ref<Record<string, ModelTokenPrice>>({})
let priceClockTimer: ReturnType<typeof setInterval> | null = null
let stopped = false
async function refreshPrices() {
  try {
    const { data } = await api.get('/auth/model-prices')
    if (stopped) return
    livePrices.value = Object.fromEntries(data.prices.map((price: ModelTokenPrice & { model: string; provider?: string }) => [price.model, price]))
  } catch {
    // Keep the last received catalog; initial offline rendering uses local reference prices.
  }
}

onMounted(() => {
  void refreshPrices()
  priceClockTimer = setInterval(() => {
    priceClock.value = Date.now()
    void refreshPrices()
  }, 30_000)
})

onUnmounted(() => {
  stopped = true
  if (priceClockTimer) clearInterval(priceClockTimer)
  if (copiedTimer) clearTimeout(copiedTimer)
})

// Filter by model manufacturer; the supply channel is shown on media cards.
const providerList = Object.values(PROVIDERS)
const providerOptions = [{ label: '全部厂商', value: 'all' }, ...providerList.map(provider => ({ label: provider.label, value: provider.id }))]

const categoryTabs = [{ key: 'all', label: '全部模型' }, ...CATEGORIES]
const categoryLabel = (key: string) => CATEGORIES.find((c) => c.key === key)?.label ?? key

// 静态目录 + 服务端已定价但静态表里没有的模型（上游新发现的）。
const surfaced = computed(() => withAutoSurfacedModels(livePrices.value))
const catalog = computed(() => surfaced.value.catalog)

const filtered = computed(() => {
  const kw = search.value.trim().toLowerCase()
  return catalog.value.filter((m) => {
    if (activeCategory.value !== 'all' && !m.categories.includes(activeCategory.value)) return false
    if (activeProvider.value !== 'all' && m.provider !== activeProvider.value) return false
    if (kw) {
      const haystack = `${m.name} ${m.id} ${PROVIDERS[m.provider].label} ${mediaBillingLabel(m)} ${m.tags.join(' ')} ${m.description}`.toLowerCase()
      if (!haystack.includes(kw)) return false
    }
    return true
  })
})

const compareModels = computed(() => catalog.value.filter(model => compareIds.value.includes(`${model.provider}:${model.id}`)))
function priceSummary(model: PlazaModel) {
  const price = currentPrice(model)
  if (model.video) return `${formatPrice(price.videoSecond480Price ?? 0)} / 秒起（480p）`
  if (model.imageRequestPrice != null) return `${formatPrice(price.imageRequestPrice ?? 0)} / 次`
  if (model.image) return `文本输入 ${formatPrice(price.inputPrice)} · 图片输出 ${formatPrice(price.imageOutputPrice ?? 0)} / 百万 Tokens`
  return `输入 ${formatPrice(price.inputPrice)} · 输出 ${formatPrice(price.outputPrice)} / 百万 Tokens`
}
function toggleCompare(model: PlazaModel) {
  const id = `${model.provider}:${model.id}`
  if (compareIds.value.includes(id)) compareIds.value = compareIds.value.filter(value => value !== id)
  else if (compareIds.value.length < 3) compareIds.value.push(id)
  else message.info('最多同时对比 3 个模型，请先移除一个。')
  if (compareIds.value.length < 2) showCompare.value = false
}

function providerCount(id: ProviderId): number {
  return catalog.value.filter((m) => m.provider === id).length
}

function formatPrice(value: number): string {
  const digits = value < 0.01 ? 6 : value < 1 ? 3 : 2
  return `$${value.toFixed(digits).replace(/(\.\d*?[1-9])0+$|\.0+$/, '$1')}`
}

function currentPrice(model: PlazaModel): ResolvedModelPrice {
  const fallback = resolveModelPrice(model, priceClock.value)
  const live = livePrices.value[model.id]
  if (!live) return fallback
  return { ...live, period: live.inputPrice === fallback.inputPrice && live.outputPrice === fallback.outputPrice
    ? fallback.period : null }
}

function pricePeriodLabel(period: ResolvedModelPrice['period']): string {
  if (period === 'peak') return '高峰'
  if (period === 'off-peak') return '低峰'
  return ''
}

function badgeLabel(badge: PlazaModel['badge']): string {
  return badge === 'new' ? 'NEW' : '推荐'
}

function mediaBillingLabel(model: PlazaModel): string {
  if (model.channel === 'modelbridge') return `Model Bridge · ${model.video ? '按秒计费' : '按次计费'}`
  return ''
}

function callExample(model: PlazaModel): string {
  const base = window.location.origin
  if (exampleMode.value !== 'chat') {
    const audio = exampleMode.value === 'audio'
    // Read the audio via stdin to avoid the shell's command-line size limit.
    const input = audio ? [{ role: 'user', content: [
      { type: 'input_text', text: '请总结这段录音的主要内容。' },
      { type: 'input_audio', audio_url: "data:audio/mpeg;base64,$(base64 < clip.mp3 | tr -d '\\r\\n')" },
    ] }] : '你好'
    const body = JSON.stringify({ model: model.id, input, stream: true }, null, 2)
    return [
      `curl -N ${base}/v1/responses \\`,
      '  -H "Authorization: Bearer mb-xxxxxxxx" \\',
      '  -H "Content-Type: application/json" \\',
      audio ? `  --data-binary @- <<JSON\n${body}\nJSON` : `  -d '${body}'`,
    ].join('\n')
  }
  if ((model.imageRequestPrice != null || model.video)) {
    const body = model.video ? { model: model.id, prompt: '电影镜头：橘猫走过雨后的花园，镜头缓慢推进', aspectRatio: 'landscape', resolution: '480p', duration: 5 }
      : { model: model.id, prompt: '一只在窗边看雨的橘猫', size: '1024x1024', response_format: 'url' }
    const path = model.video ? 'videos' : 'images/generations'
    return `curl ${base}/api/media/v1/${path} \\\n  -H "Authorization: Bearer mb-xxxxxxxx" \\\n  -H "Content-Type: application/json" \\\n  -d '${JSON.stringify(body, null, 2)}'${model.video ? '\n\n# 使用返回的 id 查询结果\ncurl ' + base + '/api/media/v1/videos/media_TASK_ID \\\n  -H "Authorization: Bearer mb-xxxxxxxx"' : ''}`
  }
  if (model.image && model.provider === 'gemini') return `curl ${base}/v1beta/models/${model.id}:generateContent -H "x-goog-api-key: mb-xxxxxxxx" -H "Content-Type: application/json" -d '${JSON.stringify({ contents: [{ role: 'user', parts: [{ text: '一只在窗边看雨的橘猫' }] }], generationConfig: { responseModalities: ['TEXT', 'IMAGE'] } }, null, 2)}'`
  if (model.image && model.provider === 'minimax') return `curl ${base}/api/minimax/v1/images/generations \\\n  -H "Authorization: Bearer mb-xxxxxxxx" \\\n  -H "Content-Type: application/json" \\\n  -d '${JSON.stringify({ model: model.id, prompt: '一只在窗边看雨的橘猫', aspect_ratio: '16:9', area: '2K', response_format: 'url' }, null, 2)}'`
  if (model.image) return `curl ${base}/v1/images/generations \\\n  -H "Authorization: Bearer mb-xxxxxxxx" \\\n  -H "Content-Type: application/json" \\\n  -d '${JSON.stringify({ model: model.id, prompt: '一只在窗边看雨的橘猫', quality: 'high', size: '1024x1024' }, null, 2)}'`
  if (model.provider === 'claude') {
    return [
      `curl ${base}/v1/messages \\`,
      `  -H "Authorization: Bearer mb-xxxxxxxx" \\`,
      `  -H "Content-Type: application/json" \\`,
      `  -d '{`,
      `    "model": "${model.id}",`,
      `    "max_tokens": 1024,`,
      `    "messages": [{"role": "user", "content": "你好"}]`,
      `  }'`,
    ].join('\n')
  }
  const prefix =
    model.provider === 'deepseek'
      ? '/api/deepseek/v1'
      : model.provider === 'xiaomi'
        ? '/api/xiaomi/v1'
        : '/v1'
  return [
    `curl ${base}${prefix}/chat/completions \\`,
    `  -H "Authorization: Bearer mb-xxxxxxxx" \\`,
    `  -H "Content-Type: application/json" \\`,
    `  -d '{`,
    `    "model": "${model.id}",`,
    `    "messages": [{"role": "user", "content": "你好"}]`,
    `  }'`,
  ].join('\n')
}

async function copy(text: string) {
  try {
    await navigator.clipboard.writeText(text)
    message.success('已复制到剪贴板')
  } catch {
    message.error('复制失败，请手动选择文本')
  }
}

async function copyModelId(id: string) {
  try {
    await navigator.clipboard.writeText(id)
    copiedModelId.value = id
    if (copiedTimer) clearTimeout(copiedTimer)
    copiedTimer = setTimeout(() => {
      if (copiedModelId.value === id) copiedModelId.value = null
    }, 1500)
    message.success(`已复制模型 ID：${id}`)
  } catch {
    message.error('复制失败，请手动选择文本')
  }
}

function openDetail(model: PlazaModel) {
  exampleMode.value = 'chat'
  selected.value = model
}
</script>

<template>
  <div class="min-w-0">
    <div class="card mb-4 px-4 pb-4 sm:px-5">
      <div class="catalog-head">
        <div class="categories" role="group" aria-label="模型类型">
          <button
            v-for="cat in categoryTabs" :key="cat.key" type="button"
            :aria-pressed="activeCategory === cat.key" @click="activeCategory = cat.key"
          >
            {{ cat.label }}
          </button>
        </div>
        <UiSearch v-model="search" class="w-full shrink-0 sm:max-w-72" label="搜索模型" placeholder="搜索名称、模型 ID 或能力" />
      </div>

      <div class="manufacturers" role="group" aria-label="厂商">
        <button type="button" :aria-pressed="activeProvider === 'all'" @click="activeProvider = 'all'">全部厂商</button>
        <button v-for="p in providerList" :key="p.id" type="button" :aria-pressed="activeProvider === p.id" @click="activeProvider = p.id">
          <img :src="providerIcons[p.id]" alt="" width="16" height="16" />
          {{ p.label }}
          <span class="text-xs text-gray-500 dark:text-dark-400">{{ providerCount(p.id) }}</span>
        </button>
      </div>
      <div class="mt-3 sm:hidden">
        <UiSelect v-model:value="activeProvider" :options="providerOptions" aria-label="模型厂商" />
      </div>
    </div>

    <div class="mb-4 flex flex-wrap items-center justify-between gap-2 text-xs text-gray-500 dark:text-dark-400">
      <span aria-live="polite" class="text-sm">共 <strong class="text-gray-900 dark:text-white">{{ filtered.length }}</strong> 个模型</span>
      <span>所示为基础价格，实际可用范围取决于密钥权限、账号和额度。</span>
    </div>

    <div v-if="filtered.length" class="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
      <article v-for="model in filtered" :key="`${model.provider}:${model.id}`" class="model-card card">
        <div class="flex items-start gap-2.5">
          <span class="model-logo">
            <img :src="providerIcons[model.provider]" width="25" height="25" alt="" />
          </span>
          <div class="min-w-0 flex-1">
            <div class="flex items-center gap-2">
              <button type="button" class="model-title" :title="model.name" @click="openDetail(model)">{{ model.name }}</button>
            </div>
            <div class="mt-1 flex items-center gap-1.5">
              <span class="truncate text-xs text-gray-500 dark:text-dark-400">{{ PROVIDERS[model.provider].label }} · {{ model.id }}</span>
              <button
                type="button" class="copy-model" :aria-label="`复制模型 ID ${model.id}`" title="复制模型 ID"
                @click="copyModelId(model.id)"
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path v-if="copiedModelId === model.id" class="text-emerald-600" d="m4 12 5 5L20 6" />
                  <path v-else d="M9 8h10q2 0 2 2v10q0 2-2 2H9q-2 0-2-2V10q0-2 2-2Zm-6 8V4q0-2 2-2h10" />
                </svg>
              </button>
            </div>
          </div>
          <button type="button" class="compare-button" :aria-label="`对比 ${model.name}`"
            :aria-pressed="compareIds.includes(`${model.provider}:${model.id}`)" @click="toggleCompare(model)">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
              <path :d="compareIds.includes(`${model.provider}:${model.id}`) ? 'm4 12 5 5L20 6' : 'M4 12h16M12 4v16'" />
            </svg>
            对比
          </button>
        </div>

        <p class="mt-3 line-clamp-2 min-h-[2.5rem] text-[13px] leading-relaxed text-gray-500 dark:text-dark-300">
          {{ model.description }}
        </p>

        <div class="mb-4 mt-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-gray-500 dark:text-dark-400">
          <span v-if="model.badge" class="font-semibold text-primary-600 dark:text-primary-400">
            {{ badgeLabel(model.badge) }}
          </span>
          <span
            v-if="mediaBillingLabel(model)"
            class="font-medium text-bridge-700 dark:text-bridge-300"
          >
            {{ mediaBillingLabel(model) }}
          </span>
          <span v-if="model.tags.length" class="truncate">
            {{ model.tags.join(' · ') }}
          </span>
        </div>

        <div class="model-card-price mt-auto flex flex-wrap items-center justify-between gap-2 border-t border-gray-100 pt-3 dark:border-dark-800">
          <span class="text-[11px] text-gray-400 dark:text-dark-400">
            {{ model.video ? '时长' : model.image ? '输出边长' : '上下文' }} <strong class="text-gray-600 dark:text-dark-200">{{ model.context }}</strong>
          </span>
          <span v-if="(model.imageRequestPrice != null || model.video)" class="text-[11px] text-gray-400 dark:text-dark-400">
            <strong class="text-gray-700 dark:text-dark-100">{{ formatPrice(model.video ? currentPrice(model).videoSecond480Price ?? 0 : currentPrice(model).imageRequestPrice ?? 0) }}</strong>
            {{ model.video ? '/ 秒起' : '/ 次' }}
          </span>
          <span v-else class="text-[11px] text-gray-400 dark:text-dark-400">
            {{ model.image ? '文本输入' : '输入' }}
            <strong class="text-gray-700 dark:text-dark-100">{{ formatPrice(currentPrice(model).inputPrice) }}</strong>
            / {{ model.image ? '图片输出' : '输出' }}
            <strong class="text-gray-700 dark:text-dark-100">{{ formatPrice(model.image ? currentPrice(model).imageOutputPrice ?? 30 : currentPrice(model).outputPrice) }}</strong>
            <span class="text-gray-400">/1M</span>
            <span v-if="currentPrice(model).period" class="ml-1 text-primary-500">
              {{ pricePeriodLabel(currentPrice(model).period) }}
            </span>
          </span>
        </div>
      </article>
    </div>

    <div
      v-else
      class="flex flex-col items-center justify-center rounded-2xl border border-dashed border-gray-200 py-16 text-sm text-gray-400 dark:border-dark-700 dark:text-dark-400"
    >
      没有符合条件的模型，试试调整筛选或搜索词。
      <UiButton class="mt-3" secondary @click="search = ''; activeCategory = 'all'; activeProvider = 'all'">清空筛选</UiButton>
    </div>

    <div v-if="compareModels.length" class="compare-bar">
      <div class="flex min-w-0 flex-1 flex-wrap gap-2">
        <button v-for="model in compareModels" :key="`${model.provider}:${model.id}`" type="button"
          class="compare-chip" :aria-label="`移除 ${model.name}`" @click="toggleCompare(model)">
          <span class="truncate">{{ model.name }}</span> ×
        </button>
      </div>
      <div class="flex shrink-0 items-center gap-2">
        <button type="button" class="rounded-lg px-2.5 py-1.5 text-xs font-medium text-gray-300 transition-colors hover:text-white" @click="compareIds = []">清空</button>
        <button type="button" class="rounded-lg bg-white px-3.5 py-1.5 text-xs font-semibold text-gray-900 transition-colors hover:bg-gray-100 disabled:opacity-45" :disabled="compareModels.length < 2" @click="showCompare = true">对比模型（{{ compareModels.length }}/3）</button>
      </div>
    </div>

    <UiModal v-model:show="showCompare" title="模型对比" :width="900">
      <p class="mb-4 text-sm text-gray-500">按每个模型标注的单位比较价格；按次、按秒和 Token 计费不能直接等同。</p>
      <div class="grid gap-4" :class="compareModels.length === 3 ? 'sm:grid-cols-3' : 'sm:grid-cols-2'">
        <article v-for="model in compareModels" :key="`${model.provider}:${model.id}`" class="min-w-0 rounded-xl border border-gray-200 p-4 dark:border-dark-700"><h3 class="break-words font-semibold">{{ model.name }}</h3><p class="mt-2 text-xs text-gray-500">{{ PROVIDERS[model.provider].label }}</p><dl class="mt-4 space-y-4 text-sm"><div><dt class="text-xs text-gray-500">{{ model.video ? '时长' : model.image ? '输出尺寸' : '上下文' }}</dt><dd class="mt-1">{{ model.context }}</dd></div><div><dt class="text-xs text-gray-500">基础价格</dt><dd class="mt-1 break-words font-semibold">{{ priceSummary(model) }}</dd></div><div><dt class="text-xs text-gray-500">能力标签</dt><dd class="mt-1 break-words">{{ model.tags.join('、') }}</dd></div></dl><UiButton class="mt-4" size="small" quaternary @click="toggleCompare(model)">移出对比</UiButton></article>
      </div>
    </UiModal>

    <!-- Detail modal -->
    <UiModal
      :show="!!selected"
      :title="selected?.name ?? ''"
      :width="560"
      @update:show="(v: boolean) => { if (!v) selected = null }"
    >
      <div v-if="selected" class="space-y-5">
        <div class="flex items-start gap-2.5">
          <span class="model-logo"><img :src="providerIcons[selected.provider]" alt="" width="26" height="26" /></span>
          <div class="min-w-0 flex-1">
            <div class="text-sm font-medium text-gray-500 dark:text-dark-300">
              {{ PROVIDERS[selected.provider].label }}
            </div>
            <div class="mt-0.5 flex flex-wrap items-center gap-2">
              <code class="break-all text-xs text-gray-400 dark:text-dark-400">{{ selected.id }}</code>
              <UiButton size="tiny" secondary @click="copyModelId(selected.id)">
                {{ copiedModelId === selected.id ? '已复制' : '复制 ID' }}
              </UiButton>
            </div>
          </div>
        </div>

        <p class="text-sm leading-relaxed text-gray-600 dark:text-dark-200">
          {{ selected.description }}
        </p>

        <div class="flex flex-wrap gap-1.5">
          <UiTag v-if="mediaBillingLabel(selected)" size="small" type="primary" :bordered="false">
            {{ mediaBillingLabel(selected) }}
          </UiTag>
          <UiTag
            v-for="cat in selected.categories"
            :key="cat"
            size="small"
            type="primary"
            :bordered="false"
          >
            {{ categoryLabel(cat) }}
          </UiTag>
          <UiTag
            v-for="tag in selected.tags"
            :key="tag"
            size="small"
            :bordered="false"
          >
            {{ tag }}
          </UiTag>
        </div>

        <div v-if="(selected.imageRequestPrice != null || selected.video)" class="grid grid-cols-2 gap-3 sm:grid-cols-3">
          <template v-if="selected.video">
            <div v-for="tier in [{ label: '480p', price: currentPrice(selected).videoSecond480Price }, { label: '768p', price: currentPrice(selected).videoSecond768Price }, { label: '1080p', price: currentPrice(selected).videoSecond1080Price }]" :key="tier.label" class="rounded-xl bg-gray-50 p-3 dark:bg-dark-800">
              <div class="text-[11px] text-gray-400">{{ tier.label }} / 秒</div><div class="mt-1 text-sm font-bold">{{ formatPrice(tier.price ?? 0) }}</div>
            </div>
          </template>
          <div v-else class="rounded-xl bg-gray-50 p-3 dark:bg-dark-800"><div class="text-[11px] text-gray-400">成功生成 / 次</div><div class="mt-1 text-sm font-bold">{{ formatPrice(currentPrice(selected).imageRequestPrice ?? 0) }}</div></div>
        </div>
        <div v-else
          class="grid grid-cols-2 gap-3"
          :class="currentPrice(selected).cacheReadPrice == null ? 'sm:grid-cols-3' : 'sm:grid-cols-4'"
        >
          <div class="rounded-xl bg-gray-50 p-3 dark:bg-dark-800">
            <div class="text-[11px] text-gray-400 dark:text-dark-400">{{ selected.image ? '输出边长' : '上下文窗口' }}</div>
            <div class="mt-1 text-sm font-bold text-gray-900 dark:text-white">{{ selected.context }}</div>
          </div>
          <div class="rounded-xl bg-gray-50 p-3 dark:bg-dark-800">
            <div class="text-[11px] text-gray-400 dark:text-dark-400">
              {{ selected.image ? '文本输入' : '输入价格' }} /1M
              <span v-if="currentPrice(selected).period">· {{ pricePeriodLabel(currentPrice(selected).period) }}</span>
            </div>
            <div class="mt-1 text-sm font-bold text-gray-900 dark:text-white">{{ formatPrice(currentPrice(selected).inputPrice) }}</div>
          </div>
          <div v-if="currentPrice(selected).cacheReadPrice != null" class="rounded-xl bg-gray-50 p-3 dark:bg-dark-800">
            <div class="text-[11px] text-gray-400 dark:text-dark-400">{{ selected.image ? '文本缓存' : '缓存命中' }} /1M</div>
            <div class="mt-1 text-sm font-bold text-gray-900 dark:text-white">{{ formatPrice(currentPrice(selected).cacheReadPrice ?? 0) }}</div>
          </div>
          <div class="rounded-xl bg-gray-50 p-3 dark:bg-dark-800">
            <div class="text-[11px] text-gray-400 dark:text-dark-400">{{ selected.image ? '图片输出' : '输出价格' }} /1M</div>
            <div class="mt-1 text-sm font-bold text-gray-900 dark:text-white">{{ formatPrice(selected.image ? currentPrice(selected).imageOutputPrice ?? 30 : currentPrice(selected).outputPrice) }}</div>
          </div>
          <template v-if="selected.image && selected.imageRequestPrice == null">
            <div v-if="currentPrice(selected).imageInputPrice != null" class="rounded-xl bg-gray-50 p-3 dark:bg-dark-800"><div class="text-[11px] text-gray-400">图片输入 /1M</div><div class="mt-1 text-sm font-bold">{{ formatPrice(currentPrice(selected).imageInputPrice ?? 0) }}</div></div>
            <div v-if="currentPrice(selected).imageCacheReadPrice != null" class="rounded-xl bg-gray-50 p-3 dark:bg-dark-800"><div class="text-[11px] text-gray-400">图片缓存 /1M</div><div class="mt-1 text-sm font-bold">{{ formatPrice(currentPrice(selected).imageCacheReadPrice ?? 0) }}</div></div>
          </template>
        </div>

        <div>
          <div class="mb-2 flex items-center justify-between">
            <span class="text-sm font-semibold text-gray-700 dark:text-dark-200">调用示例</span>
            <UiButton size="small" secondary @click="copy(callExample(selected))">复制</UiButton>
          </div>
          <div v-if="exampleOptions.length" class="mb-3 flex flex-wrap gap-1" role="group" aria-label="调用示例类型">
            <button v-for="option in exampleOptions" :key="option.id" type="button"
              :aria-pressed="exampleMode === option.id" @click="exampleMode = option.id"
              class="rounded-lg px-3 py-1.5 text-xs font-medium transition-colors"
              :class="exampleMode === option.id
                ? 'bg-primary-50 text-primary-700 dark:bg-primary-500/15 dark:text-primary-300'
                : 'text-gray-500 hover:bg-gray-100 dark:text-dark-300 dark:hover:bg-dark-700'">
              {{ option.label }}
            </button>
          </div>
          <p v-if="exampleMode === 'audio'" class="mb-2 text-xs leading-relaxed text-gray-500 dark:text-dark-300">
            将 MP3 文件命名为 <code>clip.mp3</code>，替换示例中的 Key，在文件所在目录执行。音频将随请求上传并按输入用量计费。
          </p>
          <pre class="overflow-x-auto whitespace-pre-wrap rounded-xl bg-gray-900 p-3.5 text-xs leading-relaxed text-gray-100 [overflow-wrap:anywhere] dark:bg-black/40"><code>{{ callExample(selected) }}</code></pre>
        </div>
      </div>
      <template #footer>
        <UiSpace justify="end">
          <RouterLink to="/docs/api" class="btn btn-secondary">API 文档</RouterLink>
          <UiButton v-if="selected" secondary @click="toggleCompare(selected)">{{ compareIds.includes(`${selected.provider}:${selected.id}`) ? '移出对比' : '加入对比' }}</UiButton>
          <UiButton @click="selected = null">关闭</UiButton>
        </UiSpace>
      </template>
    </UiModal>
  </div>
</template>

<style scoped>
.catalog-head { @apply flex flex-col-reverse justify-between gap-3 border-b border-gray-200/80 pt-4 dark:border-dark-700 xl:flex-row xl:items-center xl:pt-0; }
.categories { @apply flex gap-5 overflow-x-auto; scrollbar-width: thin; }
.categories button { @apply -mb-px shrink-0 border-b-2 border-transparent py-3 text-sm font-medium text-gray-500 transition-colors hover:text-gray-900 focus-visible:outline-offset-[-2px] dark:text-dark-400 dark:hover:text-white xl:py-4; }
.categories button[aria-pressed="true"] { @apply border-gray-900 font-semibold text-gray-900 dark:border-white dark:text-white; }
.manufacturers { @apply mt-4 hidden flex-wrap gap-1.5 sm:flex; }
.manufacturers button { @apply flex items-center gap-1.5 rounded-lg border border-gray-200 bg-gray-50 px-2.5 py-1.5 text-[13px] font-medium text-gray-700 transition-colors hover:border-gray-300 hover:bg-white hover:text-gray-900 dark:border-dark-700 dark:bg-dark-800 dark:text-dark-300; }
.manufacturers button[aria-pressed="true"] { @apply border-gray-900 bg-gray-900 text-white dark:border-white dark:bg-white dark:text-gray-900; }
.manufacturers button[aria-pressed="true"] span { @apply text-gray-300 dark:text-gray-600; }
.model-card { @apply relative flex flex-col p-4 sm:p-5; transition: border-color 180ms cubic-bezier(0.22, 1, 0.36, 1), box-shadow 180ms cubic-bezier(0.22, 1, 0.36, 1); }
.model-card:hover { @apply border-gray-300 shadow-card-hover dark:border-dark-500; }
.model-logo { @apply grid h-10 w-10 shrink-0 place-items-center rounded-xl border border-gray-200/90 bg-gray-50 dark:border-dark-700 dark:bg-dark-800; }
.model-title { overflow-wrap: anywhere; @apply min-w-0 text-left text-[15px] font-bold tracking-[-0.015em] text-gray-900 hover:text-primary-600 dark:text-white; }
.model-title::after { content: ''; position: absolute; inset: 0; }
.model-card:has(.model-title:focus-visible) { @apply ring-2 ring-primary-500/40; }
.copy-model, .compare-button { @apply relative flex shrink-0 items-center justify-center gap-1 rounded-md text-xs font-medium text-gray-500 transition-colors hover:bg-gray-100 hover:text-gray-900 dark:text-dark-300 dark:hover:bg-dark-800; }
.copy-model { @apply -my-1 h-6 w-6; }
.compare-button { @apply border border-gray-200 bg-white px-2.5 py-1 dark:border-dark-700 dark:bg-dark-800; }
.compare-button[aria-pressed="true"] { @apply border-gray-900 bg-gray-900 text-white dark:border-white dark:bg-white dark:text-gray-900; }
.compare-bar { @apply sticky bottom-3 z-20 mt-4 flex flex-col gap-3 rounded-xl border border-gray-800 bg-gray-900 p-3 text-white shadow-elevated sm:flex-row sm:items-center; }
.compare-chip { @apply inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-md border border-white/15 bg-white/10 px-2.5 py-1 text-xs font-medium text-gray-100 transition-colors hover:bg-white/20; }
@media (max-width: 639px) {
  .compare-bar { @apply items-end; }
  .compare-bar > div:first-child { @apply w-full flex-nowrap; }
}

.model-card-price > span { font-size: 12px; color: #636a75; font-variant-numeric: tabular-nums; }
.model-card-price strong { font-size: 13px; color: #111318; }
.dark .model-card-price strong { color: #f7f7f5; }
</style>
