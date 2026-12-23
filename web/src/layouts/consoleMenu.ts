import type { SessionRole } from '../stores/auth'

export const menuIconPaths = {
  overview: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
  models: 'm12 2 9 5v10l-9 5-9-5V7zM3 7l9 5 9-5m-9 5v10M8 4.5l9 5',
  studio: 'm4 20 3.5-.7L19 7.8 16.2 5 4.7 16.5 4 20ZM14 7.2l2.8 2.8M7 3v6M4 6h6m9 8v6m-3-3h6',
  accounts: 'M5 3h14a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Zm0 10h14a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4a2 2 0 0 1 2-2ZM7 7h.1M7 17h.1',
  'account-groups': 'm12 3 10 5-10 5L2 8l10-5ZM2 12l10 5 10-5M2 16l10 5 10-5',
  keys: 'M21 8.5a5.5 5.5 0 0 1-7.2 5.25L11 16.5H8.5V19H6v2H3v-4l7.2-7.2A5.5 5.5 0 1 1 21 8.5ZM16 7.5h.1',
  users: 'M15 21v-2a4 4 0 0 0-4-4H7a4 4 0 0 0-4 4v2M13 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0Zm4-3.8a4 4 0 0 1 0 7.6m4 10.2v-2a4 4 0 0 0-3-3.9',
  payments: 'M5 21V3l3 1.5L12 3l4 1.5L19 3v18l-3-1.5-4 1.5-4-1.5L5 21ZM9 9h6m-6 4h4',
  'redeem-codes': 'M3 5h18v5a2 2 0 1 0 0 4v5H3v-5a2 2 0 0 0 0-4V5Zm12 0v2m0 4v2m0 4v2',
  'subscription-plans': 'M4 4h16q2 0 2 2v12q0 2-2 2H4q-2 0-2-2V6q0-2 2-2ZM2 9h20M6 15h5',
  logs: 'M6 3h8l5 5v11q0 2-2 2H6q-2 0-2-2V5q0-2 2-2Zm8 0v6h5M8 12h7m-7 4h5',
  stats: 'M3 20V10h4v10zm7 0V3h4v17zm7 0v-7h4v7z',
  docs: 'M12 6C9 4 5 4 2 5v14c3-1 7-1 10 1 3-2 7-2 10-1V5c-3-1-7-1-10 1Zm0 0v14',
  'api-docs': 'M7 7 2 12l5 5M17 7l5 5-5 5M14 4l-4 16',
  settings: 'M9 5 10 2h4l1 3 2 1 3-.5 2 3.5-2 2v2l2 2-2 3.5-3-.5-2 1-1 3h-4l-1-3-2-1-3 .5L2 15l2-2v-2L2 9l2-3.5 3 .5 2-1Zm6.5 7a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0Z',
}

export interface MenuGroup {
  id: string
  label: string
  items: {
    to: string
    key: string
    label: string
    icon: keyof typeof menuIconPaths
  }[]
}

// Secondary pages are normally reached from the overview or settings.
const secondaryPages: Record<SessionRole, MenuGroup['items'][number]> = {
  admin: { to: '/management', key: 'management', label: '管理访问与策略', icon: 'settings' },
  user: { to: '/app/mcp', key: 'user-mcp', label: 'MCP 接入', icon: 'api-docs' },
}

export function consolePages(groups: MenuGroup[], role: SessionRole) {
  const pages = groups.flatMap(group => group.items.map(item => ({ ...item, group: group.label })))
  return [...pages, { ...secondaryPages[role], group: role === 'admin' ? '系统' : '接入与用量' }]
}

export function searchPages(pages: ReturnType<typeof consolePages>, query: string) {
  const term = query.trim().toLowerCase()
  if (!term) return pages
  return pages.filter(item => [item.group, item.label, item.to, item.icon === 'keys' ? '密钥' : '']
    .some(word => word.toLowerCase().includes(term)))
}
