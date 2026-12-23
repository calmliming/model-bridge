<script setup lang="ts">
import { ref, watch } from 'vue'
import SystemVersionBadge from '../components/SystemVersionBadge.vue'
import { useAuthStore } from '../stores/auth'
import ConsoleLayout from './ConsoleLayout.vue'
import type { MenuGroup } from './consoleMenu'
import { api } from '../api/client'

const auth = useAuthStore()

/**
 * 管理端侧边栏分组：先看板，再资源与调度、访问与计费，最后分析、帮助和系统设置。
 * 分组顺序即展示顺序，组内顺序即菜单顺序。
 */
const menuGroups: MenuGroup[] = [
  {
    id: 'overview',
    label: '概览',
    items: [
      { to: '/overview', key: 'overview', label: '仪表盘', icon: 'overview' },
      { to: '/models', key: 'models', label: '模型广场', icon: 'models' },
      { to: '/studio', key: 'admin-studio', label: '创作工作台', icon: 'studio' },
    ],
  },
  {
    id: 'scheduling',
    label: '账号与调度',
    items: [
      { to: '/accounts', key: 'accounts', label: '上游账户', icon: 'accounts' },
      { to: '/account-groups', key: 'account-groups', label: '分组管理', icon: 'account-groups' },
    ],
  },
  {
    id: 'access',
    label: '访问与用户',
    items: [
      { to: '/keys', key: 'keys', label: 'API Keys', icon: 'keys' },
      { to: '/users', key: 'users', label: '用户钱包', icon: 'users' },
    ],
  },
  {
    id: 'billing',
    label: '计费与套餐',
    items: [
      { to: '/payments', key: 'payments', label: '充值订单', icon: 'payments' },
      { to: '/redeem-codes', key: 'redeem-codes', label: '兑换码', icon: 'redeem-codes' },
      { to: '/subscription-plans', key: 'subscription-plans', label: '订阅套餐', icon: 'subscription-plans' },
    ],
  },
  {
    id: 'insights',
    label: '数据分析',
    items: [
      { to: '/logs', key: 'logs', label: '调用日志', icon: 'logs' },
      { to: '/stats', key: 'stats', label: '用量统计', icon: 'stats' },
    ],
  },
  {
    id: 'help',
    label: '文档与支持',
    items: [
      { to: '/docs', key: 'docs', label: '使用文档', icon: 'docs' },
      { to: '/docs/api', key: 'api-docs', label: 'API 文档', icon: 'api-docs' },
    ],
  },
  {
    id: 'system',
    label: '系统',
    items: [
      { to: '/settings', key: 'settings', label: '设置', icon: 'settings' },
    ],
  },
]

const balance = ref<number | null>(null)
const consoleStatus = ref<'checking' | 'online' | 'offline'>('checking')

async function loadBalance() {
  const version = auth.sessionVersion
  balance.value = null
  consoleStatus.value = 'checking'
  if (!auth.isAdmin) return
  try {
    const { data } = await api.get('/admin/me')
    if (version !== auth.sessionVersion) return
    consoleStatus.value = 'online'
    if (typeof data.balance === 'number') {
      balance.value = data.balance
    }
  } catch {
    if (version === auth.sessionVersion) consoleStatus.value = 'offline'
  }
}

watch(() => auth.sessionVersion, loadBalance, { immediate: true })
</script>

<template>
  <ConsoleLayout role="admin" :menu-groups="menuGroups" :display-name="auth.username || 'admin'" :balance="balance" :status="consoleStatus">
    <template #version><SystemVersionBadge /></template>
    <router-view />
  </ConsoleLayout>
</template>
