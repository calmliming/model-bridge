import { readBoundedText } from '../../http/bodyLimits'
import { ProxyAgent } from 'undici'
import { config } from '../../config'
import { fetchWithConnectTimeout } from '../../http/upstream'
import { googleErrorMessage } from '../google/errors'

const HOSTS = new Set(['oauth2.googleapis.com', 'cloudcode-pa.googleapis.com', 'daily-cloudcode-pa.googleapis.com'])
let proxy: ProxyAgent | undefined

export function antigravityUserAgent(): string {
  const version = config.ANTIGRAVITY_USER_AGENT_VERSION
  const arch = process.arch === 'x64' ? 'amd64' : process.arch === 'ia32' ? '386' : process.arch
  const platform = process.platform === 'win32' ? 'windows' : process.platform
  // The build number belongs to this release only. Respect version overrides.
  const build = version === '2.42.0' ? '; cl=1047352452' : ''
  return `antigravity/hub/${version} (aidev_client; os_type=${platform}; arch=${arch}${build})`
}

/** All native Antigravity traffic shares the administrator's configured egress. */
export function fetchAntigravity(url: string, init: RequestInit, timeoutMs = 30_000): Promise<Response> {
  const target = new URL(url)
  if (target.protocol !== 'https:' || !HOSTS.has(target.hostname) || target.username || target.password || (target.port && target.port !== '443')) {
    throw new Error('Unsupported Antigravity upstream endpoint')
  }
  if (config.ANTIGRAVITY_PROXY_URL) proxy ??= new ProxyAgent(config.ANTIGRAVITY_PROXY_URL)
  return fetchWithConnectTimeout(url, init, timeoutMs, proxy)
}

export async function closeAntigravityDispatcher(): Promise<void> {
  const active = proxy
  proxy = undefined
  await active?.close()
}

export function antigravityHeaders(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'user-agent': antigravityUserAgent(), accept: 'application/json' }
}

export function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

export async function antigravityJson(token: string, action: 'loadCodeAssist' | 'onboardUser' | 'fetchAvailableModels', body: unknown): Promise<Record<string, unknown>> {
  // Discovery must describe the same endpoint used for generation. OAuth
  // onboarding remains on production, independently of the generation host.
  const host = action === 'fetchAvailableModels' ? config.ANTIGRAVITY_API_HOST : 'cloudcode-pa.googleapis.com'
  const response = await fetchAntigravity(`https://${host}/v1internal:${action}`, {
    method: 'POST', headers: antigravityHeaders(token), body: JSON.stringify(body), signal: AbortSignal.timeout(30_000),
  })
  if (!response.ok) throw new Error(`${action} failed (${response.status}): ${googleErrorMessage(response.status, await readBoundedText(response))}`)
  const data = object(await response.json())
  if (!data) throw new Error(`${action} returned invalid JSON`)
  if (data.error) throw new Error(`${action} failed (400): ${googleErrorMessage(400, JSON.stringify(data))}`)
  return data
}
