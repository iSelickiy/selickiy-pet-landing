import { createHash, randomBytes } from 'node:crypto'
import { nextTestIp, readJson } from './testHttp'

export type PkcePair = {
  codeVerifier: string
  codeChallenge: string
}

export function generatePkce(): PkcePair {
  const codeVerifier = randomBytes(32).toString('base64url') // 43 chars
  const codeChallenge = createHash('sha256').update(codeVerifier, 'utf8').digest('base64url')
  return { codeVerifier, codeChallenge }
}

export const DEFAULT_REDIRECT_URI = 'http://127.0.0.1:18931/callback'

export type RegisteredClient = {
  response: Response
  body: Record<string, unknown>
  clientId: string
  redirectUri: string
  clientSecret?: string
}

export async function registerDcrClient(
  baseUrl: string,
  overrides: Record<string, unknown> = {},
  redirectUri: string = DEFAULT_REDIRECT_URI,
): Promise<RegisteredClient> {
  const payload = {
    redirect_uris: [redirectUri],
    token_endpoint_auth_method: 'none',
    client_name: 'Manual Integration Test Client',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    ...overrides,
  }
  const response = await fetch(`${baseUrl}/oauth/register`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'Content-Type': 'application/json',
      'x-forwarded-for': nextTestIp(),
    },
    body: JSON.stringify(payload),
  })
  const body = await readJson<Record<string, unknown>>(response)
  const clientId = String(body.client_id || '')
  if (!response.ok) {
    throw new Error(`DCR registration failed (${response.status}): ${JSON.stringify(body)}`)
  }
  const uris = Array.isArray(body.redirect_uris) ? body.redirect_uris : [redirectUri]
  return {
    response,
    body,
    clientId,
    redirectUri: String(uris[0] || redirectUri),
    clientSecret: typeof body.client_secret === 'string' ? body.client_secret : undefined,
  }
}

export function buildAuthorizeUrl(
  baseUrl: string,
  opts: {
    clientId: string
    redirectUri?: string
    scope?: string
    state?: string
    resource?: string
    codeChallenge?: string
    responseType?: string
    codeChallengeMethod?: string
    omitChallenge?: boolean
  },
): URL {
  const url = new URL(`${baseUrl}/oauth/authorize`)
  url.searchParams.set('response_type', opts.responseType ?? 'code')
  url.searchParams.set('client_id', opts.clientId)
  if (opts.redirectUri !== undefined) url.searchParams.set('redirect_uri', opts.redirectUri)
  if (!opts.omitChallenge) url.searchParams.set('code_challenge', opts.codeChallenge || generatePkce().codeChallenge)
  url.searchParams.set('code_challenge_method', opts.codeChallengeMethod ?? 'S256')
  if (opts.scope !== undefined) url.searchParams.set('scope', opts.scope)
  if (opts.state !== undefined) url.searchParams.set('state', opts.state)
  if (opts.resource !== undefined) url.searchParams.set('resource', opts.resource)
  return url
}

export type AuthorizeStepResult = {
  response: Response
  location: string | null
  targetUrl: URL | null
  reqId: string | null
  codeVerifier: string
}

export async function startAuthorize(
  baseUrl: string,
  opts: Parameters<typeof buildAuthorizeUrl>[1],
): Promise<AuthorizeStepResult> {
  const pkce = opts.codeChallenge
    ? { codeVerifier: '', codeChallenge: opts.codeChallenge }
    : generatePkce()
  const url = buildAuthorizeUrl(baseUrl, { ...opts, codeChallenge: opts.codeChallenge ?? pkce.codeChallenge })
  const response = await fetch(url.toString(), {
    method: 'GET',
    redirect: 'manual',
    headers: { 'x-forwarded-for': nextTestIp() },
  })
  const location = response.headers.get('location')
  const targetUrl = location ? new URL(location, url) : null
  const reqId = targetUrl?.searchParams.get('req') ?? null
  return { response, location, targetUrl, reqId, codeVerifier: pkce.codeVerifier }
}

export type ConsentStepResult = {
  response: Response
  location: string | null
  callbackUrl: URL | null
  code: string | null
}

export async function postConsentDecision(
  baseUrl: string,
  opts: {
    reqId: string
    decision?: string
    scopes?: string[]
    origin?: string | null
    extraFields?: Array<[string, string]>
  },
): Promise<ConsentStepResult> {
  const form = new URLSearchParams()
  form.set('req', opts.reqId)
  form.set('decision', opts.decision ?? 'allow')
  for (const scope of opts.scopes ?? ['mcp:read', 'mcp:write']) {
    form.append('scope', scope)
  }
  for (const [key, value] of opts.extraFields ?? []) {
    form.append(key, value)
  }

  const headers = new Headers({
    'Content-Type': 'application/x-www-form-urlencoded',
    'x-forwarded-for': nextTestIp(),
  })
  if (opts.origin !== null) headers.set('origin', opts.origin ?? baseUrl)

  const response = await fetch(`${baseUrl}/oauth/consent/decision`, {
    method: 'POST',
    redirect: 'manual',
    headers,
    body: form.toString(),
  })
  const location = response.headers.get('location')
  const callbackUrl = location ? new URL(location, baseUrl) : null
  return {
    response,
    location,
    callbackUrl,
    code: callbackUrl?.searchParams.get('code') ?? null,
  }
}

export async function exchangeToken(
  baseUrl: string,
  params: Record<string, string>,
  headers?: Record<string, string>,
): Promise<{ response: Response; body: Record<string, unknown> }> {
  const form = new URLSearchParams(params)
  const response = await fetch(`${baseUrl}/oauth/token`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'x-forwarded-for': nextTestIp(),
      ...headers,
    },
    body: form.toString(),
  })
  const body = await readJson<Record<string, unknown>>(response)
  return { response, body }
}

export type CompleteOAuthResult = {
  accessToken: string
  refreshToken: string
  scope: string
  clientId: string
  redirectUri: string
  code: string
  codeVerifier: string
  callbackUrl: URL
}

/**
 * Full non-SDK OAuth 2.1 authorization_code + PKCE S256 flow (DCR -> authorize -> consent -> token).
 */
export async function completeOAuthCodeFlow(
  baseUrl: string,
  opts: {
    slug?: string
    scope?: string
    consentScopes?: string[]
    redirectUri?: string
    state?: string
    clientId?: string
    tokenEndpointAuthMethod?: 'none' | 'client_secret_basic' | 'client_secret_post'
    clientAuthHeader?: string
    clientSecretParam?: string
  } = {},
): Promise<CompleteOAuthResult> {
  const redirectUri = opts.redirectUri ?? DEFAULT_REDIRECT_URI
  const clientId =
    opts.clientId ?? (await registerDcrClient(baseUrl, { redirect_uris: [redirectUri] }, redirectUri)).clientId
  const pkce = generatePkce()
  const resource = opts.slug ? `${baseUrl}/mcp/${opts.slug}` : undefined

  const authStep = await startAuthorize(baseUrl, {
    clientId,
    redirectUri,
    codeChallenge: pkce.codeChallenge,
    scope: opts.scope ?? 'mcp:read',
    state: opts.state ?? 'state-' + randomBytes(6).toString('hex'),
    resource,
  })
  if (!authStep.reqId) {
    throw new Error(`Expected consent request redirect, got HTTP ${authStep.response.status} -> ${authStep.location}`)
  }

  const consent = await postConsentDecision(baseUrl, {
    reqId: authStep.reqId,
    scopes: opts.consentScopes ?? (opts.scope ? opts.scope.split(/\s+/) : ['mcp:read']),
  })
  if (!consent.code || !consent.callbackUrl) {
    throw new Error(`Consent did not return code: HTTP ${consent.response.status} -> ${consent.location}`)
  }

  const params: Record<string, string> = {
    grant_type: 'authorization_code',
    code: consent.code,
    code_verifier: pkce.codeVerifier,
    redirect_uri: redirectUri,
    client_id: clientId,
  }
  if (resource) params.resource = resource
  if (opts.clientSecretParam !== undefined) params.client_secret = opts.clientSecretParam

  const token = await exchangeToken(
    baseUrl,
    params,
    opts.clientAuthHeader ? { Authorization: opts.clientAuthHeader } : undefined,
  )
  if (!token.response.ok) {
    throw new Error(`Token exchange failed (${token.response.status}): ${JSON.stringify(token.body)}`)
  }

  return {
    accessToken: String(token.body.access_token || ''),
    refreshToken: String(token.body.refresh_token || ''),
    scope: String(token.body.scope || ''),
    clientId,
    redirectUri,
    code: consent.code,
    codeVerifier: pkce.codeVerifier,
    callbackUrl: consent.callbackUrl,
  }
}
