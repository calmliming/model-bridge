<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { RouterLink, useRoute, useRouter } from 'vue-router'
import BrandLogo from '../components/BrandLogo.vue'
import { useBreakpoint } from '../composables/useBreakpoint'
import { useCollapsibleSidebar } from '../composables/useCollapsibleSidebar'
import { useMessage } from '../composables/useMessage'
import { useAuthStore, type SessionRole } from '../stores/auth'
import { formatUsd } from '../utils'
import ConsoleSearch from './ConsoleSearch.vue'
import { consolePages, menuIconPaths, type MenuGroup } from './consoleMenu'

const props = defineProps<{
  role: SessionRole
  menuGroups: MenuGroup[]
  displayName: string
  balance: number | null
  status?: 'checking' | 'online' | 'offline'
}>()
const route = useRoute()
const router = useRouter()
const auth = useAuthStore()
const message = useMessage()
const { width } = useBreakpoint()
const mobile = computed(() => width.value < 1024)
const sidebarOpen = ref(false)
const { collapsed: sidebarCollapsed, toggle } = useCollapsibleSidebar(`mb_${props.role}_sidebar_collapsed`)
const closeDrawer = ref<HTMLButtonElement | null>(null)
const mobileTrigger = ref<HTMLButtonElement | null>(null)
const sidebar = ref<HTMLElement | null>(null)
const content = ref<HTMLElement | null>(null)
const controls = ref<HTMLElement | null>(null)
const panel = ref<'profile' | 'notifications' | null>(null)
const activeKey = computed(() => route.name as string)
const isAdmin = computed(() => props.role === 'admin')
const roleLabel = computed(() => isAdmin.value ? '管理控制台' : '用户中心')
const pages = computed(() => consolePages(props.menuGroups, props.role))
const pageTitle = computed(() => {
  if (activeKey.value === 'settings') return '系统设置'
  return pages.value.find(item => item.key === activeKey.value)?.label ?? roleLabel.value
})
const statusText = computed(() => props.status === 'online' ? '控制台在线' : props.status === 'offline' ? '连接异常' : '正在检查')
const initials = computed(() => Array.from(props.displayName.trim()).slice(0, /^[a-z0-9]/i.test(props.displayName) ? 2 : 1).join('').toUpperCase() || 'MB')
const baseUrl = window.location.origin + '/v1'

function dismiss(event: Event) {
  if (!controls.value?.contains(event.target as Node)) panel.value = null
}

function onKey(event: KeyboardEvent) {
  if (event.key !== 'Escape' || event.defaultPrevented || document.body.classList.contains('modal-open')) return
  if (panel.value) controls.value?.querySelector<HTMLButtonElement>('[aria-expanded="true"]')?.focus()
  panel.value = null
  sidebarOpen.value = false
}

function showActiveLink() {
  sidebar.value?.querySelector('[aria-current="page"]')?.scrollIntoView({ block: 'nearest', behavior: 'instant' })
}

watch(sidebarOpen, async (open) => {
  await nextTick()
  if (!mobile.value) return
  if (open) {
    closeDrawer.value?.focus()
    showActiveLink()
  } else mobileTrigger.value?.focus()
})

watch(mobile, () => { sidebarOpen.value = false })
watch(() => route.fullPath, () => {
  sidebarOpen.value = false
  panel.value = null
})
watch(activeKey, async () => {
  await nextTick()
  if (content.value) content.value.scrollTop = 0
  showActiveLink()
})
onMounted(() => {
  showActiveLink()
  document.addEventListener('keydown', onKey)
  document.addEventListener('pointerdown', dismiss)
  document.addEventListener('focusin', dismiss)
})
onBeforeUnmount(() => {
  document.removeEventListener('keydown', onKey)
  document.removeEventListener('pointerdown', dismiss)
  document.removeEventListener('focusin', dismiss)
})

async function copyBaseUrl() {
  try {
    await navigator.clipboard.writeText(baseUrl)
    message.success('已复制 API 地址')
  } catch {
    message.warning('无法自动复制，请在 API 文档中手动复制地址')
  }
}

function logout() {
  auth.clear()
  panel.value = null
  void router.push({ name: isAdmin.value ? 'login' : 'user-login' })
}
</script>

<template>
  <div class="console flex h-screen h-dvh overflow-hidden bg-gray-50 dark:bg-dark-950">
    <Transition name="modal-fade">
      <div v-if="sidebarOpen" class="fixed inset-0 z-40 bg-gray-950/35 backdrop-blur-[3px] lg:hidden" @click="sidebarOpen = false" />
    </Transition>
    <aside
      :id="role + '-sidebar'" ref="sidebar" :inert="mobile && !sidebarOpen"
      :class="[{ 'drawer-open': sidebarOpen, collapsed: sidebarCollapsed }, role]"
    >
      <div class="brand-row">
        <RouterLink to="/" aria-label="返回 Model Bridge 首页" class="flex items-center gap-2.5 text-gray-900 dark:text-white">
          <BrandLogo :size="32" />
          <span :class="sidebarCollapsed && 'lg:hidden'">Model Bridge</span>
        </RouterLink>
        <button ref="closeDrawer" type="button" class="icon-button ml-auto grid lg:hidden" aria-label="关闭菜单" @click="sidebarOpen = false">
          <svg viewBox="0 0 24 24"><path d="M6 18 18 6M6 6l12 12" /></svg>
        </button>
      </div>
      <nav :aria-label="isAdmin ? '管理菜单' : '用户菜单'">
        <div v-for="group in menuGroups" :key="group.id" role="group" :aria-label="group.label" class="menu-group">
          <div class="group-title" :class="sidebarCollapsed && 'lg:hidden'">{{ group.label }}</div>
          <RouterLink
            v-for="item in group.items" :key="item.key" :to="item.to" :aria-label="item.label"
            :title="sidebarCollapsed ? item.label : undefined" class="menu-link"
            :class="[{ active: activeKey === item.key }, sidebarCollapsed && 'lg:justify-center']"
            @click="sidebarOpen = false"
          >
            <svg viewBox="0 0 24 24" aria-hidden="true"><path :d="menuIconPaths[item.icon]" /></svg>
            <span :class="sidebarCollapsed && 'lg:hidden'">{{ item.label }}</span>
          </RouterLink>
        </div>
      </nav>
      <footer v-if="isAdmin">
        <div role="status" class="flex items-center gap-2.5" :title="statusText">
          <span class="status-dot" :class="status === 'online' ? 'bg-bridge-500' : 'bg-amber-500'" />
          <span :class="sidebarCollapsed && 'lg:hidden'">{{ statusText }}</span>
        </div>
        <div :class="sidebarCollapsed && 'lg:hidden'"><slot name="version" /></div>
      </footer>
      <footer v-else>
        <button class="copy-url" type="button" aria-label="复制 API 地址" :title="baseUrl" @click="copyBaseUrl">
          <span class="min-w-0" :class="sidebarCollapsed && 'lg:hidden'">
            <span class="block text-xs font-semibold text-gray-700 dark:text-dark-200">API 地址</span>
            <code class="mt-0.5 block truncate font-mono text-[11px] text-gray-500 dark:text-dark-400">{{ baseUrl }}</code>
          </span>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 8h10q2 0 2 2v10q0 2-2 2H9q-2 0-2-2V10q0-2 2-2Zm-6 8V4q0-2 2-2h10" /></svg>
        </button>
      </footer>
    </aside>
    <div class="flex min-w-0 flex-1 flex-col" :inert="mobile && sidebarOpen">
      <header class="topbar">
        <div class="flex min-w-0 items-center gap-1.5 sm:gap-2.5">
          <button
            ref="mobileTrigger" type="button" aria-label="打开菜单" :aria-controls="role + '-sidebar'" :aria-expanded="sidebarOpen"
            class="icon-button -ml-2 grid lg:hidden" @click="sidebarOpen = true"
          >
            <svg viewBox="0 0 24 24"><path d="M4 6h16M4 12h16M4 18h16" /></svg>
          </button>
          <button
            type="button" class="icon-button -ml-2 hidden lg:grid" :aria-controls="role + '-sidebar'" :aria-expanded="!sidebarCollapsed"
            :aria-label="(sidebarCollapsed ? '展开' : '收起') + (isAdmin ? '管理' : '用户') + '侧边栏'" @click="toggle"
          >
            <svg viewBox="0 0 24 24"><rect x="2.5" y="4" width="19" height="16" rx="3" /><path d="M9 4v16" /></svg>
          </button>
          <div class="hidden items-center gap-1.5 text-[13px] text-gray-500 dark:text-dark-400 sm:flex">
            <span>{{ roleLabel }}</span>
            <span class="text-gray-300 dark:text-dark-600" aria-hidden="true">/</span>
          </div>
          <h1 class="truncate text-[15px] font-bold tracking-[-0.02em] text-gray-900 dark:text-white">{{ pageTitle }}</h1>
        </div>
        <div class="flex shrink-0 items-center gap-1.5 sm:gap-3">
          <ConsoleSearch :pages="pages" />
          <div class="balance" aria-label="钱包余额">
            <svg viewBox="0 0 24 24"><path d="M3 8V6q0-2 2-2h13v4M3 7v11q0 2 2 2h14q2 0 2-2v-8q0-2-2-2H5Q3 8 3 6m18 6h-5a2 2 0 0 0 0 4h5" /></svg>
            {{ balance == null ? '—' : formatUsd(balance) }}
          </div>
          <div ref="controls" class="relative flex items-center gap-1.5 sm:gap-2" @click.stop>
            <button
              type="button" class="icon-button hidden sm:grid" aria-label="通知" :aria-expanded="panel === 'notifications'"
              @click="panel = panel === 'notifications' ? null : 'notifications'"
            >
              <svg viewBox="0 0 24 24"><path d="M4 17h16l-2-4V9a6 6 0 0 0-12 0v4l-2 4Zm6 3q2 3 4 0" /></svg>
            </button>
            <button
              type="button" class="profile-trigger" :aria-label="isAdmin ? '管理员菜单' : '用户菜单'"
              :aria-expanded="panel === 'profile'" @click="panel = panel === 'profile' ? null : 'profile'"
            >
              <span class="avatar">{{ initials }}</span>
              <span class="hidden max-w-32 truncate text-[13px] font-semibold text-gray-800 dark:text-gray-100 xl:block">{{ displayName }}</span>
              <svg viewBox="0 0 24 24" class="hidden !h-3.5 !w-3.5 text-gray-400 sm:block"><path d="m6 9 6 6 6-6" /></svg>
            </button>
            <div v-if="panel === 'notifications'" class="popover p-4 text-center text-[13px] text-gray-500" role="status">暂无通知</div>
            <div v-if="panel === 'profile'" class="popover">
              <div class="border-b border-gray-100 px-4 py-3 dark:border-dark-700">
                <strong class="block truncate text-gray-900 dark:text-white">{{ displayName }}</strong>
                <span v-if="displayName !== auth.username" class="mt-0.5 block truncate text-xs text-gray-500">{{ auth.username }}</span>
                <div class="mt-2 flex justify-between text-xs text-gray-500"><span>{{ isAdmin ? '管理员' : '个人用户' }}</span><span>简体中文</span></div>
                <p class="mt-2 text-xs font-medium text-gray-700 sm:hidden dark:text-dark-200">钱包余额 {{ balance == null ? '—' : formatUsd(balance) }}</p>
              </div>
              <button type="button" class="logout" @click="logout">
                <svg viewBox="0 0 24 24"><path d="M10 4H4v16h6m0-8h11m-5-5 5 5-5 5" /></svg>
                退出登录
              </button>
            </div>
          </div>
        </div>
      </header>
      <main ref="content" class="min-w-0 flex-1 overflow-y-auto">
        <div class="content"><slot /></div>
      </main>
    </div>
  </div>
</template>

<style scoped>
.console {
  --bar: 60px;
  --gutter: clamp(18px, 2vw, 32px);
}
aside {
  @apply relative z-40 flex w-[232px] shrink-0 flex-col border-r border-gray-200 dark:border-dark-700 dark:bg-dark-900;
  background-color: var(--mb-rail);
  transition:
    width 200ms cubic-bezier(0.22, 1, 0.36, 1),
    transform 200ms cubic-bezier(0.22, 1, 0.36, 1);
}
.brand-row,
.topbar {
  @apply flex shrink-0 items-center;
  height: var(--bar);
}
.brand-row {
  padding: 0 16px;
  font-size: 17px;
  font-weight: 800;
  letter-spacing: -0.04em;
  white-space: nowrap;
  @apply border-b border-gray-200/70 dark:border-dark-700/80;
}
nav {
  @apply min-h-0 flex-1 overflow-y-auto overscroll-contain px-2.5 pb-4 pt-3;
  scrollbar-width: thin;
}
.menu-group + .menu-group {
  margin-top: 14px;
}
.group-title {
  @apply px-2.5 pb-1.5 text-xs font-medium leading-4 text-gray-500 dark:text-dark-400;
}
.menu-link {
  @apply relative flex h-9 items-center gap-2.5 rounded-lg border border-transparent px-2.5 text-[13.5px] font-medium text-gray-600 hover:bg-gray-200/55 hover:text-gray-900 dark:text-dark-300 dark:hover:bg-dark-800 dark:hover:text-white;
  transition:
    background-color 150ms cubic-bezier(0.22, 1, 0.36, 1),
    color 150ms cubic-bezier(0.22, 1, 0.36, 1),
    border-color 150ms cubic-bezier(0.22, 1, 0.36, 1);
}
.menu-link + .menu-link {
  margin-top: 2px;
}
.menu-link.active {
  @apply border-gray-200 bg-white font-semibold text-gray-900 shadow-card dark:border-dark-600 dark:bg-dark-800 dark:text-white;
}
.menu-link.active::before {
  content: '';
  position: absolute;
  left: -1px;
  top: 7px;
  bottom: 7px;
  width: 2.5px;
  border-radius: 0 2px 2px 0;
  background: linear-gradient(180deg, #1f4fe0, #0d8a7e);
}
.menu-link.active svg {
  @apply text-primary-600 dark:text-primary-400;
}
.menu-link svg,
.icon-button svg,
.balance svg,
.copy-url svg,
.topbar svg {
  width: 18px;
  height: 18px;
  flex-shrink: 0;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.7;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.user .menu-link {
  height: 40px;
}
.user .menu-group + .menu-group {
  margin-top: 20px;
}
footer {
  @apply flex min-h-14 shrink-0 items-center justify-between border-t border-gray-200/80 px-4 text-xs font-medium text-gray-600 dark:border-dark-700 dark:text-dark-300;
}
.status-dot {
  @apply h-2 w-2 rounded-full ring-4 ring-bridge-100 dark:ring-dark-800;
}
.status-dot.bg-amber-500 {
  @apply ring-amber-100 dark:ring-dark-800;
}
.copy-url {
  @apply my-2.5 flex w-full items-center justify-between gap-2 rounded-lg border border-gray-200 bg-white p-2.5 text-left text-gray-500 shadow-card hover:border-gray-300 hover:text-gray-900 dark:border-dark-700 dark:bg-dark-800 dark:text-dark-300 dark:hover:text-white;
  transition:
    border-color 150ms cubic-bezier(0.22, 1, 0.36, 1),
    color 150ms cubic-bezier(0.22, 1, 0.36, 1);
}
.topbar {
  @apply relative z-30 justify-between gap-3 border-b border-gray-200 bg-gray-50/90 backdrop-blur-md dark:border-dark-700 dark:bg-dark-950/90;
  padding-inline: var(--gutter);
}
.icon-button {
  @apply h-9 w-9 shrink-0 place-items-center rounded-lg text-gray-500 transition-colors hover:bg-gray-200/60 hover:text-gray-900 dark:text-dark-300 dark:hover:bg-dark-800 dark:hover:text-white;
}
.balance {
  @apply hidden h-9 items-center gap-2 whitespace-nowrap rounded-lg border border-gray-200 bg-white px-3 text-[13px] font-semibold tabular-nums text-gray-900 shadow-card dark:border-dark-700 dark:bg-dark-900 dark:text-gray-100 sm:flex;
}
.balance svg {
  @apply text-bridge-600 dark:text-bridge-400;
  width: 16px;
  height: 16px;
}
.profile-trigger {
  @apply flex h-9 items-center gap-2 rounded-lg px-1.5 transition-colors hover:bg-gray-200/60 dark:hover:bg-dark-800 sm:gap-2;
}
.avatar {
  @apply grid h-[30px] w-[30px] place-items-center rounded-full bg-gray-900 text-[11px] font-bold text-white dark:bg-white dark:text-gray-900;
}
.popover {
  @apply absolute right-0 top-full mt-2.5 w-56 overflow-hidden rounded-xl border border-gray-200 bg-white text-sm text-gray-600 shadow-elevated dark:border-dark-700 dark:bg-dark-900 dark:text-dark-300;
}
.logout {
  @apply flex w-full items-center gap-2 px-4 py-2.5 text-left text-[13px] font-medium text-gray-700 transition-colors hover:bg-red-50 hover:text-red-600 dark:text-dark-200 dark:hover:bg-dark-800 dark:hover:text-red-400;
}
.content {
  width: 100%;
  max-width: 1560px;
  margin: 0 auto;
  padding: var(--gutter);
}
@media (min-width: 1024px) {
  aside.collapsed {
    width: 68px;
  }
  .collapsed .brand-row,
  .collapsed footer,
  .collapsed .copy-url {
    padding-inline: 0;
    justify-content: center;
  }
  .collapsed .copy-url {
    margin: 12px;
    padding-block: 8px;
  }
  .collapsed .menu-group + .menu-group {
    @apply mt-2 border-t border-gray-200/80 pt-2 dark:border-dark-700;
  }
  .collapsed .menu-link.active::before {
    display: none;
  }
}
@media (min-width: 1024px) and (max-height: 910px) {
  .admin .menu-group + .menu-group {
    margin-top: 8px;
  }
  .admin .menu-link {
    height: clamp(30px, 3.8vh, 34px);
  }
  .admin .group-title {
    padding-bottom: 3px;
  }
}
@media (max-width: 1023px) {
  aside {
    position: fixed;
    inset: 0 auto 0 0;
    transform: translateX(-100%);
    width: min(85vw, 268px);
  }
  .drawer-open {
    transform: translateX(0);
  }
  .menu-link {
    height: 40px;
  }
}
@media (max-width: 639px) {
  .console {
    --bar: 56px;
    --gutter: 14px;
  }
  .icon-button {
    width: 38px;
    height: 38px;
  }
}
</style>
