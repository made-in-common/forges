import type { Fetcher } from '../fetch.ts'
import type { BaseOptions, InstallationToken, InstallationTokenOptions } from '../model.ts'
import type { AppAuth, TokenAuth } from '../provider.ts'
import { signEdDsaJwt } from '../crypto.ts'
import { installationTokens, REFRESH_MARGIN_MS } from '../utils.ts'

/**
 * A user access token (what the Origin CLI sends, for example
 * `CURSOR_AUTH_TOKEN`), or an Origin App: its id and Ed25519 PKCS#8 private
 * key, optionally scoped to one installation. Personal Cursor API keys are
 * not Origin bearer tokens.
 */
export type CursorOriginAuth = TokenAuth | AppAuth

export interface OriginAppCredentials {
  appJwt: () => Promise<string>
  installationTokenDetails: (installationId: string, options?: InstallationTokenOptions) => Promise<InstallationToken>
  installationToken: (installationId: string, options?: BaseOptions) => Promise<string>
}

const JWT_LIFETIME_SECONDS = 300

export function createOriginAppCredentials(auth: AppAuth, createFetcher: (authHeaders: () => Promise<Record<string, string>>) => Fetcher): OriginAppCredentials {
  let jwt: { value: string, expiresAt: number } | undefined
  const appId = String(auth.appId)

  async function appJwt(): Promise<string> {
    if (jwt && jwt.expiresAt > Date.now() + REFRESH_MARGIN_MS) {
      return jwt.value
    }
    return mintAppJwt()
  }

  async function mintAppJwt(): Promise<string> {
    const now = Math.floor(Date.now() / 1000)
    const value = await signEdDsaJwt(auth.privateKey, {
      iss: appId,
      aud: 'origin-apps',
      iat: now,
      exp: now + JWT_LIFETIME_SECONDS,
    }, appId)
    jwt = { value, expiresAt: (now + JWT_LIFETIME_SECONDS) * 1000 }
    return value
  }

  // Origin caps the installation token at the expiry of the JWT that minted it.
  const fetcher = createFetcher(async () => ({ authorization: `Bearer ${await mintAppJwt()}` }))

  const installationTokenDetails = installationTokens(async (installationId) => {
    const { data } = await fetcher.json<{ token: string, expiresAt: string }>(`/app/installations/${installationId}/access_tokens`, { method: 'POST', json: {} })
    return {
      token: data.token,
      expiresAt: new Date(data.expiresAt),
      permissions: {},
    }
  })

  return {
    appJwt,
    installationTokenDetails,
    installationToken: async (installationId, options) => (await installationTokenDetails(installationId, options)).token,
  }
}
