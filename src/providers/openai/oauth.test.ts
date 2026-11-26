import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildAuthorizeUrl, refreshToken } from './oauth'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('OpenAI OAuth', () => {
  it('builds the Codex-compatible authorization URL', () => {
    const url = new URL(buildAuthorizeUrl('state-1', 'challenge-1'))

    expect(url.origin + url.pathname).toBe('https://auth.openai.com/oauth/authorize')
    expect(url.searchParams.get('state')).toBe('state-1')
    expect(url.searchParams.get('code_challenge')).toBe('challenge-1')
    expect(url.searchParams.get('code_challenge_method')).toBe('S256')
    expect(url.searchParams.get('id_token_add_organizations')).toBe('true')
    expect(url.searchParams.get('codex_cli_simplified_flow')).toBe('true')
  })

  it('keeps the previous refresh token when refresh response omits refresh_token and rejects missing access_token', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ access_token: 'new-access', expires_in: 1800 }))
      .mockResolvedValueOnce(Response.json({ expires_in: 1800 }))

    const refreshed = await refreshToken('prev-refresh')
    expect(refreshed.accessToken).toBe('new-access')
    expect(refreshed.refreshToken).toBe('prev-refresh')

    await expect(refreshToken('prev-refresh')).rejects.toThrow(/did not return an access token/)
  })
})
