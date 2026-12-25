import { NextResponse } from 'next/server'
import type { McpOAuthClient } from '@/generated/prisma/client'
import { recordAuditEvent } from '@/lib/mcp/audit'
import { getMcpOAuthSettings } from '@/lib/mcp/config'
import { hashToken, safeLogErrorMeta } from '@/lib/mcp/crypto'
import { checkIpRateLimit, checkRateLimit } from '@/lib/mcp/rateLimit'
import { filterDownstreamScopes, joinScopes, sameResource, splitScopes } from '@/lib/mcp/serialization'
import { readResponseTextLimited } from '@/lib/mcp/ssrf'
import { prisma } from '@/lib/prisma'
import {
  authenticateOAuthClient,
  buildDcrClientResponse,
  createDcrClient,
  parseBasicAuthHeader,
  validateDcrMetadata,
  type ClientAuthFailure,
} from './clients'
import {
  exchangeAuthorizationCode,
  revokeClientOwnedToken,
  rotateRefreshToken,
} from './tokens'

const MAX_FORM_BODY_BYTES = 64 * 1024
const MAX_JSON_BODY_BYTES = 32 * 1024
const DCR_GC_AGE_MS = 24 * 60 * 60 * 1000

const OAUTH_RESPONSE_HEADERS: Record<string, string> = {
  'Cache-Control': 'no-store',
  Pragma: 'no-cache',
}

const DEFAULT_ERROR_DESCRIPTIONS: Record<string, string> = {
  invalid_request: 'Invalid OAuth request',
  invalid_client: 'Invalid client credentials',
  invalid_grant: 'Invalid or expired grant',
  invalid_scope: 'Requested scope is invalid or exceeds granted scope',
  invalid_target: 'Requested resource is invalid',
  invalid_redirect_uri: 'Invalid redirect URI',
  invalid_client_metadata: 'Invalid client metadata',
  unsupported_grant_type: 'Unsupported grant type',
  unauthorized_client: 'Client is not authorized to use this grant or endpoint',
  too_many_requests: 'Too many requests',
  server_error: 'Internal server error',
}

function oauthJson(
  body: Record<string, unknown>,
  status = 200,
  extraHeaders?: Record<string, string>,
): NextResponse {
  return NextResponse.json(body, {
    status,
    headers: {
      ...OAUTH_RESPONSE_HEADERS,
      ...extraHeaders,
    },
  })
}

function oauthError(
  status: number,
  error: string,
  errorDescription?: string,
  extraHeaders?: Record<string, string>,
): NextResponse {
  return oauthJson(
    {
      error,
      error_description: errorDescription || DEFAULT_ERROR_DESCRIPTIONS[error] || 'OAuth error',
    },
    status,
    extraHeaders,
  )
}

function retryAfterHeader(retryAfterSec: number): Record<string, string> {
  const seconds = Number.isFinite(retryAfterSec) ? Math.max(1, Math.ceil(retryAfterSec)) : 60
  return { 'Retry-After': String(seconds) }
}

function isContentLengthExceeded(request: Request, maxBytes: number): boolean {
  const raw = request.headers.get('content-length')
  if (!raw) return false
  const value = Number(raw)
  if (!Number.isFinite(value) || value < 0) return false
  return value > maxBytes
}

function isBodyLimitExceededError(error: unknown): boolean {
  return error instanceof Error && error.message.includes('превышает')
}

type FormParseResult =
  | { ok: true; params: URLSearchParams }
  | { ok: false; response: NextResponse }

async function readFormBody(request: Request): Promise<FormParseResult> {
  const contentType = (request.headers.get('content-type') || '').toLowerCase()
  if (!contentType.includes('application/x-www-form-urlencoded')) {
    return {
      ok: false,
      response: oauthError(400, 'invalid_request', 'Content-Type must be application/x-www-form-urlencoded'),
    }
  }

  if (isContentLengthExceeded(request, MAX_FORM_BODY_BYTES)) {
    return { ok: false, response: oauthError(400, 'invalid_request', 'Request body too large') }
  }

  let text: string
  try {
    text = await readResponseTextLimited(new Response(request.body), MAX_FORM_BODY_BYTES)
  } catch (error) {
    if (isBodyLimitExceededError(error)) {
      return { ok: false, response: oauthError(400, 'invalid_request', 'Request body too large') }
    }
    return { ok: false, response: oauthError(400, 'invalid_request', 'Failed to read request body') }
  }

  const params = new URLSearchParams(text)
  for (const key of new Set(params.keys())) {
    if (params.getAll(key).length > 1) {
      return {
        ok: false,
        response: oauthError(400, 'invalid_request', 'Duplicate request parameters are not allowed'),
      }
    }
  }

  return { ok: true, params }
}

function clientAuthFailureResponse(failure: ClientAuthFailure): NextResponse {
  return oauthError(
    failure.status,
    failure.error,
    failure.errorDescription,
    failure.wwwAuthenticate ? { 'WWW-Authenticate': failure.wwwAuthenticate } : undefined,
  )
}

async function authenticateRequestClient(
  request: Request,
  params: URLSearchParams,
): Promise<{ ok: true; client: McpOAuthClient } | { ok: false; response: NextResponse }> {
  const authHeader = request.headers.get('authorization')
  const basic = parseBasicAuthHeader(authHeader)
  const candidateClientId = basic.attempted
    ? basic.credentials?.clientId || null
    : params.get('client_id')

  const client = candidateClientId
    ? await prisma.mcpOAuthClient.findUnique({ where: { clientId: candidateClientId } })
    : null

  const result = authenticateOAuthClient(client, params, authHeader)
  if (!result.ok) {
    return { ok: false, response: clientAuthFailureResponse(result) }
  }
  return { ok: true, client: result.client }
}

export async function handleTokenRequest(request: Request): Promise<Response> {
  try {
    const rateLimit = await checkIpRateLimit('oauth_token', request, 300, 60)
    if (!rateLimit.ok) {
      return oauthJson({ error: 'too_many_requests' }, 429, retryAfterHeader(rateLimit.retryAfterSec))
    }

    const form = await readFormBody(request)
    if (!form.ok) return form.response
    const params = form.params

    const clientAuth = await authenticateRequestClient(request, params)
    if (!clientAuth.ok) return clientAuth.response

    const grantType = params.get('grant_type')
    if (grantType === 'authorization_code') {
      return await handleAuthorizationCodeGrant(clientAuth.client, params)
    }
    if (grantType === 'refresh_token') {
      return await handleRefreshTokenGrant(clientAuth.client, params)
    }
    return oauthError(400, 'unsupported_grant_type')
  } catch (error) {
    console.error('mcp.oauth.error', safeLogErrorMeta(error))
    return oauthJson({ error: 'server_error' }, 500)
  }
}

async function handleAuthorizationCodeGrant(
  client: McpOAuthClient,
  params: URLSearchParams,
): Promise<NextResponse> {
  const code = params.get('code')
  const codeVerifier = params.get('code_verifier')
  const redirectUri = params.get('redirect_uri')

  if (!code || !codeVerifier || !redirectUri) {
    return oauthError(400, 'invalid_request')
  }

  const record = await prisma.mcpAuthorizationCode.findUnique({
    where: { codeHash: hashToken(code) },
    include: { client: true, grant: true },
  })
  if (!record) {
    return oauthError(400, 'invalid_grant')
  }

  if (record.clientRefId !== client.id || record.redirectUri !== redirectUri) {
    return oauthError(400, 'invalid_grant')
  }

  if (client.disabledAt !== null || (record.client && record.client.disabledAt !== null)) {
    return oauthError(400, 'invalid_grant')
  }

  const resourceParam = params.get('resource')
  if (resourceParam !== null && !sameResource(resourceParam, record.resource)) {
    return oauthError(400, 'invalid_target')
  }

  const settings = await getMcpOAuthSettings()
  const outcome = await exchangeAuthorizationCode({
    codeId: record.id,
    grantId: record.grantId,
    clientRefId: client.id,
    clientDisabled: client.disabledAt !== null,
    redirectUri,
    codeVerifier,
    accessTokenTtlSeconds: settings.accessTokenTtlSeconds,
    refreshTokenTtlDays: settings.refreshTokenTtlDays,
    refreshFamilyMaxDays: settings.refreshFamilyMaxDays,
  })

  if (!outcome.ok) {
    if (outcome.reason === 'replay') {
      await recordAuditEvent({
        eventType: 'code_replay',
        outcome: 'denied',
        clientId: client.clientId,
        grantId: record.grantId,
        integrationId: record.integrationId,
        detailCode: 'invalid_grant',
      })
    }
    return oauthError(400, 'invalid_grant')
  }

  await recordAuditEvent({
    eventType: 'token_issued',
    outcome: 'ok',
    clientId: client.clientId,
    grantId: record.grantId,
    integrationId: record.integrationId,
    detailCode: 'authorization_code',
  })

  return oauthJson({
    access_token: outcome.pair.accessToken,
    token_type: 'Bearer',
    expires_in: settings.accessTokenTtlSeconds,
    refresh_token: outcome.pair.refreshToken,
    scope: outcome.pair.scope,
  })
}

async function handleRefreshTokenGrant(
  client: McpOAuthClient,
  params: URLSearchParams,
): Promise<NextResponse> {
  const refreshToken = params.get('refresh_token')
  if (!refreshToken) {
    return oauthError(400, 'invalid_request')
  }

  const row = await prisma.mcpToken.findUnique({
    where: { tokenHash: hashToken(refreshToken) },
    include: { grant: true, client: true },
  })
  if (!row || row.kind !== 'refresh') {
    return oauthError(400, 'invalid_grant')
  }

  // Ownership and input validation before the transaction so bad scope/resource or foreign
  // requests never burn or revoke someone else's refresh token.
  if (row.clientRefId !== client.id || client.disabledAt !== null || (row.client && row.client.disabledAt !== null)) {
    return oauthError(400, 'invalid_grant')
  }

  const resourceParam = params.get('resource')
  if (resourceParam !== null && !sameResource(resourceParam, row.resource)) {
    return oauthError(400, 'invalid_target')
  }

  let nextScopes = row.scopes
  const scopeParam = params.get('scope')
  if (scopeParam !== null) {
    const requested = splitScopes(scopeParam)
    const original = new Set(splitScopes(row.scopes))
    const isValidSubset =
      requested.length > 0 &&
      requested.every((scope) => original.has(scope) && filterDownstreamScopes([scope]).length > 0)
    if (!isValidSubset) {
      return oauthError(400, 'invalid_scope')
    }
    nextScopes = joinScopes(requested)
  }

  const settings = await getMcpOAuthSettings()
  const outcome = await rotateRefreshToken({
    tokenId: row.id,
    grantId: row.grantId,
    clientRefId: client.id,
    clientDisabled: client.disabledAt !== null,
    scopes: nextScopes,
    accessTokenTtlSeconds: settings.accessTokenTtlSeconds,
    refreshTokenTtlDays: settings.refreshTokenTtlDays,
    refreshFamilyMaxDays: settings.refreshFamilyMaxDays,
  })

  if (!outcome.ok) {
    if (outcome.reason === 'reuse') {
      await recordAuditEvent({
        eventType: 'refresh_token_reuse',
        outcome: 'denied',
        clientId: client.clientId,
        grantId: row.grantId,
        integrationId: row.integrationId,
        detailCode: 'refresh_token',
      })
    }
    return oauthError(400, 'invalid_grant')
  }

  await recordAuditEvent({
    eventType: 'token_issued',
    outcome: 'ok',
    clientId: client.clientId,
    grantId: row.grantId,
    integrationId: row.integrationId,
    detailCode: 'refresh_token',
  })

  return oauthJson({
    access_token: outcome.pair.accessToken,
    token_type: 'Bearer',
    expires_in: settings.accessTokenTtlSeconds,
    refresh_token: outcome.pair.refreshToken,
    scope: outcome.pair.scope,
  })
}

export async function handleRegisterRequest(request: Request): Promise<Response> {
  try {
    const ipRateLimit = await checkIpRateLimit('oauth_register', request, 10, 60)
    if (!ipRateLimit.ok) {
      return oauthJson({ error: 'too_many_requests' }, 429, retryAfterHeader(ipRateLimit.retryAfterSec))
    }

    const globalRateLimit = await checkRateLimit('oauth_register:global', 100, 3600)
    if (!globalRateLimit.ok) {
      return oauthJson({ error: 'too_many_requests' }, 429, retryAfterHeader(globalRateLimit.retryAfterSec))
    }

    const settings = await getMcpOAuthSettings()
    if (!settings.dcrEnabled) {
      return oauthJson({ error: 'unauthorized_client' }, 403)
    }

    const contentType = (request.headers.get('content-type') || '').toLowerCase().trim()
    if (!contentType.startsWith('application/json')) {
      return oauthError(400, 'invalid_client_metadata', 'Content-Type must be application/json')
    }

    if (isContentLengthExceeded(request, MAX_JSON_BODY_BYTES)) {
      return oauthError(400, 'invalid_client_metadata', 'Request body too large')
    }

    let text: string
    try {
      text = await readResponseTextLimited(new Response(request.body), MAX_JSON_BODY_BYTES)
    } catch (error) {
      if (isBodyLimitExceededError(error)) {
        return oauthError(400, 'invalid_client_metadata', 'Request body too large')
      }
      return oauthError(400, 'invalid_client_metadata', 'Failed to read request body')
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return oauthError(400, 'invalid_client_metadata', 'Request body must be valid JSON')
    }

    const validation = validateDcrMetadata(parsed)
    if (!validation.ok) {
      return oauthError(validation.status, validation.error, validation.errorDescription)
    }

    try {
      const cutoff = new Date(Date.now() - DCR_GC_AGE_MS)
      await prisma.mcpOAuthClient.deleteMany({
        where: {
          kind: 'dcr',
          createdAt: { lt: cutoff },
          grants: { none: {} },
          oauthRequests: { none: {} },
        },
      })
    } catch {
      // Lazy cleanup is best-effort and must never block registration.
    }

    const activeDcrCount = await prisma.mcpOAuthClient.count({
      where: { kind: 'dcr', disabledAt: null },
    })
    if (activeDcrCount >= settings.maxDcrClients) {
      return oauthJson(
        { error: 'too_many_requests', error_description: 'Too many registered clients' },
        429,
        { 'Retry-After': '60' },
      )
    }

    const { client, clientSecret } = await createDcrClient({ metadata: validation.metadata })

    await recordAuditEvent({
      eventType: 'client_registered',
      outcome: 'ok',
      clientId: client.clientId,
      detailCode: validation.metadata.tokenEndpointAuthMethod,
    })

    return oauthJson(buildDcrClientResponse({ client, clientSecret }), 201)
  } catch (error) {
    console.error('mcp.oauth.error', safeLogErrorMeta(error))
    return oauthJson({ error: 'server_error' }, 500)
  }
}

export async function handleRevokeRequest(request: Request): Promise<Response> {
  try {
    const rateLimit = await checkIpRateLimit('oauth_revoke', request, 300, 60)
    if (!rateLimit.ok) {
      return oauthJson({ error: 'too_many_requests' }, 429, retryAfterHeader(rateLimit.retryAfterSec))
    }

    const form = await readFormBody(request)
    if (!form.ok) return form.response
    const params = form.params

    const clientAuth = await authenticateRequestClient(request, params)
    if (!clientAuth.ok) return clientAuth.response

    const token = params.get('token')
    if (token === null || token === '') {
      return oauthError(400, 'invalid_request')
    }

    const { revoked, token: tokenRow } = await revokeClientOwnedToken(clientAuth.client.id, token)
    if (revoked && tokenRow) {
      await recordAuditEvent({
        eventType: 'token_revoked',
        outcome: 'ok',
        clientId: clientAuth.client.clientId,
        grantId: tokenRow.grantId,
        integrationId: tokenRow.integrationId,
        detailCode: tokenRow.kind === 'refresh' ? 'refresh_token' : 'access_token',
      })
    }

    return oauthJson({}, 200)
  } catch (error) {
    console.error('mcp.oauth.error', safeLogErrorMeta(error))
    return oauthJson({ error: 'server_error' }, 500)
  }
}
