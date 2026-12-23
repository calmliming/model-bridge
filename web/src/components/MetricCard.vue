<script lang="ts">
const icons = {
  chart: 'M4 19V9m5 10V5m5 14v-6m5 6V3',
  cube: 'm12 2 9 5v10l-9 5-9-5V7zM3 7l9 5 9-5m-9 5v10',
  cache: 'M5 8h14a2 2 0 0 0 0-4H5a2 2 0 0 0 0 4Zm0 0v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8m-9 4h4',
  dollar: 'M12 2v20m5-15q-1-2-5-2C5 5 5 12 12 12s7 7 0 7q-4 0-5-2',
  clock: 'M12 21a9 9 0 1 0 0-18 9 9 0 1 0 0 18ZM12 7v5l3 2',
  zap: 'm13 2-9 12h7l-1 8 9-12h-7l1-8Z',
  success: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18ZM8 12l3 3 5-6',
  calendar: 'M5 5h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V7q0-2 2-2Zm3-3v6m8-6v6M3 11h18M7 16h3',
}

export interface Metric {
  label: string
  value: string
  hint: string
  icon: keyof typeof icons
}
</script>

<script setup lang="ts">
defineProps<{ metric: Metric; loading: boolean }>()
</script>

<template>
  <div class="card metric" :aria-busy="loading">
    <span class="metric-label">{{ metric.label }}</span>
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round" :class="metric.icon" aria-hidden="true">
      <path :d="icons[metric.icon]" />
    </svg>
    <strong>{{ loading ? '—' : metric.value }}</strong>
    <small>{{ loading ? '正在加载…' : metric.hint }}</small>
  </div>
</template>

<style scoped>
.metric { @apply relative flex flex-col overflow-hidden p-5 tabular-nums; }
.metric-label { @apply pr-8 text-[13px] font-medium text-gray-600 dark:text-dark-300; }
strong { @apply mt-2 text-[clamp(24px,2.1vw,32px)] font-semibold leading-tight tracking-tight; overflow-wrap: anywhere; }
small { @apply mt-auto pt-1.5 text-xs leading-5 text-gray-500 dark:text-dark-400; overflow-wrap: anywhere; }
svg { @apply absolute right-4 top-4 h-8 w-8 rounded-xl bg-primary-50 p-[7px] text-primary-600; }
.cube, .dollar { @apply bg-teal-50 text-teal-700; }
.cache, .zap, .calendar { @apply bg-violet-50 text-violet-600; }
.clock { @apply bg-orange-50 text-orange-600; }
.success { @apply bg-emerald-50 text-emerald-600; }
@media (max-width: 639px) {
  .metric { padding: 13px; }
  .metric-label { font-size: 12px; padding: 0; }
  strong { font-size: clamp(18px, 5.5vw, 24px); }
  small { font-size: 11px; line-height: 1.55; }
  svg { display: none; }
}
</style>
