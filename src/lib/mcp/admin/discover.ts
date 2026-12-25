import { z } from 'zod'
import { SsrfBlockedError, assertUrlAllowed, fetchSafeText } from '@/lib/mcp/ssrf'
import { AdminServiceError } from './errors'
import type { DiscoverDeps } from './deps'
import { isLoopbackHostname } from './validation'

export type DiscoverResult = {
  found: boolean
  authorizeUrl?: string
  tokenUrl?: string
  registrationUrl?: string
  userInfoUrl?: string
  scopes?: string[]
  message: string
}

const discoverSchema = z.object({
  upstreamUrl: z.string().trim().min(1).max(2048),
  oauthBaseUrl: z.string().max(2048).optional(),
  allowPrivate: z.boolean().optional(),
})

const OIDC_SERVICE_SCOPES = new Set(['openid', 'profile', 'email', 'offline_access'])
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function parseJsonObjectSafe(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text)
    return isPlainObject(parsed) ? parsed : null
  } catch {
    return null
  }
}

function isUsableHttpEndpointUrl(value: string): boolean {
  if (!value || CONTROL_CHARS_RE.test(value) || value.includes('#')) return false
  try {
    const u = new URL(value)
    if (u.username || u.password || u.hash || !u.hostname) return false
    if (u.protocol === 'https:') return true
    return u.protocol === 'http:' && isLoopbackHostname(u.hostname)
  } catch {
    return false
  }
}

function toDiscoveredUserInfoUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed.startsWith('https://') || !isUsableHttpEndpointUrl(trimmed)) return undefined
  return trimmed
}

function toCleanUpstreamScopes(rawScopes: unknown): string[] {
  if (!Array.isArray(rawScopes)) return []
  const clean: string[] = []
  for (const item of rawScopes) {
    if (typeof item !== 'string') continue
    const scope = item.trim()
    if (!scope || scope.length > 128 || /\s/.test(scope)) continue
    if (OIDC_SERVICE_SCOPES.has(scope)) continue
    if (!clean.includes(scope)) clean.push(scope)
  }
  return clean
}

function pushUnique(list: string[], value: string): void {
  if (value && !list.includes(value)) list.push(value)
}

export async function discoverUpstreamOAuth(
  input: unknown,
  deps: DiscoverDeps = {},
): Promise<DiscoverResult> {
  const parsed = discoverSchema.parse(input ?? {})
  const allowPrivate = Boolean(parsed.allowPrivate)
  const assertUrl = deps.assertUrlAllowed ?? assertUrlAllowed
  const fetchText = deps.fetchSafeText ?? fetchSafeText

  let upstreamUrl: URL
  try {
    if (parsed.upstreamUrl.includes('#') || CONTROL_CHARS_RE.test(parsed.upstreamUrl)) {
      throw new SsrfBlockedError('URL не должен содержать фрагмент (#) или управляющие символы.')
    }
    upstreamUrl = await assertUrl(parsed.upstreamUrl, { allowPrivate })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Адрес заблокирован политикой безопасности.'
    throw new AdminServiceError(400, 'VALIDATION_ERROR', message, { upstreamUrl: message })
  }

  const oauthBaseRaw = parsed.oauthBaseUrl?.trim() ?? ''
  let oauthBaseUrl: URL | null = null
  if (oauthBaseRaw) {
    try {
      if (oauthBaseRaw.includes('#') || CONTROL_CHARS_RE.test(oauthBaseRaw)) {
        throw new SsrfBlockedError('URL OAuth-сервера не должен содержать фрагмент (#) или управляющие символы.')
      }
      oauthBaseUrl = await assertUrl(oauthBaseRaw, { allowPrivate })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Адрес OAuth-сервера заблокирован политикой безопасности.'
      throw new AdminServiceError(400, 'VALIDATION_ERROR', message, { oauthBaseUrl: message })
    }
  }

  const fetchOptions = {
    timeoutMs: 6000,
    maxBytes: 128 * 1024,
    allowPrivate,
  }

  let lastHttpStatus: number | null = null
  let networkOrRedirectFailure = false

  async function tryAsMetadataForIssuers(issuers: string[]): Promise<DiscoverResult | null> {
    for (const issuer of issuers) {
      let issuerUrl: URL
      try {
        issuerUrl = new URL(issuer)
      } catch {
        continue
      }
      const base = issuer.replace(/\/+$/, '')
      const issuerPath = issuerUrl.pathname.replace(/\/+$/, '')
      const metadataUrls: string[] = []
      // RFC 8414 path-appended and path-inserted forms + OIDC discovery forms (Keycloak/Auth0 style paths).
      pushUnique(metadataUrls, `${base}/.well-known/oauth-authorization-server`)
      if (issuerPath) {
        pushUnique(
          metadataUrls,
          `${issuerUrl.origin}/.well-known/oauth-authorization-server${issuerPath}`,
        )
      }
      pushUnique(metadataUrls, `${base}/.well-known/openid-configuration`)
      if (issuerPath) {
        pushUnique(metadataUrls, `${issuerUrl.origin}/.well-known/openid-configuration${issuerPath}`)
        pushUnique(metadataUrls, `${issuerUrl.origin}/.well-known/oauth-authorization-server`)
        pushUnique(metadataUrls, `${issuerUrl.origin}/.well-known/openid-configuration`)
      }

      for (const metadataUrl of metadataUrls) {
        try {
          const res = await fetchText(
            metadataUrl,
            { method: 'GET', redirect: 'manual', headers: { accept: 'application/json' } },
            fetchOptions,
          )
          if (res.status !== 200) {
            lastHttpStatus = res.status
            continue
          }
          const json = parseJsonObjectSafe(res.text)
          if (!json) continue

          const authorizeUrl =
            typeof json.authorization_endpoint === 'string' ? json.authorization_endpoint.trim() : ''
          const tokenUrl =
            typeof json.token_endpoint === 'string' ? json.token_endpoint.trim() : ''
          if (!isUsableHttpEndpointUrl(authorizeUrl) || !isUsableHttpEndpointUrl(tokenUrl)) {
            continue
          }

          const result: DiscoverResult = {
            found: true,
            authorizeUrl,
            tokenUrl,
            message: 'OAuth-метаданные найдены — адреса авторизации и токена заполнены автоматически.',
          }
          if (
            typeof json.registration_endpoint === 'string' &&
            isUsableHttpEndpointUrl(json.registration_endpoint.trim())
          ) {
            result.registrationUrl = json.registration_endpoint.trim()
          }

          const userInfoUrl = toDiscoveredUserInfoUrl(json.userinfo_endpoint)
          if (userInfoUrl) result.userInfoUrl = userInfoUrl

          // Only service-specific scopes from AS metadata. Strip openid/profile/email/offline_access
          // so the provider does not force OIDC id_token flows. When nothing service-specific remains
          // (or scopes_supported is absent), return scopes: [] — the UI must NOT overwrite the scopes
          // field on an empty list, leaving it empty means "all scopes configured for the app".
          result.scopes = toCleanUpstreamScopes(json.scopes_supported)

          return result
        } catch {
          networkOrRedirectFailure = true
          continue
        }
      }
    }
    return null
  }

  // 1. If an explicit OAuth server URL is given (e.g. OAuth on another domain than MCP), try it first.
  if (oauthBaseUrl) {
    const oauthBaseIssuers: string[] = []
    pushUnique(oauthBaseIssuers, oauthBaseUrl.toString().replace(/\/+$/, ''))
    if (oauthBaseUrl.pathname.replace(/\/+$/, '')) {
      pushUnique(oauthBaseIssuers, oauthBaseUrl.origin)
    }
    const directResult = await tryAsMetadataForIssuers(oauthBaseIssuers)
    if (directResult) return directResult
  }

  // 2. Standard chain from upstreamUrl: PRM -> authorization_servers -> AS metadata, then upstream origin.
  const origin = upstreamUrl.origin
  const cleanPath = upstreamUrl.pathname.replace(/\/+$/, '')
  const prmUrls: string[] = []
  if (cleanPath) {
    pushUnique(prmUrls, `${origin}/.well-known/oauth-protected-resource${cleanPath}`)
  }
  pushUnique(prmUrls, `${origin}/.well-known/oauth-protected-resource`)

  const issuers: string[] = []
  for (const prmUrl of prmUrls) {
    try {
      const res = await fetchText(
        prmUrl,
        { method: 'GET', redirect: 'manual', headers: { accept: 'application/json' } },
        fetchOptions,
      )
      if (res.status !== 200) {
        lastHttpStatus = res.status
        continue
      }
      const json = parseJsonObjectSafe(res.text)
      if (!json) continue

      if (Array.isArray(json.authorization_servers)) {
        for (const server of json.authorization_servers) {
          if (typeof server !== 'string') continue
          const trimmed = server.trim()
          if (isUsableHttpEndpointUrl(trimmed)) pushUnique(issuers, trimmed)
        }
      }
      break
    } catch {
      networkOrRedirectFailure = true
      continue
    }
  }

  pushUnique(issuers, origin)
  if (cleanPath) pushUnique(issuers, `${origin}${cleanPath}`)

  const chainedResult = await tryAsMetadataForIssuers(issuers)
  if (chainedResult) return chainedResult

  const detail = networkOrRedirectFailure
    ? ' (сервер не ответил на запрос метаданных, вернул перенаправление или ответил ошибкой)'
    : lastHttpStatus !== null
      ? ` (последний ответ сервера: HTTP ${lastHttpStatus})`
      : ''

  return {
    found: false,
    message: `Не удалось автоматически найти адреса OAuth у этого адреса${detail}. Заполните Authorization URL и Token URL вручную.`,
  }
}
