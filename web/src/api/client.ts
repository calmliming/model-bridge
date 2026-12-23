import axios from 'axios'
import { useAuthStore } from '../stores/auth'
import { router } from '../router'

/** Shared axios instance pointed at the backend admin API. */
export const api = axios.create({ baseURL: '/api' })
const requestSessions = new WeakMap<object, number>()

api.interceptors.request.use((config) => {
  const auth = useAuthStore()
  if (auth.token) {
    requestSessions.set(config, auth.sessionVersion)
    config.headers.Authorization = `Bearer ${auth.token}`
  }
  return config
}, undefined, { synchronous: true })

api.interceptors.response.use(
  (response) => {
    const version = requestSessions.get(response.config)
    if (version != null && version !== useAuthStore().sessionVersion) throw new axios.CanceledError('会话已切换')
    return response
  },
  (error) => {
    if (axios.isAxiosError(error) && error.response?.status === 401) {
      const auth = useAuthStore()
      if (!error.config || requestSessions.get(error.config) !== auth.sessionVersion) return Promise.reject(error)
      const target = { name: auth.isUser ? 'user-login' : 'login' }
      auth.clear()
      if (router.currentRoute.value.name !== target.name) {
        void router.push(target)
      }
    }
    return Promise.reject(error)
  },
)

/** Extracts a human-readable message from a failed request. */
export function errMsg(error: unknown, fallback = '请求失败'): string {
  if (axios.isAxiosError(error)) {
    const data = error.response?.data as { error?: string } | undefined
    return data?.error ?? error.message ?? fallback
  }
  return fallback
}
