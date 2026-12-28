<script setup lang="ts">
import { usageSourceLabel } from '../usageSource'
import { computed, onMounted, ref, watch } from 'vue'
import { useMessage } from '../composables/useMessage'
import { api, errMsg } from '../api/client'
import { formatTime, formatTokens, formatUsd } from '../utils'
import MetricCard, { type Metric } from '../components/MetricCard.vue'
import { menuIconPaths } from '../layouts/consoleMenu'
import LazyEChart from '../components/LazyEChart.vue'

interface DailyStat {
  day: string
  requests: number
  inputTokens: number
  outputTokens: number
  cost: number
}

interface ProviderStat {
  provider: string
  requests: number
  tokens: number
  cost: number
}

interface DashboardAccount {
  id: string
  provider: string
  name: string
  status: string
  cooldownUntil: number | null
  tokenExpiresAt: number | null
  lastUsedAt: number | null
  createdAt: number
}

interface DashboardKey {
  id: string
  name: string
  ownerLabel: string | null
  keyPrefix: string
  enabled: boolean
  quotaLimit: number | null
  quotaUsed: number
  lastUsedAt: number | null
  requests: number
  tokens: number
  cost: number
}

interface DashboardRecentLog {
  usageSource?: string
  id: string
  ts: number
  provider: string
  model: string | null
  status: string
  errorCode: string | null
  errorMessage: string | null
  upstreamStatus: number | null
  upstreamRequestId: string | null
  serviceTier: string | null
  reasoningEffort: string | null
  attemptCount: number
  upstreamModel: string | null
  modelMismatch: boolean
  accountId: string | null
  latencyMs: number | null
  firstTokenMs: number | null
  inputTokens: number
  outputTokens: number
  reasoningTokens: number
  cacheCreateTokens: number
  cacheCreate1hTokens?: number
  cacheCreate12hTokens?: number
  cacheReadTokens: number
  cost: number
  baseCost: number
  imageInputTokens: number
  imageOutputTokens: number
  imageCacheReadTokens: number
  imageInputCost: number
  imageOutputCost: number
  imageCacheReadCost: number
  geminiSearchCount?: number
  geminiSearchCost?: number
  imageCount: number
  imageRequestCost: number
  videoSeconds: number
  videoResolution: string | null
  videoCost: number
  billTo: string
  inputCost: number
  outputCost: number
  cacheCreateCost: number
  cacheReadCost: number
  inputPrice: number | null
  outputPrice: number | null
  cacheCreatePrice: number | null
  cacheCreate1hPrice?: number
  cacheCreate12hPrice?: number
  cacheReadPrice: number | null
  apiKeyName: string | null
  accountName: string | null
  requestInput: string | null
  sessionKeyHash: string | null
  sessionSource: string | null
}

interface DashboardOverview {
  totals: {
    keyCount: number
    enabledKeyCount: number
    accountCount: number
    activeAccountCount: number
    coolingAccountCount: number
    disabledAccountCount: number
    errorAccountCount: number
    totalUsers: number
    activeUsers24h: number
    newUsers24h: number
    requestCount: number
    totalTokens: number
    totalCost: number
    requests24h: number
    tokens24h: number
    cost24h: number
    success24h: number
    avgLatencyMs24h: number
    rpm5m: number
    tpm5m: number
    tokens30d: number
    cost30d: number
  }
  daily: DailyStat[]
  byProvider: ProviderStat[]
  accounts: DashboardAccount[]
  keys: DashboardKey[]
}

interface DashboardRecentLogsPage {
  page: number
  pageSize: number
  total: number
  logs: DashboardRecentLog[]
}

const message = useMessage()
const loading = ref(true)
const recentLoading = ref(true)
const dashboard = ref<DashboardOverview | null>(null)
const recentPage = ref(1)
const recentLogs = ref<DashboardRecentLog[]>([])
const recentTotal = ref(0)
const selectedLog = ref<DashboardRecentLog | null>(null)
const recentProviderFilter = ref<string | null>(null)
const recentModelFilter = ref('')
const recentKeyFilter = ref('')
const recentFailureOnly = ref(false)
const recentMismatchOnly = ref(false)
const RECENT_PAGE_SIZE = 10

const emptyTotals: DashboardOverview['totals'] = {
  keyCount: 0,
  enabledKeyCount: 0,
  accountCount: 0,
  activeAccountCount: 0,
  coolingAccountCount: 0,
  disabledAccountCount: 0,
  errorAccountCount: 0,
  totalUsers: 0,
  activeUsers24h: 0,
  newUsers24h: 0,
  requestCount: 0,
  totalTokens: 0,
  totalCost: 0,
  requests24h: 0,
  tokens24h: 0,
  cost24h: 0,
  success24h: 0,
  avgLatencyMs24h: 0,
  rpm5m: 0,
  tpm5m: 0,
  tokens30d: 0,
  cost30d: 0,
}

const providerLabels: Record<string, string> = {
  claude: 'Claude',
  openai: 'OpenAI',
  gemini: 'Gemini',
  antigravity: 'Antigravity（反重力）',
  deepseek: 'DeepSeek',
  xiaomi: 'Xiaomi MiMo',
  zhipu: 'Zhipu GLM',
  qwen: 'Tongyi Qwen',
  kimi: 'Kimi (Moonshot)',
  minimax: 'MiniMax',
  grsai: 'GrsAI',
  sub2api: 'Sub2API',
}

const providerColors: Record<string, string> = {
  claude: '#d97757',
  openai: '#10a37f',
  gemini: '#4285f4',
  antigravity: '#7c3aed',
  deepseek: '#6366f1',
  xiaomi: '#ff6900',
  zhipu: '#7c3aed',
  qwen: '#06b6d4',
  kimi: '#475569',
  sub2api: '#059669',
  grsai: '#0284c7',
}

const totals = computed(() => dashboard.value?.totals ?? emptyTotals)
const providerRows = computed(() => dashboard.value?.byProvider ?? [])

const providerTotal = computed(() => providerRows.value.reduce((sum, row) => sum + row.requests, 0))

const recentProviderOptions = computed(() => {
  const providers = new Set<string>(Object.keys(providerLabels))
  for (const row of providerRows.value) providers.add(row.provider)
  for (const row of recentLogs.value) providers.add(row.provider)
  return Array.from(providers).map((provider) => ({
    label: providerLabel(provider),
    value: provider,
  }))
})

const hasRecentFilters = computed(
  () => !!recentProviderFilter.value || !!recentModelFilter.value.trim() || !!recentKeyFilter.value.trim()
    || recentFailureOnly.value || recentMismatchOnly.value,
)

const recentEmptyText = computed(() => {
  if (recentLoading.value) return '加载中...'
  return hasRecentFilters.value ? '没有匹配的请求记录' : '暂无请求记录'
})

const successRate24h = computed(() => {
  const { requests24h, success24h } = totals.value
  if (requests24h <= 0) return null
  return (success24h / requests24h) * 100
})

const cards = computed<Metric[]>(() => [
  {
    label: '今日请求',
    value: formatNumber(totals.value.requests24h),
    hint: `累计 ${formatNumber(totals.value.requestCount)} 次`,
    icon: 'chart',
  },
  {
    label: '今日 Tokens',
    value: formatTokens(totals.value.tokens24h),
    hint: `今日费用 ${formatCost(totals.value.cost24h)}`,
    icon: 'cube',
  },
  {
    label: '请求速率',
    value: `${formatRate(totals.value.rpm5m)} RPM`,
    hint: `${formatRate(totals.value.tpm5m)} TPM · 近 5 分钟`,
    icon: 'zap',
  },
  {
    label: '平均响应',
    value: formatDuration(totals.value.avgLatencyMs24h),
    hint: successRate24h.value == null ? '暂无今日请求' : `今日成功率 ${successRate24h.value.toFixed(1)}%`,
    icon: 'clock',
  },
])

const resources = computed(() => [
  {
    label: 'API Keys', to: '/keys', icon: menuIconPaths.keys,
    value: formatNumber(totals.value.keyCount),
    hint: `${formatNumber(totals.value.enabledKeyCount)} 个启用`,
  },
  {
    label: '上游账户', to: '/accounts', icon: menuIconPaths.accounts,
    value: formatNumber(totals.value.accountCount),
    hint: `${formatNumber(totals.value.activeAccountCount)} 正常 · ${formatNumber(totals.value.errorAccountCount)} 异常`,
  },
  {
    label: '用户', to: '/users', icon: menuIconPaths.users,
    value: formatNumber(totals.value.totalUsers),
    hint: `今日新增 ${formatNumber(totals.value.newUsers24h)} · 活跃 ${formatNumber(totals.value.activeUsers24h)}`,
  },
  {
    label: '累计 Tokens', to: '/stats', icon: menuIconPaths.stats,
    value: formatTokens(totals.value.totalTokens),
    hint: `累计费用 ${formatCost(totals.value.totalCost)}`,
  },
])

const dailyOption = computed(() => {
  const series = dashboard.value?.daily ?? []
  return {
    grid: { left: 6, right: 8, top: 44, bottom: 8, containLabel: true },
    tooltip: { trigger: 'axis' },
    legend: { left: 0, top: 0, icon: 'circle', itemGap: 18, itemWidth: 8, itemHeight: 8, textStyle: { color: '#49505b', fontSize: 12 } },
    xAxis: {
      type: 'category',
      data: series.map((d) => d.day.slice(5)),
      axisLine: { lineStyle: { color: '#e2e4de' } },
      axisLabel: { color: '#636a75', fontSize: 11 },
    },
    yAxis: [
      {
        type: 'value',
        minInterval: 1,
        axisLabel: { color: '#636a75', fontSize: 11, formatter: formatTokens },
        splitLine: { lineStyle: { color: '#e9ebe5', type: 'dashed' } },
      },
      {
        type: 'value',
        minInterval: 1,
        axisLabel: { color: '#636a75', fontSize: 11, formatter: formatTokens },
        splitLine: { show: false },
      },
    ],
    series: [
      {
        name: '请求',
        type: 'bar',
        data: series.map((d) => d.requests),
        barMaxWidth: 22,
        barWidth: '44%',
        itemStyle: { color: '#1f4fe0', borderRadius: [4, 4, 0, 0] },
      },
      {
        name: 'Tokens',
        type: 'line',
        smooth: true,
        symbol: 'none',
        yAxisIndex: 1,
        data: series.map((d) => d.inputTokens + d.outputTokens),
        lineStyle: { color: '#0d8a7e', width: 2.2 },
        itemStyle: { color: '#0d8a7e' },
      },
    ],
  }
})

const providerOption = computed(() => {
  const rows = providerRows.value
  const data = rows.map((row) => ({
    name: providerLabel(row.provider),
    value: row.requests,
    itemStyle: { color: providerColors[row.provider] ?? '#6366f1' },
  }))
  return {
    tooltip: { trigger: 'item' },
    series: [
      {
        type: 'pie',
        radius: ['69%', '96%'],
        padAngle: rows.length > 1 ? 2 : 0,
        avoidLabelOverlap: true,
        label: { show: false },
        data,
      },
    ],
  }
})

watch(recentPage, () => {
  loadRecentLogs()
})

onMounted(load)

async function load() {
  await Promise.all([loadOverview(), loadRecentLogs()])
}

async function loadOverview() {
  loading.value = true
  try {
    const { data } = await api.get('/admin/overview')
    dashboard.value = data
  } catch (e) {
    message.error(errMsg(e))
  } finally {
    loading.value = false
  }
}

async function loadRecentLogs() {
  recentLoading.value = true
  try {
    const params: Record<string, string | number> = {
      page: recentPage.value,
      pageSize: RECENT_PAGE_SIZE,
    }
    if (recentProviderFilter.value) params.provider = recentProviderFilter.value
    if (recentModelFilter.value.trim()) params.model = recentModelFilter.value.trim()
    if (recentKeyFilter.value.trim()) params.key = recentKeyFilter.value.trim()
    if (recentFailureOnly.value) params.status = 'error'
    if (recentMismatchOnly.value) params.modelMismatch = 'true'
    const { data } = await api.get<DashboardRecentLogsPage>('/admin/overview/recent-logs', {
      params,
    })
    recentLogs.value = data.logs
    recentTotal.value = data.total
  } catch (e) {
    message.error(errMsg(e))
  } finally {
    recentLoading.value = false
  }
}

function applyRecentFilters() {
  if (recentPage.value === 1) {
    loadRecentLogs()
    return
  }
  recentPage.value = 1
}

function resetRecentFilters() {
  recentProviderFilter.value = null
  recentModelFilter.value = ''
  recentKeyFilter.value = ''
  recentFailureOnly.value = false
  recentMismatchOnly.value = false
  applyRecentFilters()
}

function formatNumber(n: number): string {
  return Math.round(n).toLocaleString('en-US')
}

function formatRate(n: number): string {
  const value = Number.isFinite(n) ? n : 0
  const abs = Math.abs(value)
  if (abs > 0 && abs < 10) return value.toFixed(1).replace(/\.0$/, '')
  return formatTokens(value)
}

function formatCost(c: number): string {
  return `$${c.toFixed(c < 1 ? 4 : 2)}`
}

function formatDuration(ms: number): string {
  if (!ms || ms <= 0) return '—'
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)}s`
  return `${formatNumber(ms)} ms`
}

function providerLabel(provider: string): string {
  return providerLabels[provider] ?? provider
}

function providerStyle(provider: string) {
  return { '--provider-color': providerColors[provider] ?? '#6366f1' }
}

function logStatusLabel(status: string): string {
  const labels: Record<string, string> = {
    success: '成功',
    rate_limited: '限流',
    error: '错误',
    failed: '失败',
  }
  return labels[status] ?? status
}

function logStatusType(status: string) {
  if (status === 'success') return 'success'
  if (status === 'rate_limited') return 'warning'
  if (status === 'error' || status === 'failed') return 'error'
  return 'default'
}

function latencyLabel(ms: number | null): string {
  return ms == null ? '-' : `${ms}ms`
}

function logTokens(row: DashboardRecentLog): number {
  return row.inputTokens + row.outputTokens + row.cacheCreateTokens + row.cacheReadTokens + (row.imageInputTokens ?? 0) + (row.imageOutputTokens ?? 0) + (row.imageCacheReadTokens ?? 0)
}

function logCacheTokens(row: DashboardRecentLog): number {
  return row.cacheCreateTokens + row.cacheReadTokens + (row.imageCacheReadTokens ?? 0)
}

function hasCacheTokens(row: DashboardRecentLog): boolean {
  return logCacheTokens(row) > 0
}

/** Cost line items run well below a cent, so delegate to the adaptive formatter
 * rather than a fixed 6 decimals (which renders them all as $0.000000). */
function formatLogCost(cost: number): string {
  return formatUsd(cost)
}

function formatTokenPrice(price: number | null): string {
  if (price == null) return '—'
  return `$${price.toFixed(price < 1 ? 4 : 2)} / 1M Token`
}

function costMultiplier(row: DashboardRecentLog): string {
  if (!row.baseCost || row.baseCost <= 0) return '1x'
  const multiplier = row.cost / row.baseCost
  return `${multiplier.toFixed(multiplier < 0.01 ? 4 : 3).replace(/0+$/, '').replace(/\.$/, '')}x`
}

function billingLabel(row: DashboardRecentLog): string {
  if (row.billTo === 'subscription') return 'Subscription'
  return 'Balance'
}

function costBreakdown(row: DashboardRecentLog): { label: string; value: string; tone?: string }[] {
  if (row.provider === 'grsai') return [{ label: row.videoSeconds > 0 ? `视频生成 (${row.videoResolution} / ${row.videoSeconds} 秒)` : '图片生成', value: formatLogCost(row.baseCost) }]
  const rows = [
    { label: '输入费用', value: formatLogCost(row.inputCost) },
    { label: '输出费用', value: formatLogCost(row.outputCost) },
  ]
  if (row.geminiSearchCount) rows.push({ label: `Google 搜索（${row.geminiSearchCount} 次）`, value: formatLogCost(row.geminiSearchCost ?? 0) })
  if (row.cacheCreateCost > 0) rows.push({ label: '缓存写入费用', value: formatLogCost(row.cacheCreateCost) })
  if (row.cacheReadCost > 0) rows.push({ label: '缓存读取费用', value: formatLogCost(row.cacheReadCost) })
  if (row.imageRequestCost > 0) rows.push({ label: `图片生成（${row.imageCount} 张）`, value: formatLogCost(row.imageRequestCost) })
  if (row.imageInputCost > 0) rows.push({ label: '图片输入费用', value: formatLogCost(row.imageInputCost) })
  if (row.imageOutputCost > 0) rows.push({ label: '图片输出费用', value: formatLogCost(row.imageOutputCost) })
  if (row.imageCacheReadCost > 0) rows.push({ label: '图片缓存费用', value: formatLogCost(row.imageCacheReadCost) })
  return rows
}

function cacheWriteLabels(row: DashboardRecentLog) {
  if (row.cacheCreate12hTokens !== undefined) return { short: '30 分钟', long: '12 小时', tokens: row.cacheCreate12hTokens }
  if (row.cacheCreate1hTokens !== undefined) return { short: '5 分钟', long: '1 小时', tokens: row.cacheCreate1hTokens }
}

function tokenBreakdown(row: DashboardRecentLog): { label: string; value: number }[] {
  const rows = [
    { label: '输入', value: row.inputTokens },
    { label: '输出', value: row.outputTokens },
  ]
  // Reasoning is a subset of / alongside output; only show when present.
  if (row.reasoningTokens > 0) rows.push({ label: '推理', value: row.reasoningTokens })
  if (row.imageInputTokens > 0) rows.push({ label: '图片输入', value: row.imageInputTokens })
  if (row.imageOutputTokens > 0) rows.push({ label: '图片输出', value: row.imageOutputTokens })
  if (row.imageCacheReadTokens > 0) rows.push({ label: '图片缓存', value: row.imageCacheReadTokens })
  const cacheWrite = cacheWriteLabels(row)
  if (!cacheWrite) {
    rows.push({ label: '缓存创建', value: row.cacheCreateTokens })
  } else {
    rows.push(
      { label: `${cacheWrite.short}缓存写入`, value: row.cacheCreateTokens - cacheWrite.tokens },
      { label: `${cacheWrite.long}缓存写入`, value: cacheWrite.tokens },
    )
  }
  rows.push({ label: '缓存读取', value: row.cacheReadTokens })
  return rows
}

function openRequestInput(row: DashboardRecentLog) {
  selectedLog.value = row
}
</script>

<template>
  <div class="overview-page grid min-w-0 grid-cols-1 gap-4">
    <div class="grid grid-cols-2 gap-2.5 sm:gap-4 lg:grid-cols-4">
      <MetricCard v-for="card in cards" :key="card.label" :metric="card" :loading="loading" />
    </div>
    <div class="grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(292px,1fr)]">
      <UiCard>
        <div class="mb-4 flex items-start justify-between gap-3">
          <div>
            <h2 class="font-semibold">流量趋势</h2>
            <p class="mt-1 text-xs text-gray-500">近 14 天请求与 Token 用量</p>
          </div>
          <UiButton size="small" :loading="loading" @click="load">
            <svg v-if="!loading" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
              <path d="M20 11a8 8 0 0 0-15-3m-1-5v6h6m-6 4a8 8 0 0 0 15 3m1 5v-6h-6"/>
            </svg>
            刷新
          </UiButton>
        </div>
        <LazyEChart v-if="dashboard?.daily.some(day => day.requests > 0)" :option="dailyOption" height="286px" />
        <div v-else class="grid h-72 place-items-center text-sm text-gray-500">{{ loading ? '正在加载…' : '近 14 天暂无请求' }}</div>
      </UiCard>

      <UiCard>
        <h2 class="font-semibold">服务商占比</h2>
        <p class="mt-1 text-xs text-gray-500">近 30 天 · 含文本、图片和视频请求</p>
        <template v-if="providerTotal">
          <div class="relative my-3">
            <LazyEChart :option="providerOption" height="156px" />
            <div class="pointer-events-none absolute inset-0 grid place-content-center text-center">
              <strong class="text-lg font-semibold" :title="formatNumber(providerTotal)">{{ providerTotal >= 1000000 ? formatTokens(providerTotal) : formatNumber(providerTotal) }}</strong>
              <span class="text-xs text-gray-500">请求总数</span>
            </div>
          </div>
          <div class="max-h-32 overflow-y-auto" aria-label="各服务商请求数">
            <div v-for="row in providerRows" :key="row.provider" class="flex items-center gap-2 py-1.5 text-[13px] tabular-nums">
              <span class="h-2 w-2 shrink-0 rounded-full" :style="{ background: providerColors[row.provider] ?? '#6366f1' }" />
              <span class="mr-auto truncate text-gray-600 dark:text-dark-300">{{ providerLabel(row.provider) }}</span>
              <strong class="font-medium">{{ formatNumber(row.requests) }}</strong>
              <span class="w-14 text-right text-gray-500">{{ (row.requests / providerTotal * 100).toFixed(1) }}%</span>
            </div>
          </div>
        </template>
        <div v-else class="grid h-44 place-items-center text-sm text-gray-500 lg:h-72">{{ loading ? '正在加载…' : '近 30 天暂无请求' }}</div>
      </UiCard>
    </div>
    <div class="resource-list card">
      <router-link v-for="item in resources" :key="item.to" :to="item.to">
        <div class="flex items-center gap-2 text-[13px] font-medium">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linejoin="round" aria-hidden="true"><path :d="item.icon"/></svg>
          {{ item.label }}
        </div>
        <strong>{{ loading ? '—' : item.value }}</strong>
        <small>{{ loading ? '正在加载…' : item.hint }}</small>
      </router-link>
    </div>

    <UiCard class="surface-card h-full" :bordered="false">
      <div class="flex items-start justify-between gap-3.5 mb-4 max-md:flex-col max-md:items-start">
        <div>
          <h3 class="text-gray-900 text-base font-semibold m-0">使用记录</h3>
          <span class="block mt-1 text-gray-500 text-xs">最近调用的 Key、账号、模型、Token、费用和耗时</span>
        </div>
        <div class="flex items-center gap-3 max-md:w-full max-md:justify-between">
          <UiButton size="small" quaternary :loading="recentLoading" @click="loadRecentLogs">刷新</UiButton>
          <router-link class="text-primary-600 text-[13px] font-semibold no-underline hover:underline" to="/stats">详细统计</router-link>
        </div>
      </div>

      <div class="mb-4 grid items-end gap-3 rounded-xl border border-gray-200 bg-gray-50 p-3.5 dark:border-dark-700 dark:bg-dark-800/60 md:grid-cols-[minmax(150px,0.75fr)_minmax(180px,1fr)_minmax(180px,1fr)_auto]">
        <label class="grid gap-1.5 text-xs font-semibold text-gray-600 dark:text-dark-300">
          模型厂商
          <UiSelect
            v-model:value="recentProviderFilter"
            :options="recentProviderOptions"
            clearable
            placeholder="全部厂商"
          />
        </label>
        <label class="grid gap-1.5 text-xs font-semibold text-gray-600 dark:text-dark-300">
          具体模型
          <UiInput
            v-model:value="recentModelFilter"
            placeholder="输入模型名称"
            @keyup.enter="applyRecentFilters"
          />
        </label>
        <label class="grid gap-1.5 text-xs font-semibold text-gray-600 dark:text-dark-300">
          Key
          <UiInput
            v-model:value="recentKeyFilter"
            placeholder="输入 Key 名称或前缀"
            @keyup.enter="applyRecentFilters"
          />
        </label>
        <div class="flex items-center justify-end gap-2 max-md:justify-start">
          <UiButton size="small" type="primary" :loading="recentLoading" @click="applyRecentFilters">查询</UiButton>
          <UiButton size="small" quaternary :disabled="!hasRecentFilters" @click="resetRecentFilters">重置</UiButton>
        </div>
        <div class="flex flex-wrap items-center gap-2 md:col-span-full">
          <button type="button" class="rounded-lg border px-3 py-1.5 text-xs font-semibold transition-colors" :class="recentFailureOnly ? 'border-red-300 bg-red-50 text-red-700' : 'border-gray-200 bg-white text-gray-600 hover:border-gray-300 hover:text-gray-900 dark:border-dark-600 dark:bg-dark-800 dark:text-dark-300'" @click="recentFailureOnly = !recentFailureOnly; applyRecentFilters()">仅看失败</button>
          <button type="button" class="rounded-lg border px-3 py-1.5 text-xs font-semibold transition-colors" :class="recentMismatchOnly ? 'border-amber-300 bg-amber-50 text-amber-800' : 'border-gray-200 bg-white text-gray-600 hover:border-gray-300 hover:text-gray-900 dark:border-dark-600 dark:bg-dark-800 dark:text-dark-300'" @click="recentMismatchOnly = !recentMismatchOnly; applyRecentFilters()">模型不一致</button>
        </div>
      </div>

      <div v-if="recentLogs.length" class="min-w-0 space-y-3">
        <div class="overflow-hidden rounded-xl border border-gray-200 divide-y divide-gray-100 bg-white dark:border-dark-700 dark:divide-dark-800 dark:bg-dark-900">
          <div
            v-for="row in recentLogs"
            :key="row.id"
            class="grid items-center gap-3 px-4 py-3 tabular-nums transition-colors hover:bg-gray-50/70 dark:hover:bg-dark-800/40 grid-cols-[76px_minmax(0,0.95fr)_minmax(0,1.05fr)_minmax(0,1.2fr)_minmax(0,0.8fr)_minmax(0,0.82fr)_minmax(0,0.8fr)_auto] max-xl:grid-cols-[minmax(0,1fr)_auto] max-xl:items-start"
          >
          <div class="flex flex-col items-start gap-[7px] min-w-0">
            <UiTag size="small" :type="logStatusType(row.status)" :bordered="false">
              {{ logStatusLabel(row.status) }}
            </UiTag>
            <UiTag v-if="row.modelMismatch" size="small" type="warning" :bordered="false">模型异常</UiTag>
          </div>

          <div class="grid gap-1 min-w-0 max-xl:col-span-full">
            <div class="truncate text-accent-900/50 text-[11px] font-[650]">API Key</div>
            <strong class="truncate text-accent-900 text-[13px] font-[780]">{{ row.apiKeyName || '-' }}</strong>
            <span class="truncate text-accent-900/50 text-xs">{{ row.accountName || '-' }}</span>
          </div>

          <div class="grid gap-1 min-w-0 max-xl:col-span-full" :style="providerStyle(row.provider)">
            <span class="w-fit px-[7px] py-0.5 rounded-full text-[11px] font-extrabold text-[var(--provider-color)] bg-[color-mix(in_srgb,var(--provider-color)_10%,white)]">{{ providerLabel(row.provider) }}</span>
            <strong class="truncate text-accent-900 text-[13px] font-[780]">{{ row.model || '(unknown model)' }}</strong>
          </div>

          <div class="min-w-0 max-xl:col-span-full">
            <div class="flex items-center gap-2 min-w-0 flex-wrap">
              <span v-if="row.usageSource === 'missing' || row.usageSource === 'partial'" class="text-xs text-amber-700">{{ usageSourceLabel(row.usageSource) }}</span>
              <span v-if="row.videoSeconds > 0" class="text-xs font-semibold text-violet-600">视频 {{ row.videoSeconds }} 秒 · {{ row.videoResolution }}</span>
              <span v-else-if="row.provider === 'grsai' && row.imageCount > 0" class="text-xs font-semibold text-violet-600">图片 {{ row.imageCount }} 张</span>
              <span class="inline-flex items-center gap-1 min-w-0 text-xs font-[760] whitespace-nowrap text-emerald-600">
                <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M12 5v14m0 0 6-6m-6 6-6-6" />
                </svg>
                {{ formatNumber(row.inputTokens + (row.imageInputTokens ?? 0)) }}
              </span>
              <span class="inline-flex items-center gap-1 min-w-0 text-xs font-[760] whitespace-nowrap text-violet-600">
                <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M12 19V5m0 0 6 6m-6-6-6 6" />
                </svg>
                {{ formatNumber(row.outputTokens + (row.imageOutputTokens ?? 0)) }}
              </span>
              <UiTooltip>
                <template #trigger>
                  <button class="inline-grid w-[18px] h-[18px] p-0 place-items-center border-0 rounded-full text-accent-900/40 bg-accent-900/6 cursor-help hover:text-blue-600 hover:bg-blue-600/12" type="button" aria-label="Token 明细">
                    <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <path d="M12 17v-5" />
                      <path d="M12 8h.01" />
                      <path d="M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z" />
                    </svg>
                  </button>
                </template>
                <div class="grid gap-[5px] min-w-[150px]">
                  <div v-for="item in tokenBreakdown(row)" :key="item.label" class="flex items-center justify-between gap-4 text-xs">
                    <span>{{ item.label }}</span>
                    <strong>{{ formatNumber(item.value) }}</strong>
                  </div>
                  <div class="flex items-center justify-between gap-4 text-xs pt-[5px] border-t border-white/15">
                    <span>总计</span>
                    <strong>{{ formatNumber(logTokens(row)) }}</strong>
                  </div>
                </div>
              </UiTooltip>
            </div>
            <div v-if="hasCacheTokens(row)" class="flex flex-wrap items-center gap-2 min-w-0 mt-1">
              <span v-if="row.imageCacheReadTokens > 0" class="text-xs font-[760] text-sky-600">图片缓存 {{ formatNumber(row.imageCacheReadTokens) }}</span>
              <span v-if="row.cacheReadTokens > 0" class="inline-flex items-center gap-1 min-w-0 text-xs font-[760] whitespace-nowrap text-sky-600">
                <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M5 8h14M5 8a2 2 0 1 1 0-4h14a2 2 0 1 1 0 4M5 8v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8m-9 4h4" />
                </svg>
                {{ formatNumber(row.cacheReadTokens) }}
              </span>
              <span v-if="row.cacheCreateTokens > 0" class="inline-flex items-center gap-1 min-w-0 text-xs font-[760] whitespace-nowrap text-amber-600">
                <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M12 20h9" />
                  <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4 12.5-12.5Z" />
                </svg>
                {{ formatNumber(row.cacheCreateTokens) }}
              </span>
            </div>
            <div v-else class="text-accent-900/50 text-xs">总计 {{ formatNumber(logTokens(row)) }}</div>
          </div>

          <div class="grid gap-1 min-w-0 max-xl:col-span-full">
            <div class="truncate text-accent-900/50 text-[11px] font-[650]">费用</div>
            <div class="flex items-center gap-2 min-w-0">
              <strong class="truncate text-green-600 text-[13px] font-extrabold">{{ formatLogCost(row.cost) }}</strong>
              <UiTooltip>
                <template #trigger>
                  <button class="inline-grid w-[18px] h-[18px] p-0 place-items-center border-0 rounded-full text-accent-900/40 bg-accent-900/6 cursor-help hover:text-blue-600 hover:bg-blue-600/12" type="button" aria-label="费用明细">
                    <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <path d="M12 17v-5" />
                      <path d="M12 8h.01" />
                      <path d="M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z" />
                    </svg>
                  </button>
                </template>
                <div class="grid gap-[7px] min-w-[260px] text-slate-50">
                  <div class="mb-0.5 text-slate-50 text-sm font-[850]">费用明细</div>
                  <div v-for="item in costBreakdown(row)" :key="item.label" class="flex items-center justify-between gap-[18px] text-xs leading-[1.15] text-slate-400">
                    <span>{{ item.label }}</span>
                    <strong class="text-slate-50 font-extrabold whitespace-nowrap">{{ item.value }}</strong>
                  </div>
                  <div class="flex items-center justify-between gap-[18px] text-xs leading-[1.15] text-slate-400">
                    <span>输入单价</span>
                    <strong class="text-cyan-300 font-extrabold whitespace-nowrap">{{ formatTokenPrice(row.inputPrice) }}</strong>
                  </div>
                  <div class="flex items-center justify-between gap-[18px] text-xs leading-[1.15] text-slate-400">
                    <span>输出单价</span>
                    <strong class="text-cyan-300 font-extrabold whitespace-nowrap">{{ formatTokenPrice(row.outputPrice) }}</strong>
                  </div>
                  <div v-if="cacheWriteLabels(row) || (row.cacheCreatePrice && row.cacheCreatePrice > 0)" class="flex items-center justify-between gap-[18px] text-xs leading-[1.15] text-slate-400">
                    <span>{{ cacheWriteLabels(row)?.short }}缓存写入单价</span>
                    <strong class="text-cyan-300 font-extrabold whitespace-nowrap">{{ formatTokenPrice(row.cacheCreatePrice) }}</strong>
                  </div>
                  <div v-if="row.cacheCreate12hPrice !== undefined || row.cacheCreate1hPrice !== undefined" class="flex items-center justify-between gap-[18px] text-xs leading-[1.15] text-slate-400">
                    <span>{{ cacheWriteLabels(row)?.long }}缓存写入单价</span>
                    <strong class="text-cyan-300 font-extrabold whitespace-nowrap">{{ formatTokenPrice(row.cacheCreate12hPrice ?? row.cacheCreate1hPrice ?? null) }}</strong>
                  </div>
                  <div v-if="row.cacheReadPrice && row.cacheReadPrice > 0" class="flex items-center justify-between gap-[18px] text-xs leading-[1.15] text-slate-400">
                    <span>缓存读取单价</span>
                    <strong class="text-cyan-300 font-extrabold whitespace-nowrap">{{ formatTokenPrice(row.cacheReadPrice) }}</strong>
                  </div>
                  <div class="h-px my-[3px] bg-slate-400/30" />
                  <div class="flex items-center justify-between gap-[18px] text-xs leading-[1.15] text-slate-400">
                    <span>服务档位</span>
                    <strong class="text-cyan-300 font-extrabold whitespace-nowrap">{{ row.serviceTier === 'fast' ? 'Fast' : 'Standard' }}</strong>
                  </div>
                  <div class="flex items-center justify-between gap-[18px] text-xs leading-[1.15] text-slate-400">
                    <span>倍率</span>
                    <strong class="text-blue-400 font-extrabold whitespace-nowrap">{{ costMultiplier(row) }}</strong>
                  </div>
                  <div class="flex items-center justify-between gap-[18px] text-xs leading-[1.15] text-slate-400">
                    <span>原始</span>
                    <strong class="text-slate-50 font-extrabold whitespace-nowrap">{{ formatLogCost(row.baseCost) }}</strong>
                  </div>
                  <div class="h-px my-[3px] bg-slate-400/30" />
                  <div class="flex items-center justify-between gap-[18px] text-xs leading-[1.15] text-slate-400">
                    <span>预算</span>
                    <strong class="text-slate-50 font-extrabold whitespace-nowrap">{{ billingLabel(row) }}</strong>
                  </div>
                  <div class="flex items-center justify-between gap-[18px] text-xs leading-[1.15] text-slate-400">
                    <span>计费</span>
                    <strong class="text-green-400 text-[13px] font-extrabold whitespace-nowrap">{{ formatLogCost(row.cost) }}</strong>
                  </div>
                </div>
              </UiTooltip>
            </div>
          </div>

          <div class="grid grid-cols-2 gap-2 max-xl:col-span-full">
            <div class="grid gap-[3px] min-w-0">
              <span class="truncate text-accent-900/50 text-[11px] font-[650]">首 Token</span>
              <strong class="truncate text-accent-900/70 text-xs font-[760]">{{ latencyLabel(row.firstTokenMs) }}</strong>
            </div>
            <div class="grid gap-[3px] min-w-0">
              <span class="truncate text-accent-900/50 text-[11px] font-[650]">耗时</span>
              <strong class="truncate text-accent-900/70 text-xs font-[760]">{{ latencyLabel(row.latencyMs) }}</strong>
            </div>
          </div>

          <div class="grid gap-1 min-w-0 max-xl:col-span-full">
            <div class="truncate text-accent-900/50 text-[11px] font-[650]">时间</div>
            <strong class="truncate text-accent-900 text-[13px] font-[780]">{{ formatTime(row.ts) }}</strong>
          </div>

          <UiButton class="justify-self-end max-xl:col-start-2 max-xl:row-start-1" size="small" secondary @click="openRequestInput(row)">查看</UiButton>
        </div>
        </div>
        <div class="flex justify-end pt-0.5">
          <UiPagination
            v-model:page="recentPage"
            :page-size="RECENT_PAGE_SIZE"
            :item-count="recentTotal"
            :disabled="recentLoading"
          />
        </div>
      </div>
      <div v-else class="grid place-items-center min-h-[150px] border border-dashed border-accent-900/15 rounded-[14px] text-accent-900/40 bg-accent-50 text-[13px]">{{ recentEmptyText }}</div>
    </UiCard>

    <UiModal
      :show="!!selectedLog"
      title="请求输入"
      width="min(760px, calc(100vw - 32px))"
      @update:show="(shown: boolean) => { if (!shown) selectedLog = null }"
    >
      <p v-if="selectedLog" class="mb-3 text-sm text-accent-900/70">用量来源：{{ usageSourceLabel(selectedLog.usageSource) }}<span v-if="selectedLog.usageSource === 'missing'"> · 上游未报告用量，未按估算 token 扣费</span></p>
      <div v-if="selectedLog?.status !== 'success' || selectedLog?.modelMismatch" class="grid grid-cols-2 gap-2 mb-3 text-xs">
        <div class="grid gap-1 rounded-lg border border-red-200 bg-red-50 px-3 py-2">
          <span class="text-red-700/70 font-[650]">失败原因</span>
          <strong class="font-[780] text-red-800">{{ selectedLog?.errorCode || '未知错误' }} · HTTP {{ selectedLog?.upstreamStatus || '—' }}</strong>
          <span class="text-red-700">{{ selectedLog?.errorMessage || '未记录错误消息' }}</span>
        </div>
        <div class="grid gap-1 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2">
          <span class="text-amber-700/70 font-[650]">上游审计</span>
          <strong class="font-[780] text-amber-900">尝试 {{ selectedLog?.attemptCount }} 次 · 账号 {{ selectedLog?.accountId || '—' }}</strong>
          <span class="text-amber-800">声明模型：{{ selectedLog?.upstreamModel || '未声明' }}</span>
          <span v-if="selectedLog?.upstreamRequestId" class="text-amber-800 break-all">上游请求 ID：{{ selectedLog.upstreamRequestId }}</span>
          <span v-if="selectedLog?.serviceTier || selectedLog?.reasoningEffort" class="text-amber-800">服务层级：{{ selectedLog.serviceTier || '未报告' }} · 推理强度：{{ selectedLog.reasoningEffort === 'persistent' ? '持续推理（Persistent）' : selectedLog.reasoningEffort || '默认' }}</span>
        </div>
      </div>
      <div v-if="selectedLog?.sessionKeyHash" class="grid grid-cols-2 gap-2 mb-3 text-xs">
        <div class="grid gap-1 rounded-lg border border-accent-900/10 bg-accent-50 px-3 py-2">
          <span class="text-accent-900/50 font-[650]">会话 Hash</span>
          <strong class="font-[780] text-accent-900">{{ selectedLog.sessionKeyHash }}</strong>
        </div>
        <div class="grid gap-1 rounded-lg border border-accent-900/10 bg-accent-50 px-3 py-2">
          <span class="text-accent-900/50 font-[650]">会话来源</span>
          <strong class="font-[780] text-accent-900">{{ selectedLog.sessionSource || '未知' }}</strong>
        </div>
      </div>
      <UiInput
        :value="selectedLog?.requestInput || '未记录输入内容'"
        type="textarea"
        readonly
        :autosize="{ minRows: 12, maxRows: 22 }"
      />
    </UiModal>
  </div>
</template>

<style scoped>
.overview-page > * { min-width: 0; }
.resource-list { @apply grid grid-cols-2 overflow-hidden lg:grid-cols-4; }
.resource-list a { @apply min-w-0 p-4 text-gray-600 transition-colors hover:bg-gray-50 hover:text-gray-900 focus-visible:outline-offset-[-2px] dark:text-dark-300 dark:hover:bg-dark-800 sm:px-5; }
.resource-list a + a { @apply border-gray-100 dark:border-dark-700 lg:border-l; }
.resource-list strong { @apply my-1.5 block text-xl font-bold tracking-[-0.02em] tabular-nums text-gray-900 dark:text-white; overflow-wrap: anywhere; }
.resource-list small { @apply block text-xs text-gray-500 dark:text-dark-400; }
@media (max-width: 1023px) {
  .resource-list a:nth-child(even) { border-left-width: 1px; }
  .resource-list a:nth-child(n+3) { border-top-width: 1px; }
}
</style>
