<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { menuIconPaths, searchPages, type consolePages } from './consoleMenu'

const props = defineProps<{ pages: ReturnType<typeof consolePages> }>()
const router = useRouter()
const button = ref<HTMLButtonElement | null>(null)
const open = ref(false)
const query = ref('')
const index = ref(0)
const shortcut = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘ K' : 'Ctrl K'

const results = computed(() => searchPages(props.pages, query.value))

function showSearch() {
  query.value = ''
  index.value = 0
  open.value = true
}

function onShortcut(event: KeyboardEvent) {
  if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'k' || event.altKey || event.isComposing) return
  if (event.defaultPrevented || button.value?.closest('[inert]')) return
  event.preventDefault()
  showSearch()
}

async function highlight(position: number) {
  const count = results.value.length
  index.value = count ? (position + count) % count : 0
  await nextTick()
  document.getElementById(`page-option-${index.value}`)?.scrollIntoView({ block: 'nearest' })
}

function select(position: number) {
  const item = results.value[position]
  if (!item) return
  open.value = false
  void router.push(item.to)
}

watch(query, () => highlight(0))
onMounted(() => window.addEventListener('keydown', onShortcut))
onBeforeUnmount(() => window.removeEventListener('keydown', onShortcut))
</script>

<template>
  <button ref="button" type="button" aria-label="搜索页面" class="search-button" aria-haspopup="dialog" @click="showSearch">
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true">
      <circle cx="10.5" cy="10.5" r="7.5"/><path d="m16 16 5 5"/>
    </svg>
    <span class="hidden md:block">搜索页面</span>
    <kbd class="ml-auto hidden rounded border border-gray-200 bg-white px-1.5 font-sans text-xs md:block dark:border-dark-700 dark:bg-dark-900">{{ shortcut }}</kbd>
  </button>
  <UiModal v-model:show="open" title="搜索页面" :width="480">
    <input
      v-model="query" type="search" class="input" role="combobox" aria-label="搜索页面"
      aria-controls="page-options" aria-expanded="true" aria-autocomplete="list"
      :aria-activedescendant="results.length ? 'page-option-' + index : undefined"
      placeholder="输入页面名称或路径" autocomplete="off"
      @keydown.down.prevent="highlight(index + 1)"
      @keydown.up.prevent="highlight(index - 1)"
      @keydown.enter="!$event.isComposing && select(index)"
    />
    <ul id="page-options" role="listbox" aria-label="可跳转页面" class="mt-3 max-h-[45dvh] space-y-0.5 overflow-y-auto">
      <li
        v-for="(result, i) in results" :id="'page-option-' + i" :key="result.key"
        role="option" :aria-selected="index === i" class="result"
        @mousedown.prevent @click="select(i)"
      >
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" aria-hidden="true">
          <path :d="menuIconPaths[result.icon]" />
        </svg>
        {{ result.label }}
        <span class="ml-auto text-xs text-gray-500 dark:text-dark-400">{{ result.group }}</span>
      </li>
    </ul>
    <p v-if="!results.length" class="py-6 text-center text-sm text-gray-500" role="status">没有匹配的页面</p>
  </UiModal>
</template>

<style scoped>
.search-button {
  @apply flex h-9 w-9 items-center justify-center gap-2 rounded-lg text-[13px] text-gray-500 transition-colors hover:bg-gray-200/60 hover:text-gray-900 md:w-52 md:justify-start md:border md:border-gray-200 md:bg-white md:px-2.5 md:shadow-card md:hover:border-gray-300 dark:border-dark-700 dark:bg-dark-900 dark:text-dark-300 dark:hover:border-dark-500;
}
.result {
  @apply flex cursor-pointer items-center gap-3 rounded-lg px-3 py-2.5 text-sm font-medium text-gray-700 transition-colors hover:bg-gray-100/80 dark:text-dark-200 dark:hover:bg-dark-800;
}
.result[aria-selected="true"] {
  @apply bg-gray-900 text-white dark:bg-white dark:text-gray-900;
}
.result[aria-selected="true"] span {
  @apply text-gray-300 dark:text-gray-600;
}
</style>
