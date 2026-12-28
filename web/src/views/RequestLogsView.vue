<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { api, errMsg } from '../api/client'
import { calendarDayRangeMs, formatTime, formatUsd } from '../utils'
import { formatSubscriptionUsage } from '../billing'
import { logStatusLabel, logUsageLabel, safeResultUrl, type RequestLog, type RequestLogsPage } from '../requestLogs'
import { useMessage } from '../composables/useMessage'

const route = useRoute()
const message = useMessage()
const isAdmin = computed(() => route.meta.role === 'admin')
const endpoint = computed(() => isAdmin.value ? '/admin/logs' : '/users/logs')
const rows = ref<RequestLog[]>([])
const manufacturers = ref<RequestLogsPage['manufacturers']>([])
const total = ref(0)
const page = ref(1)
const pageSize = 20
const loading = ref(false)
const error = ref('')
const autoRefresh = ref(true)
const lastUpdated = ref<number | null>(null)
const manufacturer = ref<string | null>(null)
const kind = ref<string | null>(null)
const status = ref<string | null>(null)
const model = ref('')
const key = ref('')
const dateFrom = ref('')
const dateEnd = ref('')
const advanced = ref(false)
const requestId = ref('')
const userFilter = ref('')
const accountFilter = ref('')
const selected = ref<RequestLog | null>(null)
const appliedFilters = ref<Record<string, unknown>>({})
let controller: AbortController | null = null
let version = 0
let pending = false
let timer: ReturnType<typeof setInterval> | undefined

const kindOptions = [{ value: 'text', label: '对话' }, { value: 'image', label: '图片' }, { value: 'video', label: '视频' }]
const statusOptions = [{ value: 'running', label: '生成中（含提交中）' }, { value: 'settling', label: '结算中' }, { value: 'success', label: '成功' }, { value: 'error', label: '失败' }]
const kindLabel = (value: string) => kindOptions.find(item => item.value === value)?.label ?? value
const manufacturerLabel = (value: string) => manufacturers.value.find(item => item.value === value)?.label ?? '未知厂家'
const resultLinks = computed(() => (selected.value?.results ?? []).flatMap(result => {
  const url = safeResultUrl(result.url)
  return url ? [url] : []
}))

async function load(quiet = false) {
  const currentVersion = ++version
  controller?.abort()
  controller = new AbortController()
  const signal = controller.signal
  pending = true
  if (!quiet) loading.value = true
  const params: Record<string, unknown> = { ...appliedFilters.value, page: page.value, pageSize }
  try {
    const { data } = await api.get<RequestLogsPage>(endpoint.value, { params, signal })
    if (currentVersion !== version) return
    rows.value = data.logs
    manufacturers.value = data.manufacturers
    total.value = data.total
    error.value = ''
    lastUpdated.value = Date.now()
    if (selected.value) {
      const selectedId = selected.value.id
      const visible = data.logs.find(row => row.id === selectedId)
      if (visible) selected.value = visible
      else {
        // A completed task drops out of a "generating" filter. Keep its open
        // detail current instead of leaving the modal stuck in the old state.
        const detail = await api.get<RequestLogsPage>(endpoint.value, { params: { id: selectedId, pageSize: 1 }, signal })
        if (currentVersion === version && selected.value?.id === selectedId) selected.value = detail.data.logs[0] ?? null
      }
    }
    const maxPage = Math.max(1, Math.ceil(data.total / pageSize))
    if (page.value > maxPage) page.value = maxPage
  } catch (e) {
    if (!signal.aborted && currentVersion === version) error.value = errMsg(e, '日志加载失败')
  } finally {
    if (currentVersion === version) { loading.value = false; pending = false }
  }
}

function applyFilters() {
  if (dateFrom.value && dateEnd.value && dateFrom.value > dateEnd.value) { message.warning('开始日期不能晚于结束日期'); return }
  const params: Record<string, unknown> = {}
  if (requestId.value.trim()) params.id = requestId.value.trim()
  if (isAdmin.value && userFilter.value.trim()) params.user = userFilter.value.trim()
  if (isAdmin.value && accountFilter.value.trim()) params.account = accountFilter.value.trim()
  if (manufacturer.value) params.manufacturer = manufacturer.value
  if (kind.value) params.kind = kind.value
  if (status.value) params.status = status.value
  if (model.value.trim()) params.model = model.value.trim()
  if (key.value.trim()) params.key = key.value.trim()
  if (dateFrom.value) params.startDate = calendarDayRangeMs(dateFrom.value)[0]
  if (dateEnd.value) params.endDate = calendarDayRangeMs(dateEnd.value)[1]
  appliedFilters.value = params
  if (page.value === 1) void load()
  else page.value = 1
}

function resetFilters() {
  manufacturer.value = null; kind.value = null; status.value = null
  model.value = ''; key.value = ''; dateFrom.value = ''; dateEnd.value = ''
  requestId.value = ''; userFilter.value = ''; accountFilter.value = ''
  applyFilters()
}

function costLabel(row: RequestLog) {
  if (row.subscriptionPoints != null) return formatSubscriptionUsage(row.subscriptionPoints)
  return row.cost == null ? (row.status === 'error' ? '—' : '未结算') : formatUsd(row.cost)
}

function durationLabel(row: RequestLog) {
  return `${(row.latencyMs / 1000).toFixed(1)} 秒`
}

function errorSummary(row: RequestLog) {
  if (row.status !== 'error') return ''
  if (row.errorCode === 'no_available_account') return '暂无可用渠道，请稍后重试'
  if (row.errorCode === 'request_interrupted') return '生成中断，请重新发起'
  if (/rate|quota/.test(row.errorCode || '')) return '调用达到限额，请稍后重试'
  if (/violation|policy/.test(row.errorCode || '')) return '请求被拒绝，请查看详情'
  return '调用失败，请查看详情'
}

async function copyRequestId() {
  if (!selected.value) return
  try { await navigator.clipboard.writeText(selected.value.id); message.success('请求 ID 已复制') }
  catch { message.warning('复制失败，请手动复制请求 ID') }
}

watch(page, () => void load())
watch(endpoint, () => { selected.value = null; rows.value = []; applyFilters() })
onMounted(() => {
  void load()
  timer = setInterval(() => {
    if (autoRefresh.value && !pending && document.visibilityState === 'visible') void load(true)
  }, 5_000)
})
onBeforeUnmount(() => { ++version; controller?.abort(); clearInterval(timer) })
</script>

<template>
  <div class="logs-page">
    <UiCard :bordered="false" class="surface-card">
      <div class="logs-heading">
        <h2>筛选记录</h2>
        <div class="logs-actions">
          <label class="refresh-toggle"><input v-model="autoRefresh" type="checkbox" />自动刷新 · 5 秒</label>
          <UiButton size="small" :loading="loading" @click="load()">刷新</UiButton>
        </div>
      </div>
      <form class="logs-filters" @submit.prevent="applyFilters">
        <label><span>模型</span><UiInput v-model:value="model" placeholder="模型名称或调用别名" /></label>
        <label><span>状态</span><UiSelect v-model:value="status" :options="statusOptions" clearable aria-label="调用状态" placeholder="全部状态" /></label>
        <div class="filter-actions"><UiButton type="primary" native-type="submit">查询</UiButton><UiButton @click="resetFilters">重置</UiButton><UiButton quaternary :aria-expanded="advanced" @click="advanced = !advanced">
          {{ advanced ? '收起筛选' : '高级筛选' }}
          <svg width="14" height="14" viewBox="0 0 24 24" stroke="currentColor" fill="none" stroke-width="2" :class="advanced && 'rotate-180'" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
        </UiButton></div>
        <div v-if="advanced" class="advanced-filters">
          <label><span>模型厂家</span><UiSelect v-model:value="manufacturer" :options="manufacturers" clearable aria-label="模型厂家" placeholder="全部厂家" /></label>
          <label><span>调用类型</span><UiSelect v-model:value="kind" :options="kindOptions" clearable aria-label="调用类型" placeholder="全部类型" /></label>
          <label><span>API Key</span><UiInput v-model:value="key" placeholder="Key 名称或前缀" /></label>
          <label><span>请求 ID</span><UiInput v-model:value="requestId" placeholder="输入完整请求 ID" /></label>
          <label v-if="isAdmin"><span>用户</span><UiInput v-model:value="userFilter" placeholder="用户名称或邮箱" /></label>
          <label v-if="isAdmin"><span>上游账号</span><UiInput v-model:value="accountFilter" placeholder="账号名称或 ID" /></label>
          <label><span>开始日期</span><input v-model="dateFrom" type="date" class="input" /></label>
          <label><span>结束日期</span><input v-model="dateEnd" type="date" class="input" /></label>
        </div>
      </form>
    </UiCard>

    <UiAlert v-if="error" type="error" :title="error" />
    <UiCard :bordered="false" :padding="false" class="table-card overflow-hidden">
      <div class="logs-count">
        <strong>共 {{ total.toLocaleString() }} 条记录</strong>
        <span v-if="lastUpdated">更新于 {{ formatTime(lastUpdated) }}</span>
      </div>
      <div class="logs-table-wrap hidden md:block" :aria-busy="loading">
        <div v-if="loading && rows.length" class="logs-loading-bar" role="status" aria-label="正在刷新日志" />
        <table class="data-table logs-table" :class="{ 'opacity-65': loading && rows.length > 0 }">
          <thead>
            <tr>
              <th>时间</th>
              <th>模型 / 厂家</th>
              <th>类型</th>
              <th>API Key<span v-if="isAdmin"> / 用户</span></th>
              <th>状态 / 进度</th>
              <th>规格 / 用量</th>
              <th class="text-right">费用</th>
              <th class="text-right">耗时</th>
              <th class="text-right">详情</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in rows" :key="row.id" :class="{ 'is-running': row.status === 'running' }" :data-log-id="row.id">
              <td class="time-cell">{{ formatTime(row.createdAt) }}</td>
              <td>
                <strong class="model-name">{{ row.model || '未知模型' }}</strong>
                <small>{{ manufacturerLabel(row.manufacturer) }}</small>
                <small v-if="row.requestedModel && row.requestedModel !== row.model">调用别名：{{ row.requestedModel }}</small>
              </td>
              <td><span class="kind-badge" :class="row.kind">{{ kindLabel(row.kind) }}</span></td>
              <td>
                <span class="font-medium text-gray-900 dark:text-gray-100">{{ row.apiKeyName || '—' }}</span>
                <small v-if="isAdmin">{{ row.userName || '—' }}</small>
              </td>
              <td>
                <span class="status-badge" :class="row.status"><i v-if="row.status === 'running'" />{{ logStatusLabel(row) }}</span>
                <div v-if="row.progress != null && (row.status === 'running' || row.status === 'settling')" class="log-progress" role="progressbar" :aria-label="`${row.model} 生成进度`" :aria-valuenow="row.progress" aria-valuemin="0" aria-valuemax="100">
                  <div><span :style="{ width: `${Math.min(100, Math.max(0, row.progress))}%` }" /></div><small>{{ Math.round(row.progress) }}%</small>
                </div>
                <small v-if="row.status === 'error'" class="log-error" :title="row.errorMessage || ''">{{ errorSummary(row) }}</small>
                <small v-if="isAdmin && row.errorCode">{{ row.errorCode }}</small>
              </td>
              <td class="text-gray-700 dark:text-gray-300">{{ logUsageLabel(row) }}</td>
              <td class="cost-cell text-right">{{ costLabel(row) }}</td>
              <td class="duration-cell text-right">{{ durationLabel(row) }}</td>
              <td class="text-right"><UiButton size="small" secondary @click="selected = row">查看</UiButton></td>
            </tr>
            <tr v-if="!rows.length">
              <td colspan="9" class="logs-empty">{{ loading ? '正在加载日志…' : '暂无匹配的调用日志' }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <div class="grid gap-3 p-4 md:hidden">
        <p v-if="!rows.length" class="logs-empty">{{ loading ? '正在加载日志…' : '暂无匹配的调用日志' }}</p>
        <article v-for="row in rows" :key="row.id" class="mobile-log" :data-log-id="row.id">
          <div class="flex items-start justify-between gap-3"><strong class="min-w-0 break-all">{{ row.model || '未知模型' }}</strong><span class="status-badge" :class="row.status">{{ logStatusLabel(row) }}</span></div>
          <p class="mt-2 text-xs text-gray-500">{{ formatTime(row.createdAt) }} · {{ manufacturerLabel(row.manufacturer) }}</p>
          <p class="mt-1 break-words text-xs text-gray-500">{{ row.apiKeyName || '无 Key' }}<template v-if="isAdmin"> · {{ row.userName || '未知用户' }}</template></p>
          <div class="mt-3 flex flex-wrap justify-between gap-2 text-sm tabular-nums"><span>{{ logUsageLabel(row) }}</span><strong>{{ costLabel(row) }}</strong></div>
          <p v-if="row.status === 'error'" class="mt-2 text-xs text-red-600">{{ errorSummary(row) }}</p>
          <div v-if="row.progress != null && (row.status === 'running' || row.status === 'settling')" class="mt-3"><progress class="w-full accent-primary-600" :value="Math.min(100, Math.max(0, row.progress))" max="100" :aria-label="`${row.model} 生成进度`" /><p class="text-xs text-gray-500">{{ Math.round(row.progress) }}%</p></div>
          <div class="mt-3 flex items-center justify-between"><span class="text-xs text-gray-500">{{ durationLabel(row) }}</span><UiButton size="small" secondary @click="selected = row">查看详情</UiButton></div>
        </article>
      </div>
      <div class="logs-pagination"><UiPagination v-model:page="page" :page-size="pageSize" :item-count="total" :disabled="loading" /></div>
    </UiCard>

    <UiModal :show="!!selected" title="调用详情" width="min(760px, calc(100vw - 32px))" @update:show="(shown: boolean) => { if (!shown) selected = null }">
      <template v-if="selected">
        <div class="mb-5 flex flex-wrap items-center gap-2 rounded-lg bg-gray-50 p-3 text-xs dark:bg-dark-900"><code class="min-w-0 flex-1 break-all">{{ selected.id }}</code><UiButton size="small" secondary @click="copyRequestId">复制请求 ID</UiButton></div>
        <div class="log-detail-grid">
          <div><span>模型厂家</span><strong>{{ manufacturerLabel(selected.manufacturer) }}</strong></div>
          <div><span>状态</span><strong>{{ logStatusLabel(selected) }}<template v-if="selected.progress != null"> · {{ Math.round(selected.progress) }}%</template></strong></div>
          <div><span>实际模型</span><strong>{{ selected.model }}</strong></div>
          <div><span>调用模型</span><strong>{{ selected.requestedModel }}</strong></div>
          <div><span>费用</span><strong>{{ costLabel(selected) }}</strong></div>
          <div><span>耗时</span><strong>{{ durationLabel(selected) }}</strong></div>
          <div v-if="isAdmin"><span>接入渠道 / 账号</span><strong>{{ selected.provider }} / {{ selected.accountName || '—' }}</strong></div>
          <div v-if="selected.taskId"><span>任务 ID</span><strong>{{ selected.taskId }}</strong></div>
          <div v-if="isAdmin && selected.upstreamRequestId"><span>上游请求 ID</span><strong>{{ selected.upstreamRequestId }}</strong></div>
        </div>
        <UiAlert v-if="selected.errorMessage" type="error" :title="selected.errorCode || '调用失败'" class="detail-error">{{ selected.errorMessage }}</UiAlert>
        <h3 class="detail-title">输入摘要</h3><pre class="request-input">{{ selected.requestInput || '未记录输入摘要' }}</pre>
        <template v-if="resultLinks.length"><h3 class="detail-title">生成结果</h3><div class="result-links"><a v-for="(url, index) in resultLinks" :key="url" :href="url" target="_blank" rel="noopener noreferrer">查看{{ selected.kind === 'video' ? '视频' : '图片' }} {{ index + 1 }} ↗</a></div></template>
      </template>
    </UiModal>
  </div>
</template>

<style scoped>
.logs-page { display: grid; gap: 16px; min-width: 0; }
.logs-page > .surface-card, .logs-page > .table-card { min-width: 0; }
.logs-heading, .logs-actions, .logs-count { display: flex; align-items: center; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
.logs-heading h2 { margin: 0; @apply text-[15px] font-bold tracking-[-0.015em] text-gray-900 dark:text-white; }
.logs-actions { justify-content: flex-end; }
.refresh-toggle { display: flex; align-items: center; gap: 7px; @apply text-xs font-medium text-gray-500 dark:text-dark-400; cursor: pointer; }
.logs-filters { margin-top: 14px; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; align-items: end; }
.logs-filters label { display: grid; gap: 6px; min-width: 0; }
.logs-filters label > span { @apply text-xs font-semibold text-gray-600 dark:text-dark-300; }
.advanced-filters { grid-column: 1 / -1; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.logs-filters input[type=date] { min-width: 0; width: 100%; min-height: 38px; }
.filter-actions { grid-column: 1 / -1; display: flex; flex-wrap: wrap; gap: 8px; }
.mobile-log { min-width: 0; @apply rounded-xl border border-gray-200 p-4 dark:border-dark-700; }
.logs-count { @apply border-b border-gray-100 px-5 py-3.5 text-[13px] text-gray-800 dark:border-dark-800 dark:text-gray-200; }
.logs-count > span { @apply text-xs tabular-nums text-gray-500 dark:text-dark-400; }
.logs-table-wrap { position: relative; min-width: 0; max-width: 100%; overflow-x: auto; }
.logs-loading-bar { position: sticky; top: 0; left: 0; z-index: 6; height: 2px; width: 100%; margin-bottom: -2px; overflow: hidden; background: rgba(31, 79, 224, 0.12); }
.logs-loading-bar::after { content: ''; display: block; width: 35%; height: 100%; background: linear-gradient(90deg, #1f4fe0, #0d8a7e); animation: logs-bar 1.15s cubic-bezier(0.4, 0, 0.2, 1) infinite; }
@keyframes logs-bar { 0% { transform: translateX(-100%); } 100% { transform: translateX(300%); } }
.logs-table { min-width: 1080px; }
.logs-table th:last-child, .logs-table td:last-child { position: sticky; right: 0; z-index: 3; border-left: 1px solid #eff0ec; }
.logs-table th:last-child { z-index: 4; background-color: #f4f5f1; }
.logs-table td:last-child { background-color: #ffffff; }
.logs-table tbody tr:hover td:last-child { background-color: #fafaf8; }
.logs-table tr.is-running td { background-color: #f1f4fd; }
.dark .logs-table th:last-child { background-color: #161920; border-left-color: #272c35; }
.dark .logs-table td:last-child { background-color: #111318; border-left-color: #1e222b; }
.dark .logs-table tbody tr:hover td:last-child { background-color: #171a22; }
.dark .logs-table tr.is-running td { background-color: #182034; }
.logs-table small { display: block; margin-top: 3px; @apply text-xs text-gray-500 dark:text-dark-400; }
.model-name { display: block; max-width: 260px; overflow-wrap: anywhere; @apply font-semibold text-gray-900 dark:text-white; }
.time-cell, .cost-cell, .duration-cell { white-space: nowrap; font-variant-numeric: tabular-nums; }
.time-cell { @apply text-xs text-gray-600 dark:text-dark-300; }
.cost-cell { @apply font-semibold text-gray-900 dark:text-white; }
.duration-cell { @apply text-xs text-gray-600 dark:text-dark-300; }
.kind-badge, .status-badge { display: inline-flex; align-items: center; gap: 5px; border-radius: 6px; padding: 2px 8px; white-space: nowrap; font-size: 12px; font-weight: 500; border: 1px solid transparent; }
.kind-badge { @apply border-gray-200 bg-gray-100 text-gray-700 dark:border-dark-600 dark:bg-dark-800 dark:text-dark-200; }
.kind-badge.image { @apply border-primary-200/80 bg-primary-50 text-primary-700 dark:border-primary-800/60 dark:bg-primary-950/60 dark:text-primary-300; }
.kind-badge.video { @apply border-violet-200/80 bg-violet-50 text-violet-700 dark:border-violet-800/60 dark:bg-violet-950/60 dark:text-violet-300; }
.status-badge.running { @apply border-primary-200 bg-primary-50 text-primary-700 dark:border-primary-800 dark:bg-primary-950/60 dark:text-primary-300; }
.status-badge.running i { width: 6px; height: 6px; background: #1f4fe0; border-radius: 50%; }
.status-badge.settling { @apply border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-800/60 dark:bg-amber-950/50 dark:text-amber-300; }
.status-badge.success { @apply border-bridge-200 bg-bridge-50 text-bridge-700 dark:border-bridge-800/60 dark:bg-bridge-950/50 dark:text-bridge-300; }
.status-badge.error { @apply border-red-200 bg-red-50 text-red-700 dark:border-red-800/60 dark:bg-red-950/50 dark:text-red-300; }
.log-progress { display: flex; align-items: center; gap: 6px; margin-top: 6px; }
.log-progress > div { width: 64px; height: 4px; overflow: hidden; border-radius: 9px; background: #dce6fd; }
.log-progress > div > span { display: block; height: 100%; background: #1f4fe0; border-radius: 9px; }
.log-progress small { margin: 0; color: #1f4fe0; font-variant-numeric: tabular-nums; }
.logs-table .log-error { max-width: 180px; overflow-wrap: anywhere; @apply text-red-600 dark:text-red-400; }
.logs-table .logs-empty { padding: 48px; text-align: center; @apply text-sm text-gray-500 dark:text-dark-400; }
.logs-pagination { @apply border-t border-gray-100 px-5 py-3.5 dark:border-dark-800; }
.logs-pagination:empty { display: none; }
.log-detail-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; margin-bottom: 20px; }
.log-detail-grid > div { display: grid; gap: 5px; min-width: 0; }
.log-detail-grid span { @apply text-xs text-gray-500 dark:text-dark-400; }
.log-detail-grid strong { @apply text-[13px] font-semibold text-gray-900 dark:text-white; overflow-wrap: anywhere; }
.detail-error { margin-bottom: 18px; }
.detail-title { margin: 18px 0 10px; @apply text-[13px] font-bold text-gray-800 dark:text-gray-200; }
.request-input { max-height: 300px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; padding: 14px; border-radius: 10px; @apply border border-gray-200 bg-gray-50 font-mono text-xs leading-relaxed text-gray-700 dark:border-dark-700 dark:bg-dark-800 dark:text-gray-200; }
.result-links { display: flex; flex-wrap: wrap; gap: 10px; }
.result-links a { @apply rounded-lg border border-gray-200 bg-white px-3 py-2 text-[13px] font-medium text-primary-600 no-underline transition-colors hover:border-gray-300 hover:bg-gray-50 dark:border-dark-700 dark:bg-dark-800 dark:text-primary-400; }
@media (min-width: 1280px) { .logs-filters { grid-template-columns: repeat(2, minmax(0, 1fr)) auto; } .filter-actions { grid-column: auto; } .advanced-filters { grid-template-columns: repeat(4, minmax(0, 1fr)); } }
@media (max-width: 520px) { .log-detail-grid { grid-template-columns: minmax(0, 1fr); } .logs-actions { justify-content: flex-start; } .logs-count { gap: 8px; } }
@media (prefers-reduced-motion: reduce) { .logs-loading-bar::after { animation: none; } }
</style>
