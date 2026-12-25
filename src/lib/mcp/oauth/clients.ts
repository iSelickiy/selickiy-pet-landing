import { randomBytes, randomUUID } from 'node:crypto'
import type { McpOAuthClient } from '@/generated/prisma/client'
import { hashToken, safeEqual } from '@/lib/mcp/crypto'
import { parseStringArray } from '@/lib/mcp/serialization'
import { prisma } from '@/lib/prisma'

export const TOKEN_ENDPOINT_AUTH_METHODS = ['none', 'client_secret_basic', 'client_secret_post'] as const
export type TokenEndpointAuthMethod = (typeof TOKEN_ENDPOINT_AUTH_METHODS)[number]

export const SUPPORTED_GRANT_TYPES = ['authorization_code', 'refresh_token'] as const
export const SUPPORTED_RESPONSE_TYPES = ['code'] as const

export const BASIC_REALM = 'mcp-oauth'
export const BASIC_WWW_AUTHENTICATE = `Basic realm="${BASIC_REALM}"`
export const DEFAULT_CLIENT_NAME = 'MCP client'
export const MAX_CLIENT_NAME_LENGTH = 120
export const MAX_REDIRECT_URIS = 10
export const MAX_REDIRECT_URI_LENGTH = 2048

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/g
const URL_CONTROL_CHARS_RE = /[\u0000-\u0020\u007f]/

export function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase()
  const bare = lower.startsWith('[') && lower.endsWith(']') ? lower.slice(1, -1) : lower
  return bare === 'localhost' || bare === '127.0.0.1' || bare === '::1'
}

export function isValidRedirectUri(uri: unknown): uri is string {
  if (typeof uri !== 'string') return false
  if (!uri || uri.length > MAX_REDIRECT_URI_LENGTH) return false
  if (uri !== uri.trim()) return false
  if (URL_CONTROL_CHARS_RE.test(uri)) return false
  if (uri.includes('#')) return false

  let url: URL
  try {
    url = new URL(uri)
  } catch {
    return false
  }

  if (url.username || url.password) return false
  if (url.hash || url.href.includes('#')) return false
  if (!url.hostname) return false

  if (url.protocol === 'https:') return true
  if (url.protocol === 'http:' && isLoopbackHostname(url.hostname)) return true
  return false
}

export type RedirectUrisValidation =
  | { ok: true; redirectUris: string[] }
  | { ok: false; error: 'invalid_redirect_uri'; errorDescription: string }

export function validateRedirectUris(value: unknown): RedirectUrisValidation {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_REDIRECT_URIS) {
    return {
      ok: false,
      error: 'invalid_redirect_uri',
      errorDescription: `redirect_uris must be an array of 1 to ${MAX_REDIRECT_URIS} URLs`,
    }
  }
  const redirectUris: string[] = []
  for (const item of value) {
    if (!isValidRedirectUri(item)) {
      return {
        ok: false,
        error: 'invalid_redirect_uri',
        errorDescription: 'Each redirect_uri must be a valid HTTPS URL or loopback HTTP URL without fragment or userinfo',
      }
    }
    if (!redirectUris.includes(item)) redirectUris.push(item)
  }
  if (redirectUris.length === 0) {
    return { ok: false, error: 'invalid_redirect_uri', errorDescription: 'redirect_uris must not be empty' }
  }
  return { ok: true, redirectUris }
}

/**
 * Exact string match, or RFC 8252 loopback port relaxation where only `port` may differ
 * and both URLs use `http:` on the exact same loopback hostname, pathname and search.
 */
export function redirectUriMatches(requested: string, registered: string): boolean {
  if (typeof requested !== 'string' || typeof registered !== 'string') return false
  if (requested === registered) return true

  let requestedUrl: URL
  let registeredUrl: URL
  try {
    requestedUrl = new URL(requested)
    registeredUrl = new URL(registered)
  } catch {
    return false
  }

  if (requestedUrl.protocol !== 'http:' || registeredUrl.protocol !== 'http:') return false
  if (!isLoopbackHostname(requestedUrl.hostname) || !isLoopbackHostname(registeredUrl.hostname)) return false
  if (requestedUrl.username || requestedUrl.password || registeredUrl.username || registeredUrl.password) return false
  if (requested.includes('#') || registered.includes('#') || requestedUrl.hash || registeredUrl.hash) return false

  return (
    requestedUrl.protocol === registeredUrl.protocol &&
    requestedUrl.hostname === registeredUrl.hostname &&
    requestedUrl.pathname === registeredUrl.pathname &&
    requestedUrl.search === registeredUrl.search
  )
}

export function redirectUriMatchesAny(requested: string, registeredUris: readonly string[]): boolean {
  return registeredUris.some((registered) => redirectUriMatches(requested, registered))
}

export function cleanClientName(value: unknown): string {
  if (typeof value !== 'string') return DEFAULT_CLIENT_NAME
  const cleaned = value.replace(CONTROL_CHARS_RE, '').trim()
  if (!cleaned) return DEFAULT_CLIENT_NAME
  const truncated = Array.from(cleaned).slice(0, MAX_CLIENT_NAME_LENGTH).join('')
  return truncated || DEFAULT_CLIENT_NAME
}

export type ValidatedDcrMetadata = {
  redirectUris: string[]
  clientName: string
  tokenEndpointAuthMethod: TokenEndpointAuthMethod
}

export type DcrMetadataValidation =
  | { ok: true; metadata: ValidatedDcrMetadata }
  | {
      ok: false
      status: 400
      error: 'invalid_redirect_uri' | 'invalid_client_metadata'
      errorDescription: string
    }

export function validateDcrMetadata(body: unknown): DcrMetadataValidation {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return {
      ok: false,
      status: 400,
      error: 'invalid_client_metadata',
      errorDescription: 'Client metadata must be a JSON object',
    }
  }

  const record = body as Record<string, unknown>

  if ('software_statement' in record) {
    return {
      ok: false,
      status: 400,
      error: 'invalid_client_metadata',
      errorDescription: 'software_statement is not supported',
    }
  }

  const redirectResult = validateRedirectUris(record.redirect_uris)
  if (!redirectResult.ok) {
    return { ok: false, status: 400, error: 'invalid_redirect_uri', errorDescription: redirectResult.errorDescription }
  }

  if (record.grant_types !== undefined) {
    const grantTypes = record.grant_types
    if (
      !Array.isArray(grantTypes) ||
      !grantTypes.every(
        (gt) => typeof gt === 'string' && (SUPPORTED_GRANT_TYPES as readonly string[]).includes(gt),
      )
    ) {
      return {
        ok: false,
        status: 400,
        error: 'invalid_client_metadata',
        errorDescription: 'grant_types may only include authorization_code and refresh_token',
      }
    }
  }

  if (record.response_types !== undefined) {
    const responseTypes = record.response_types
    if (!Array.isArray(responseTypes) || responseTypes.length !== 1 || responseTypes[0] !== 'code') {
      return {
        ok: false,
        status: 400,
        error: 'invalid_client_metadata',
        errorDescription: "response_types must be ['code']",
      }
    }
  }

  let tokenEndpointAuthMethod: TokenEndpointAuthMethod = 'none'
  if (record.token_endpoint_auth_method !== undefined) {
    if (
      typeof record.token_endpoint_auth_method !== 'string' ||
      !(TOKEN_ENDPOINT_AUTH_METHODS as readonly string[]).includes(record.token_endpoint_auth_method)
    ) {
      return {
        ok: false,
        status: 400,
        error: 'invalid_client_metadata',
        errorDescription: 'Unsupported token_endpoint_auth_method',
      }
    }
    tokenEndpointAuthMethod = record.token_endpoint_auth_method as TokenEndpointAuthMethod
  }

  return {
    ok: true,
    metadata: {
      redirectUris: redirectResult.redirectUris,
      clientName: cleanClientName(record.client_name),
      tokenEndpointAuthMethod,
    },
  }
}

export async function createDcrClient(input: {
  metadata: ValidatedDcrMetadata
  now?: Date
}): Promise<{ client: McpOAuthClient; clientSecret: string | null }> {
  const now = input.now ?? new Date()
  const clientId = randomUUID()
  const internalId = randomUUID()
  const clientSecret =
    input.metadata.tokenEndpointAuthMethod === 'none' ? null : randomBytes(32).toString('hex')

  const client = await prisma.mcpOAuthClient.create({
    data: {
      id: internalId,
      clientId,
      kind: 'dcr',
      clientName: input.metadata.clientName,
      redirectUris: JSON.stringify(input.metadata.redirectUris),
      tokenEndpointAuthMethod: input.metadata.tokenEndpointAuthMethod,
      clientSecretHash: clientSecret ? hashToken(clientSecret) : null,
      clientIdIssuedAt: now,
      disabledAt: null,
    },
  })

  return { client, clientSecret }
}

export function buildDcrClientResponse(input: {
  client: McpOAuthClient
  clientSecret?: string | null
}) {
  const { client, clientSecret } = input
  const issuedAtDate = client.clientIdIssuedAt instanceof Date ? client.clientIdIssuedAt : new Date()
  return {
    redirect_uris: parseStringArray(client.redirectUris),
    token_endpoint_auth_method: client.tokenEndpointAuthMethod,
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    client_name: client.clientName,
    client_id: client.clientId,
    client_id_issued_at: Math.floor(issuedAtDate.getTime() / 1000),
    ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
  }
}

export function decodeBasicPart(part: string): string {
  try {
    return decodeURIComponent(part)
  } catch {
    return part
  }
}

export function parseBasicAuthHeader(authHeader: string | null): {
  attempted: boolean
  credentials: { clientId: string; clientSecret: string } | null
} {
  if (!authHeader || typeof authHeader !== 'string') return { attempted: false, credentials: null }
  const trimmed = authHeader.trim()
  if (!/^Basic(?:\s+|$)/i.test(trimmed)) return { attempted: false, credentials: null }

  const encoded = trimmed.replace(/^Basic\s*/i, '').trim()
  if (!encoded) return { attempted: true, credentials: null }

  try {
    const decoded = Buffer.from(encoded, 'base64').toString('utf8')
    const separatorIndex = decoded.indexOf(':')
    if (separatorIndex < 0) return { attempted: true, credentials: null }
    const rawClientId = decoded.slice(0, separatorIndex)
    const rawSecret = decoded.slice(separatorIndex + 1)
    return {
      attempted: true,
      credentials: {
        clientId: decodeBasicPart(rawClientId),
        clientSecret: decodeBasicPart(rawSecret),
      },
    }
  } catch {
    return { attempted: true, credentials: null }
  }
}

export type ClientAuthSuccess = {
  ok: true
  client: McpOAuthClient
  method: TokenEndpointAuthMethod
}

export type ClientAuthFailure = {
  ok: false
  status: 400 | 401
  error: string
  errorCode: string
  errorDescription: string
  wwwAuthenticate?: string
}

export type ClientAuthResult = ClientAuthSuccess | ClientAuthFailure

function invalidClientFailure(triedBasic: boolean, errorDescription = 'Invalid client credentials'): ClientAuthFailure {
  return {
    ok: false,
    status: triedBasic ? 401 : 400,
    error: 'invalid_client',
    errorCode: 'invalid_client',
    errorDescription,
    ...(triedBasic ? { wwwAuthenticate: BASIC_WWW_AUTHENTICATE } : {}),
  }
}

export function authenticateOAuthClient(
  client: McpOAuthClient | null,
  params: URLSearchParams,
  authHeader: string | null,
): ClientAuthResult {
  const basic = parseBasicAuthHeader(authHeader)
  const triedBasic = basic.attempted
  const bodyClientId = params.get('client_id')
  const bodyClientSecret = params.get('client_secret')
  const hasNonEmptyBodySecret = typeof bodyClientSecret === 'string' && bodyClientSecret.length > 0

  if (triedBasic && hasNonEmptyBodySecret) {
    return {
      ok: false,
      status: 400,
      error: 'invalid_request',
      errorCode: 'invalid_request',
      errorDescription: 'Client must not use multiple authentication methods',
    }
  }

  const hasUnsupportedAuthHeader =
    Boolean(authHeader && authHeader.trim()) && !triedBasic

  if (triedBasic && !basic.credentials) {
    return invalidClientFailure(true)
  }
  if (hasUnsupportedAuthHeader) {
    return invalidClientFailure(false)
  }

  if (!client || client.disabledAt !== null) {
    return invalidClientFailure(triedBasic)
  }

  if (client.tokenEndpointAuthMethod === 'none') {
    if (bodyClientSecret !== null && bodyClientSecret !== '') {
      return invalidClientFailure(triedBasic)
    }
    if (!bodyClientId || !safeEqual(bodyClientId, client.clientId)) {
      return invalidClientFailure(triedBasic)
    }
    if (triedBasic && basic.credentials) {
      if (basic.credentials.clientSecret !== '' || !safeEqual(basic.credentials.clientId, client.clientId)) {
        return invalidClientFailure(true)
      }
    }
    return { ok: true, client, method: 'none' }
  }

  // Confidential client
  if (bodyClientId !== null && !safeEqual(bodyClientId, client.clientId)) {
    return invalidClientFailure(triedBasic)
  }

  let presentedSecret: string | null = null
  let method: TokenEndpointAuthMethod = 'client_secret_post'

  if (triedBasic && basic.credentials) {
    if (!safeEqual(basic.credentials.clientId, client.clientId) || basic.credentials.clientSecret === '') {
      return invalidClientFailure(true)
    }
    presentedSecret = basic.credentials.clientSecret
    method = 'client_secret_basic'
  } else if (typeof bodyClientSecret === 'string' && bodyClientSecret.length > 0) {
    presentedSecret = bodyClientSecret
    method = 'client_secret_post'
  }

  if (!presentedSecret || !client.clientSecretHash) {
    return invalidClientFailure(triedBasic)
  }

  const presentedHash = hashToken(presentedSecret)
  if (!safeEqual(presentedHash, client.clientSecretHash)) {
    return invalidClientFailure(triedBasic)
  }

  return { ok: true, client, method }
}
