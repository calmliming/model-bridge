<script setup lang="ts" generic="T extends Record<string, any>">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { TableColumn } from './types'

const props = withDefaults(
  defineProps<{
    columns: TableColumn<T>[]
    data: T[]
    loading?: boolean
    selectable?: boolean
    checkedRowKeys?: Array<string | number>
    rowCheckable?: (row: T) => boolean
    rowKey?: (row: T) => string | number
    scrollX?: number
    emptyText?: string
    compact?: boolean
    stickyHeader?: boolean
    maxHeight?: number | string
  }>(),
  { emptyText: '暂无数据', compact: false, stickyHeader: false },
)

const emit = defineEmits<{
  (e: 'update:checkedRowKeys', keys: Array<string | number>): void
}>()

const scroller = ref<HTMLElement | null>(null)
const hasOverflow = ref(false)
const scrolledLeft = ref(false)
const scrolledRight = ref(false)
let resizeObserver: ResizeObserver | null = null

function syncScrollState() {
  const el = scroller.value
  if (!el) return
  const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth)
  hasOverflow.value = maxScroll > 2
  scrolledLeft.value = el.scrollLeft > 2
  scrolledRight.value = maxScroll - el.scrollLeft > 2
}

onMounted(() => {
  void nextTick(syncScrollState)
  if (typeof ResizeObserver !== 'undefined' && scroller.value) {
    resizeObserver = new ResizeObserver(syncScrollState)
    resizeObserver.observe(scroller.value)
    if (scroller.value.firstElementChild) {
      resizeObserver.observe(scroller.value.firstElementChild)
    }
  }
})

onBeforeUnmount(() => {
  resizeObserver?.disconnect()
})

watch(
  () => [props.columns.length, props.data.length, props.scrollX],
  () => void nextTick(syncScrollState),
)

function keyOf(row: T, index: number): string | number {
  return props.rowKey ? props.rowKey(row) : (row.id ?? index)
}

function canCheck(row: T): boolean {
  return props.rowCheckable ? props.rowCheckable(row) : true
}

const checkedSet = computed(() => new Set(props.checkedRowKeys ?? []))
const checkableRows = computed(() =>
  props.data
    .map((row, index) => ({ row, index, key: keyOf(row, index) }))
    .filter(({ row }) => canCheck(row)),
)
const allRowsChecked = computed(() =>
  checkableRows.value.length > 0 && checkableRows.value.every(({ key }) => checkedSet.value.has(key)),
)
const someRowsChecked = computed(() => checkableRows.value.some(({ key }) => checkedSet.value.has(key)))

function setChecked(key: string | number, checked: boolean) {
  const next = new Set(checkedSet.value)
  if (checked) next.add(key)
  else next.delete(key)
  emit('update:checkedRowKeys', [...next])
}

function toggleAll(checked: boolean) {
  const next = new Set(checkedSet.value)
  for (const { key } of checkableRows.value) {
    if (checked) next.add(key)
    else next.delete(key)
  }
  emit('update:checkedRowKeys', [...next])
}

function checkedFromEvent(event: Event): boolean {
  return (event.target as HTMLInputElement).checked
}

function isFixedLeft(col: TableColumn<T>): boolean {
  return col.fixed === true || col.fixed === 'left'
}

function isFixedRight(col: TableColumn<T>): boolean {
  return col.fixed === 'right'
}

const lastFixedLeftIndex = computed(() => {
  let idx = -1
  props.columns.forEach((col, i) => {
    if (isFixedLeft(col)) idx = i
  })
  return idx
})

const firstFixedRightIndex = computed(() => props.columns.findIndex((col) => isFixedRight(col)))

function numericColumnWidth(col: TableColumn<T>): number {
  const raw = col.width ?? col.minWidth
  if (typeof raw === 'number') return raw
  if (typeof raw === 'string' && /^\d+(?:\.\d+)?px$/.test(raw)) return Number.parseFloat(raw)
  return 0
}

function fixedLeftOffset(index: number): number {
  let offset = props.selectable ? 44 : 0
  for (let i = 0; i < index; i += 1) {
    const previous = props.columns[i]
    if (previous && isFixedLeft(previous)) offset += numericColumnWidth(previous)
  }
  return offset
}

function fixedRightOffset(index: number): number {
  let offset = 0
  for (let i = index + 1; i < props.columns.length; i += 1) {
    const next = props.columns[i]
    if (next && isFixedRight(next)) offset += numericColumnWidth(next)
  }
  return offset
}

function cellStyle(col: TableColumn<T>, index: number, section: 'head' | 'body') {
  const style: Record<string, string> = {}
  if (col.width != null) style.width = typeof col.width === 'number' ? `${col.width}px` : col.width
  if (col.minWidth != null)
    style.minWidth = typeof col.minWidth === 'number' ? `${col.minWidth}px` : col.minWidth
  if (col.align) style.textAlign = col.align
  if (isFixedLeft(col)) {
    style.position = 'sticky'
    style.left = `${fixedLeftOffset(index)}px`
    style.zIndex = section === 'head' ? '5' : '3'
  }
  if (isFixedRight(col)) {
    style.position = 'sticky'
    style.right = `${fixedRightOffset(index)}px`
    style.zIndex = section === 'head' ? '5' : '3'
  }
  return style
}

function cellClass(col: TableColumn<T>, index: number) {
  return [
    isFixedLeft(col) && 'is-fixed-left',
    index === lastFixedLeftIndex.value && 'is-fixed-left-edge',
    isFixedRight(col) && 'is-fixed-right',
    index === firstFixedRightIndex.value && 'is-fixed-right-edge',
    col.align === 'right' && 'text-right',
    col.align === 'center' && 'text-center',
  ]
}

const tableStyle = computed(() => (props.scrollX ? { minWidth: `${props.scrollX}px` } : {}))
const scrollerStyle = computed(() =>
  props.maxHeight
    ? { maxHeight: typeof props.maxHeight === 'number' ? `${props.maxHeight}px` : props.maxHeight }
    : {},
)
const showInitialSkeleton = computed(() => props.loading && props.data.length === 0)
const showRefreshBar = computed(() => props.loading && props.data.length > 0)
</script>

<template>
  <div
    ref="scroller"
    class="table-scroll relative overflow-x-auto rounded-xl border border-gray-200 dark:border-dark-700"
    :class="[
      compact && 'is-compact',
      stickyHeader && 'has-sticky-header',
      hasOverflow && 'has-overflow',
      scrolledLeft && 'is-scrolled-left',
      scrolledRight && 'is-scrolled-right',
    ]"
    :style="scrollerStyle"
    :aria-busy="loading"
    @scroll.passive="syncScrollState"
  >
    <div v-if="showRefreshBar" class="table-loading-bar" role="status" aria-label="正在刷新数据" />

    <table class="data-table" :class="showRefreshBar && 'opacity-65'" :style="tableStyle">
      <thead>
        <tr>
          <th
            v-if="selectable"
            class="selection-cell"
            :class="lastFixedLeftIndex === -1 && 'is-fixed-left-edge'"
          >
            <input
              type="checkbox"
              class="selection-checkbox"
              :checked="allRowsChecked"
              :indeterminate="someRowsChecked && !allRowsChecked"
              :disabled="!checkableRows.length"
              :aria-checked="someRowsChecked && !allRowsChecked ? 'mixed' : allRowsChecked"
              aria-label="选择当前页全部可选项"
              @change="toggleAll(checkedFromEvent($event))"
            />
          </th>
          <th
            v-for="(col, colIndex) in columns"
            :key="col.key"
            :class="cellClass(col, colIndex)"
            :style="cellStyle(col, colIndex, 'head')"
          >
            {{ col.title }}
          </th>
        </tr>
      </thead>
      <tbody v-if="showInitialSkeleton" aria-label="正在加载">
        <tr v-for="n in 5" :key="`skeleton-${n}`" class="skeleton-row">
          <td v-if="selectable" class="selection-cell"><span class="skeleton-box h-3.5 w-3.5" /></td>
          <td v-for="(col, colIndex) in columns" :key="`${n}-${col.key}`" :class="cellClass(col, colIndex)">
            <span
              class="skeleton-box"
              :style="{ width: colIndex === 0 ? '68%' : colIndex % 2 === 0 ? '54%' : '42%' }"
            />
          </td>
        </tr>
      </tbody>
      <tbody v-else>
        <tr
          v-for="(row, index) in data"
          :key="keyOf(row, index)"
          :class="selectable && checkedSet.has(keyOf(row, index)) && 'is-row-selected'"
        >
          <td
            v-if="selectable"
            class="selection-cell"
            :class="lastFixedLeftIndex === -1 && 'is-fixed-left-edge'"
          >
            <input
              type="checkbox"
              class="selection-checkbox"
              :checked="checkedSet.has(keyOf(row, index))"
              :disabled="!canCheck(row)"
              :aria-label="`选择 ${row.name ?? keyOf(row, index)}`"
              @change="setChecked(keyOf(row, index), checkedFromEvent($event))"
            />
          </td>
          <td
            v-for="(col, colIndex) in columns"
            :key="col.key"
            :class="cellClass(col, colIndex)"
            :style="cellStyle(col, colIndex, 'body')"
          >
            <component :is="() => col.render!(row, index)" v-if="col.render" />
            <template v-else>{{ row[col.key] ?? '—' }}</template>
          </td>
        </tr>
      </tbody>
    </table>

    <div v-if="!data.length && !loading" class="empty-state sticky left-0" role="status">
      <svg class="mb-3 text-gray-300 dark:text-dark-600" width="38" height="38" viewBox="0 0 40 40" fill="none" aria-hidden="true">
        <path d="M5 23 11 10h18l6 13v9H5z" fill="currentColor" opacity=".2" />
        <path
          d="m5 23 6-13h18l6 13m-30 0h10l2 4h6l2-4h10m-30 0v9h30v-9M16 15h8m-10 4h12"
          stroke="currentColor"
          stroke-linejoin="round"
          stroke-width="1.5"
          stroke-linecap="round"
        />
      </svg>
      <p class="empty-state-desc">{{ emptyText }}</p>
    </div>
  </div>
</template>

<style scoped>
.table-scroll {
  --table-head-bg: #f4f5f1;
  --table-row-bg: #ffffff;
  --table-row-hover: #fafaf8;
  --table-row-selected: #f1f4fd;
  --table-edge-shadow-left: 10px 0 14px -12px rgba(17, 19, 24, 0.24);
  --table-edge-shadow-right: -10px 0 14px -12px rgba(17, 19, 24, 0.24);
}

.dark .table-scroll {
  --table-head-bg: #161920;
  --table-row-bg: #111318;
  --table-row-hover: #171a22;
  --table-row-selected: #182034;
  --table-edge-shadow-left: 10px 0 16px -10px rgba(0, 0, 0, 0.65);
  --table-edge-shadow-right: -10px 0 16px -10px rgba(0, 0, 0, 0.65);
}

.table-scroll.has-sticky-header {
  overflow-y: auto;
}

.table-scroll.has-sticky-header thead th {
  position: sticky;
  top: 0;
  z-index: 4;
}

.table-scroll.has-sticky-header thead th.is-fixed-left,
.table-scroll.has-sticky-header thead th.is-fixed-right,
.table-scroll.has-sticky-header thead th.selection-cell {
  z-index: 6;
}

/* 顶部刷新细进度条 */
.table-loading-bar {
  position: sticky;
  top: 0;
  left: 0;
  z-index: 8;
  height: 2px;
  width: 100%;
  margin-bottom: -2px;
  overflow: hidden;
  background: rgba(31, 79, 224, 0.12);
}

.table-loading-bar::after {
  content: '';
  display: block;
  width: 36%;
  height: 100%;
  background: linear-gradient(90deg, #1f4fe0, #0d8a7e);
  animation: table-bar-slide 1.15s cubic-bezier(0.4, 0, 0.2, 1) infinite;
}

@keyframes table-bar-slide {
  0% {
    transform: translateX(-100%);
  }
  100% {
    transform: translateX(300%);
  }
}

.data-table {
  transition: opacity 160ms cubic-bezier(0.22, 1, 0.36, 1);
}

/* 紧凑密度 */
.is-compact :deep(th) {
  padding: 9px 12px;
}
.is-compact :deep(td) {
  padding: 8px 12px;
}

/* 行状态与固定列无缝继承背景 */
tbody tr {
  --current-row-bg: var(--table-row-bg);
}

tbody tr:hover {
  --current-row-bg: var(--table-row-hover);
}

tbody tr.is-row-selected,
tbody tr:has(.selection-checkbox:checked) {
  --current-row-bg: var(--table-row-selected);
}

tbody tr td {
  background-color: var(--current-row-bg);
}

tbody tr.is-row-selected td:first-child,
tbody tr:has(.selection-checkbox:checked) td:first-child {
  box-shadow: inset 2.5px 0 0 0 #1f4fe0;
}

/* 固定列与动态滚动边缘阴影（仅在发生横向滚动时显示） */
thead th {
  background-color: var(--table-head-bg);
}

th.is-fixed-left,
td.is-fixed-left,
th.is-fixed-right,
td.is-fixed-right {
  box-shadow: none;
  transition: box-shadow 160ms cubic-bezier(0.22, 1, 0.36, 1), background-color 140ms cubic-bezier(0.22, 1, 0.36, 1);
}

th.is-fixed-left-edge,
td.is-fixed-left-edge {
  border-right: 1px solid transparent;
}

th.is-fixed-right-edge,
td.is-fixed-right-edge {
  border-left: 1px solid transparent;
}

.is-scrolled-left th.is-fixed-left-edge,
.is-scrolled-left td.is-fixed-left-edge {
  border-right-color: #e2e4de;
  box-shadow: var(--table-edge-shadow-left);
}

.dark .is-scrolled-left th.is-fixed-left-edge,
.dark .is-scrolled-left td.is-fixed-left-edge {
  border-right-color: #272c35;
}

.is-scrolled-right th.is-fixed-right-edge,
.is-scrolled-right td.is-fixed-right-edge {
  border-left-color: #e2e4de;
  box-shadow: var(--table-edge-shadow-right);
}

.dark .is-scrolled-right th.is-fixed-right-edge,
.dark .is-scrolled-right td.is-fixed-right-edge {
  border-left-color: #272c35;
}

/* 复选框列 */
.selection-cell {
  width: 44px;
  min-width: 44px;
  text-align: center;
  padding-inline: 10px !important;
}

thead .selection-cell {
  position: sticky;
  left: 0;
  z-index: 5;
  background-color: var(--table-head-bg);
}

tbody .selection-cell {
  position: sticky;
  left: 0;
  z-index: 4;
  background-color: var(--current-row-bg);
}

.selection-checkbox {
  width: 15px;
  height: 15px;
  border-radius: 4px;
  cursor: pointer;
  vertical-align: middle;
  accent-color: #111318;
}

.dark .selection-checkbox {
  accent-color: #3362f0;
}

.selection-checkbox:disabled {
  cursor: not-allowed;
  opacity: 0.45;
}

/* 初次加载骨架行 */
.skeleton-row td {
  padding-block: 14px;
}

.skeleton-box {
  display: inline-block;
  height: 13px;
  min-width: 28px;
  border-radius: 5px;
  background: linear-gradient(90deg, #eff0ec 25%, #e5e7e1 50%, #eff0ec 75%);
  background-size: 200% 100%;
  animation: table-skeleton 1.4s ease-in-out infinite;
}

.dark .skeleton-box {
  background: linear-gradient(90deg, #1a1e26 25%, #242934 50%, #1a1e26 75%);
  background-size: 200% 100%;
}

@keyframes table-skeleton {
  0% {
    background-position: 180% 0;
  }
  100% {
    background-position: -20% 0;
  }
}

@media (prefers-reduced-motion: reduce) {
  .table-loading-bar::after,
  .skeleton-box {
    animation: none;
  }
}
</style>
