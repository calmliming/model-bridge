<script setup lang="ts">
import { watch } from 'vue'
import { useRoute } from 'vue-router'
import { useAuthStore, type UserProfile } from '../stores/auth'
import ConsoleLayout from './ConsoleLayout.vue'
import type { MenuGroup } from './consoleMenu'
import { api } from '../api/client'

const auth = useAuthStore()
const route = useRoute()

/** 用户中心侧边栏分组：先总览，再接入与消费记录，最后帮助文档。 */
const menuGroups: MenuGroup[] = [
  {
    id: 'overview',
    label: '总览',
    items: [
      { to: '/app', key: 'user-overview', label: '概览', icon: 'overview' },
      { to: '/app/models', key: 'user-models', label: '模型广场', icon: 'models' },
      { to: '/app/studio', key: 'user-studio', label: '创作工作台', icon: 'studio' },
    ],
  },
  {
    id: 'access',
    label: '接入与用量',
    items: [
      { to: '/app/keys', key: 'user-keys', label: 'API Keys', icon: 'keys' },
      { to: '/app/usage', key: 'user-usage', label: '用量流水', icon: 'stats' },
      { to: '/app/logs', key: 'user-logs', label: '调用日志', icon: 'logs' },
    ],
  },
  {
    id: 'help',
    label: '帮助与文档',
    items: [
      // 复用公开的 API 文档路由（name: api-docs），侧边栏 key 必须与路由名一致才能高亮。
      { to: '/docs/api', key: 'api-docs', label: 'API 文档', icon: 'api-docs' },
    ],
  },
]

watch([() => route.fullPath, () => auth.sessionVersion], loadHeaderUser, { immediate: true })

async function loadHeaderUser() {
  if (!auth.isUser) return
  const apply = auth.beginProfileRead()
  try {
    const { data } = await api.get<{ user: UserProfile }>('/users/me')
    apply(data.user)
  } catch {
    // The shared API interceptor handles expired sessions.
  }
}
</script>

<template>
  <ConsoleLayout role="user" :menu-groups="menuGroups" :display-name="auth.profile?.name || auth.username || '用户'" :balance="auth.profile?.balance ?? null">
    <router-view :key="auth.sessionVersion" />
  </ConsoleLayout>
</template>
