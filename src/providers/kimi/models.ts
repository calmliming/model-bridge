export const KIMI_K31_PRO = 'kimi-k3.1-pro'
export const KIMI_K31_PRO_HIGHSPEED = 'kimi-k3.1-pro-highspeed'
export const KIMI_K31_PRO_BARE = 'k3.1-pro'
export const KIMI_K31_PRO_HIGHSPEED_BARE = 'k3.1-pro-highspeed'

function lastModelSegment(model: string): string {
  const trimmed = model.trim().toLowerCase()
  const slash = trimmed.lastIndexOf('/')
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed
}

/** Resolves official K3.1 Pro IDs (prefixed, bare, or provider-qualified) to the canonical Moonshot ID. */
export function canonicalKimiK31Model(model: string): typeof KIMI_K31_PRO | typeof KIMI_K31_PRO_HIGHSPEED | null {
  const segment = lastModelSegment(model)
  if (segment === KIMI_K31_PRO || segment === KIMI_K31_PRO_BARE) return KIMI_K31_PRO
  if (segment === KIMI_K31_PRO_HIGHSPEED || segment === KIMI_K31_PRO_HIGHSPEED_BARE) return KIMI_K31_PRO_HIGHSPEED
  return null
}

export function isKimiK31Model(model: string): boolean {
  return canonicalKimiK31Model(model) !== null
}
