import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { AxiosError, type AxiosResponse } from 'axios'
import { useAuthStore } from './src/stores/auth'
import { api } from './src/api/client'
import { router } from './src/router'

vi.mock('./src/router', () => ({ router: { currentRoute: { value: { name: 'user-overview' } }, push: vi.fn() } }))

beforeEach(() => {
  const data = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value),
    removeItem: (key: string) => data.delete(key),
  })
  setActivePinia(createPinia())
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('profile refresh order', () => {
  const user = { id: 'a', name: 'Alice', email: 'a@example.test', balance: 20 }

  it('ignores a late header read and accepts a real balance decrease', () => {
    const auth = useAuthStore()
    auth.setSession('session-a', 'Alice', 'user')
    const header = auth.beginProfileRead()
    const wallet = auth.beginProfileRead()
    wallet(user)
    header({ ...user, balance: 1 })
    expect(auth.profile?.balance).toBe(20)
    auth.beginProfileRead()({ ...user, balance: 10 })
    expect(auth.profile?.balance).toBe(10)
  })

  it('clears the former profile on logout or role changes and ignores old completions', () => {
    const auth = useAuthStore()
    auth.setSession('session-a', 'Alice', 'user')
    auth.beginProfileRead()(user)
    const stale = auth.beginProfileRead()
    auth.setSession('admin', 'admin', 'admin')
    expect(auth.profile).toBeNull()
    auth.activateRole('user')
    stale(user)
    expect(auth.profile).toBeNull()
    auth.beginProfileRead()(user)
    auth.clear()
    expect(auth.profile).toBeNull()
  })

  it.each([200, 401])('discards a late HTTP %i after switching users', async status => {
    const auth = useAuthStore()
    auth.setSession('session-a', 'Alice', 'user')
    const request = api.get('/users/me', { adapter: async config => {
      auth.setSession('session-b', 'Bob', 'user')
      const response: AxiosResponse = { status, config, data: user, statusText: '', headers: {} }
      if (status === 401) throw new AxiosError('expired', 'ERR_BAD_REQUEST', config, null, response)
      return response
    } })
    await expect(request).rejects.toBeDefined()
    expect(auth.token).toBe('session-b')
    expect(router.push).not.toHaveBeenCalled()
  })

  it('still expires the active user on a current 401', async () => {
    const auth = useAuthStore()
    auth.setSession('session-a', 'Alice', 'user')
    await expect(api.get('/users/me', { adapter: async config => {
      throw new AxiosError('expired', 'ERR_BAD_REQUEST', config, null, { status: 401, config, data: {}, statusText: '', headers: {} })
    } })).rejects.toBeDefined()
    expect(auth.token).toBeNull()
    expect(router.push).toHaveBeenCalledWith({ name: 'user-login' })
  })
})
