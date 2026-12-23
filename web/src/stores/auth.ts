import { computed, ref } from 'vue'
import { defineStore } from 'pinia'

const LEGACY_TOKEN_KEY = 'mb_token'
const LEGACY_USERNAME_KEY = 'mb_username'
const LEGACY_ROLE_KEY = 'mb_role'
const LAST_SESSION_ROLE_KEY = 'mb_last_session_role'

export type SessionRole = 'admin' | 'user'
export interface UserProfile { id: string; name: string; email: string; balance: number }

const TOKEN_KEY: Record<SessionRole, string> = {
  admin: 'mb_admin_token',
  user: 'mb_user_token',
}

const USERNAME_KEY: Record<SessionRole, string> = {
  admin: 'mb_admin_username',
  user: 'mb_user_username',
}

function initialRole(): SessionRole {
  const path = typeof window === 'undefined' ? '' : window.location.pathname
  return path.startsWith('/app') || path === '/user-login' ? 'user' : 'admin'
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  try {
    const payload = token.split('.')[1]
    if (!payload) return null
    const normalized = payload.replace(/-/g, '+').replace(/_/g, '/')
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=')
    return JSON.parse(atob(padded)) as Record<string, unknown>
  } catch {
    return null
  }
}

function roleFromToken(token: string): SessionRole | null {
  const role = decodeJwtPayload(token)?.role
  if (role === 'admin' || role === 'user') return role
  return null
}

function usernameFromToken(token: string): string | null {
  const payload = decodeJwtPayload(token)
  const value = payload?.email ?? payload?.name ?? payload?.sub
  return typeof value === 'string' && value ? value : null
}

function migrateLegacySession(): void {
  const legacyToken = localStorage.getItem(LEGACY_TOKEN_KEY)
  if (!legacyToken) return
  const legacyRole =
    roleFromToken(legacyToken) ??
    (localStorage.getItem(LEGACY_ROLE_KEY) === 'user' ? 'user' : 'admin')
  if (!localStorage.getItem(TOKEN_KEY[legacyRole])) {
    localStorage.setItem(TOKEN_KEY[legacyRole], legacyToken)
    const legacyUsername = usernameFromToken(legacyToken) ?? localStorage.getItem(LEGACY_USERNAME_KEY)
    if (legacyUsername) localStorage.setItem(USERNAME_KEY[legacyRole], legacyUsername)
  }
  localStorage.removeItem(LEGACY_TOKEN_KEY)
  localStorage.removeItem(LEGACY_USERNAME_KEY)
  localStorage.removeItem(LEGACY_ROLE_KEY)
}

/** Holds the active console session, with admin/user tokens stored separately. */
export const useAuthStore = defineStore('auth', () => {
  migrateLegacySession()

  const activeRole = ref<SessionRole>(initialRole())
  const token = ref<string | null>(localStorage.getItem(TOKEN_KEY[activeRole.value]))
  const username = ref<string | null>(localStorage.getItem(USERNAME_KEY[activeRole.value]))
  const sessionVersion = ref(0)
  const profile = ref<UserProfile | null>(null)
  let requested = 0
  let applied = 0

  function resetProfile(): void {
    sessionVersion.value++
    profile.value = null
  }

  /** Wallet and header requests share one ordering, including across route changes. */
  function beginProfileRead() {
    const version = sessionVersion.value
    const sequence = ++requested
    return (user: UserProfile) => {
      if (version !== sessionVersion.value || !isUser.value || sequence <= applied ||
          (userId.value && userId.value !== user.id)) return
      applied = sequence
      profile.value = user
    }
  }

  const isAuthenticated = computed(() => !!token.value)
  const isAdmin = computed(() => activeRole.value === 'admin' && !!token.value)
  const isUser = computed(() => activeRole.value === 'user' && !!token.value)
  const role = computed(() => activeRole.value)
  const userId = computed(() => {
    const subject = isUser.value && token.value ? decodeJwtPayload(token.value)?.sub : null
    return typeof subject === 'string' ? subject : null
  })

  function activateRole(newRole: SessionRole): void {
    const nextToken = localStorage.getItem(TOKEN_KEY[newRole])
    if (newRole !== activeRole.value || nextToken !== token.value) resetProfile()
    activeRole.value = newRole
    token.value = nextToken
    username.value = localStorage.getItem(USERNAME_KEY[newRole])
    if (token.value) localStorage.setItem(LAST_SESSION_ROLE_KEY, newRole)
  }

  function setSession(newToken: string, newUsername: string, newRole: SessionRole = 'admin'): void {
    localStorage.setItem(TOKEN_KEY[newRole], newToken)
    localStorage.setItem(USERNAME_KEY[newRole], newUsername)
    activateRole(newRole)
  }

  function clear(roleToClear: SessionRole = activeRole.value): void {
    localStorage.removeItem(TOKEN_KEY[roleToClear])
    localStorage.removeItem(USERNAME_KEY[roleToClear])
    localStorage.removeItem(LEGACY_TOKEN_KEY)
    localStorage.removeItem(LEGACY_USERNAME_KEY)
    localStorage.removeItem(LEGACY_ROLE_KEY)
    if (localStorage.getItem(LAST_SESSION_ROLE_KEY) === roleToClear) {
      const fallbackRole = roleToClear === 'admin' ? 'user' : 'admin'
      if (localStorage.getItem(TOKEN_KEY[fallbackRole])) {
        localStorage.setItem(LAST_SESSION_ROLE_KEY, fallbackRole)
      } else {
        localStorage.removeItem(LAST_SESSION_ROLE_KEY)
      }
    }
    if (roleToClear !== activeRole.value) return
    resetProfile()
    token.value = null
    username.value = null
  }

  function preferredSessionRole(): SessionRole | null {
    const lastRole = localStorage.getItem(LAST_SESSION_ROLE_KEY)
    if (
      (lastRole === 'admin' || lastRole === 'user') &&
      localStorage.getItem(TOKEN_KEY[lastRole])
    ) {
      return lastRole
    }
    if (localStorage.getItem(TOKEN_KEY.admin)) return 'admin'
    if (localStorage.getItem(TOKEN_KEY.user)) return 'user'
    return null
  }

  return {
    token,
    sessionVersion,
    profile,
    beginProfileRead,
    username,
    role,
    userId,
    isAuthenticated,
    isAdmin,
    isUser,
    activateRole,
    preferredSessionRole,
    setSession,
    clear,
  }
})
