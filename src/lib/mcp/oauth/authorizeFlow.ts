import { randomUUID } from 'node:crypto'
import { prisma } from '@/lib/prisma'
import { getCanonicalIssuer, getMcpOAuthSettings, getMcpResourceUrl } from '@/lib/mcp/config'
import { hashToken, randomToken } from '@/lib/mcp/crypto'
import {
  filterDownstreamScopes,
  joinScopes,
  parseStringArray,
  sameResource,
  splitScopes,
} from '@/lib/mcp/serialization'
import { recordAuditEvent } from '@/lib/mcp/audit'
import { safeAdminCallbackUrl } from '@/lib/authRedirect'

export const AUTHORIZE_QUERY_KEYS = [
  'client_id',
  'redirect_uri',
  'response_type',
  'code_challenge',
  'code_challenge_method',
  'scope',
  'state',
  'resource',
] as const

export type AuthorizeQueryKey = (typeof AUTHORIZE_QUERY_KEYS)[number]

export type AuthorizeParams = {
  client_id?: string
  redirect_uri?: string
  response_type?: string
  code_challenge?: string
  code_challenge_method?: string
  scope?: string
  state?: string
  resource?: string
}

export type AuthorizeHtmlError = {
  kind: 'html_error'
  status: number
  message: string
}

export type AuthorizeRedirect = {
  kind: 'redirect'
  location: string
  status: 302
}

export type AuthorizeFlowResult = AuthorizeHtmlError | AuthorizeRedirect

export type ParseAuthorizeParamsResult =
  | { ok: true; params: AuthorizeParams; cleanSearchParams: URLSearchParams }
  | { ok: false; error: AuthorizeHtmlError }

export type ConsentSecurityHeadersInput = {
  contentType: string | null
  origin: string | null
  host: string | null
  secFetchSite: string | null
}

export type ConsentFormValues = {
  reqId: string
  decision: 'allow' | 'deny'
  selectedScopes: string[]
}

export type ParseConsentFormResult =
  | { ok: true; value: ConsentFormValues }
  | { ok: false; status: number; message: string }

export type SubmitConsentDecisionInput = {
  reqId: string
  decision: string
  selectedScopes: string[]
  sessionEmail: string | null
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])
const PKCE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/
const MAX_STATE_LENGTH = 1024
const MAX_CONSENT_BODY_BYTES = 32 * 1024
const OAUTH_REQUEST_TTL_MS = 10 * 60 * 1000

function htmlError(status: number, message: string): AuthorizeHtmlError {
  return { kind: 'html_error', status, message }
}

function redirect(location: string): AuthorizeRedirect {
  return { kind: 'redirect', location, status: 302 }
}

function pickAuthorizeParams(source: AuthorizeParams): AuthorizeParams {
  const params: AuthorizeParams = {}
  for (const key of AUTHORIZE_QUERY_KEYS) {
    const value = source[key]
    if (typeof value === 'string') params[key] = value
  }
  return params
}

function buildCleanSearchParams(params: AuthorizeParams): URLSearchParams {
  const clean = new URLSearchParams()
  for (const key of AUTHORIZE_QUERY_KEYS) {
    const value = params[key]
    if (value !== undefined) clean.set(key, value)
  }
  return clean
}

function buildOAuthRedirectLocation(
  redirectUri: string,
  params: Record<string, string>,
  state: string | null | undefined,
): string {
  const u = new URL(redirectUri)
  for (const [key, value] of Object.entries(params)) {
    u.searchParams.set(key, value)
  }
  if (state !== null && state !== undefined) {
    u.searchParams.set('state', state)
  }
  u.searchParams.set('iss', getCanonicalIssuer())
  return u.toString()
}

function buildAuthorizeLoginLocation(cleanSearchParams: URLSearchParams): string {
  const loginUrl = new URL('/admin/login', getCanonicalIssuer())
  loginUrl.searchParams.set('callbackUrl', '/oauth/authorize?' + cleanSearchParams.toString())
  return loginUrl.toString()
}

/**
 * RFC 6749 exact string match, with the OAuth 2.1 native-client loopback exception:
 * only the port may differ when both URLs are http:// on the exact same loopback hostname.
 * Fragments (#) and non-http(s) schemes are never accepted.
 */
export function redirectUriMatches(requested: string, registered: string): boolean {
  if (typeof requested !== 'string' || typeof registered !== 'string') return false
  if (!requested || requested.includes('#')) return false

  let u1: URL
  let u2: URL
  try {
    u1 = new URL(requested)
    u2 = new URL(registered)
  } catch {
    return false
  }

  if (u1.hash || u2.hash) return false
  if (u1.protocol !== 'https:' && u1.protocol !== 'http:') return false
  if (u1.protocol !== u2.protocol) return false

  if (requested === registered) return true

  if (
    u1.protocol === 'http:' &&
    u2.protocol === 'http:' &&
    LOOPBACK_HOSTS.has(u1.hostname) &&
    LOOPBACK_HOSTS.has(u2.hostname) &&
    u1.hostname === u2.hostname
  ) {
    return (
      u1.pathname === u2.pathname &&
      u1.search === u2.search &&
      u1.username === u2.username &&
      u1.password === u2.password
    )
  }

  return false
}

export function parseAuthorizeParams(url: URL): ParseAuthorizeParamsResult {
  const searchParams = url.searchParams
  for (const key of new Set(searchParams.keys())) {
    if (searchParams.getAll(key).length > 1) {
      return {
        ok: false,
        error: htmlError(400, 'Запрос авторизации содержит повторяющиеся параметры.'),
      }
    }
  }

  const params: AuthorizeParams = {}
  for (const key of AUTHORIZE_QUERY_KEYS) {
    const value = searchParams.get(key)
    if (value !== null) params[key] = value
  }

  return { ok: true, params, cleanSearchParams: buildCleanSearchParams(params) }
}

export async function resolveAuthorizeRequest(
  input: URL | AuthorizeParams,
  options: { sessionEmail?: string | null; sessionExists?: boolean } = {},
): Promise<AuthorizeFlowResult> {
  let params: AuthorizeParams
  let cleanSearchParams: URLSearchParams

  if (input instanceof URL) {
    const parsed = parseAuthorizeParams(input)
    if (!parsed.ok) return parsed.error
    params = parsed.params
    cleanSearchParams = parsed.cleanSearchParams
  } else {
    params = pickAuthorizeParams(input)
    cleanSearchParams = buildCleanSearchParams(params)
  }

  // ---------- Phase 1: never redirect on failure ----------
  const clientIdParam = params.client_id
  if (!clientIdParam) {
    return htmlError(400, 'В запросе авторизации не указан client_id.')
  }

  const client = await prisma.mcpOAuthClient.findUnique({
    where: { clientId: clientIdParam },
  })
  if (!client || client.disabledAt !== null) {
    return htmlError(400, 'Клиент не найден или отключён.')
  }

  const registeredUris = parseStringArray(client.redirectUris)
  let requestedRedirectUri = params.redirect_uri
  if (requestedRedirectUri === undefined) {
    if (registeredUris.length !== 1) {
      return htmlError(
        400,
        registeredUris.length > 1
          ? 'Параметр redirect_uri обязателен, так как у клиента зарегистрировано несколько адресов.'
          : 'Параметр redirect_uri не указан, а у клиента нет зарегистрированных адресов.',
      )
    }
    requestedRedirectUri = registeredUris[0]
  }

  if (!requestedRedirectUri || requestedRedirectUri.includes('#')) {
    return htmlError(
      400,
      'Адрес redirect_uri некорректен или не совпадает с зарегистрированными адресами клиента.',
    )
  }
  const redirectUri = requestedRedirectUri

  const matchedRegistered = registeredUris.some((registered) =>
    redirectUriMatches(redirectUri, registered),
  )
  if (!matchedRegistered) {
    return htmlError(
      400,
      'Адрес redirect_uri некорректен или не совпадает с зарегистрированными адресами клиента.',
    )
  }

  // redirectUri is verified below this line — Phase 2 may redirect to it.
  const rawState = params.state
  const validState = rawState !== undefined && rawState.length <= MAX_STATE_LENGTH ? rawState : undefined

  const phase2Error = (code: string, description: string): AuthorizeRedirect =>
    redirect(
      buildOAuthRedirectLocation(
        redirectUri,
        { error: code, error_description: description },
        validState,
      ),
    )

  if (params.response_type !== 'code') {
    return phase2Error('invalid_request', 'Параметр response_type должен быть равен code.')
  }

  const codeChallenge = params.code_challenge
  if (typeof codeChallenge !== 'string' || !PKCE_CHALLENGE_RE.test(codeChallenge)) {
    return phase2Error('invalid_request', 'Некорректный параметр code_challenge для PKCE.')
  }

  if (params.code_challenge_method !== 'S256') {
    return phase2Error('invalid_request', 'Поддерживается только метод PKCE S256.')
  }

  if (rawState !== undefined && rawState.length > MAX_STATE_LENGTH) {
    return redirect(
      buildOAuthRedirectLocation(
        redirectUri,
        { error: 'invalid_request', error_description: 'Параметр state слишком длинный.' },
        undefined,
      ),
    )
  }

  const integrations = await prisma.mcpIntegration.findMany({
    orderBy: { createdAt: 'asc' },
  })
  if (integrations.length === 0) {
    return htmlError(503, 'Прокси ещё не настроен владельцем')
  }

  let selectedIntegration: (typeof integrations)[number] | undefined
  if (params.resource !== undefined) {
    const requestedResource = params.resource
    selectedIntegration = integrations.find((item) =>
      sameResource(requestedResource, getMcpResourceUrl(item.slug)),
    )
    if (!selectedIntegration) {
      return phase2Error('invalid_target', 'Указанный resource не обслуживается этим сервером.')
    }
  } else {
    selectedIntegration =
      integrations.find((item) => item.enabled) ?? integrations[0]
  }

  if (!selectedIntegration) {
    return htmlError(503, 'Прокси ещё не настроен владельцем')
  }
  const integration = selectedIntegration

  if (integration.enabled === false) {
    return htmlError(503, 'Интеграция выключена владельцем в админке.')
  }

  let scopes: string[]
  if (params.scope !== undefined && params.scope.trim() !== '') {
    scopes = filterDownstreamScopes(splitScopes(params.scope))
    if (scopes.length === 0) {
      return phase2Error('invalid_scope', 'Запрошенные scope не поддерживаются.')
    }
  } else {
    // Client did not restrict scope: let consent show both downstream scopes;
    // the consent page preselects integration.defaultScopes.
    scopes = filterDownstreamScopes(['mcp:read', 'mcp:write'])
  }

  const sessionEmail = options.sessionEmail ?? null
  if (!sessionEmail) {
    if (options.sessionExists === true) {
      return htmlError(
        403,
        'Ваш аккаунт вошёл в админку, но не входит в список разрешённых для подтверждения MCP OAuth доступов (проверьте настройку MCP_OAUTH_ADMIN_EMAILS).',
      )
    }
    return redirect(buildAuthorizeLoginLocation(cleanSearchParams))
  }

  const id = randomUUID()
  const record = await prisma.mcpOAuthRequest.create({
    data: {
      id,
      clientRefId: client.id,
      integrationId: integration.id,
      subjectEmail: sessionEmail,
      redirectUri,
      codeChallenge,
      scopes: joinScopes(scopes),
      state: rawState ?? null,
      resource: getMcpResourceUrl(integration.slug),
      expiresAt: new Date(Date.now() + OAUTH_REQUEST_TTL_MS),
    },
  })

  await recordAuditEvent({
    eventType: 'authorize_requested',
    clientId: client.clientId,
    integrationId: integration.id,
    integrationSlug: integration.slug,
    outcome: 'ok',
  })

  const reqId = record?.id ?? id
  return redirect(`${getCanonicalIssuer()}/oauth/consent?req=${reqId}`)
}

export function validateConsentSecurityHeaders(
  input: ConsentSecurityHeadersInput,
): { ok: true } | { ok: false; status: number; message: string } {
  const contentType = (input.contentType || '').toLowerCase()
  if (!contentType.includes('application/x-www-form-urlencoded')) {
    return {
      ok: false,
      status: 400,
      message: 'Ожидается форма application/x-www-form-urlencoded.',
    }
  }

  const secFetchSite =
    input.secFetchSite !== null && input.secFetchSite !== '' ? input.secFetchSite : null
  if (secFetchSite !== null && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
    return {
      ok: false,
      status: 403,
      message: 'Запрос отклонён по политике происхождения (Sec-Fetch-Site).',
    }
  }

  if (input.origin !== null) {
    let originUrl: URL
    try {
      originUrl = new URL(input.origin)
    } catch {
      return { ok: false, status: 403, message: 'Некорректный заголовок Origin.' }
    }
    if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') {
      return { ok: false, status: 403, message: 'Некорректный заголовок Origin.' }
    }

    const isLoopbackOrigin =
      LOOPBACK_HOSTS.has(originUrl.hostname) || originUrl.hostname === '::1'
    if (originUrl.protocol !== 'https:' && !isLoopbackOrigin) {
      return { ok: false, status: 403, message: 'Origin должен использовать HTTPS.' }
    }

    let issuerHost: string | null = null
    try {
      issuerHost = new URL(getCanonicalIssuer()).host
    } catch {
      issuerHost = null
    }

    if (originUrl.host !== input.host && originUrl.host !== issuerHost) {
      return { ok: false, status: 403, message: 'Запрос отклонён: несовпадение Origin.' }
    }
    return { ok: true }
  }

  if (input.secFetchSite === 'same-origin' || input.secFetchSite === 'none') {
    return { ok: true }
  }

  return {
    ok: false,
    status: 403,
    message: 'Запрос отклонён по политике происхождения (Sec-Fetch-Site).',
  }
}

export function parseConsentFormBody(text: string): ParseConsentFormResult {
  if (Buffer.byteLength(text, 'utf8') > MAX_CONSENT_BODY_BYTES) {
    return { ok: false, status: 400, message: 'Тело запроса превышает допустимый размер (32 КБ).' }
  }

  const params = new URLSearchParams(text)

  if (params.getAll('req').length > 1) {
    return { ok: false, status: 400, message: 'Параметр req указан несколько раз.' }
  }
  if (params.getAll('decision').length > 1) {
    return { ok: false, status: 400, message: 'Параметр decision указан несколько раз.' }
  }

  const reqId = params.get('req')
  if (!reqId || reqId.length > 200) {
    return { ok: false, status: 400, message: 'Не указан корректный идентификатор запроса req.' }
  }

  const decision = params.get('decision')
  if (decision !== 'allow' && decision !== 'deny') {
    return {
      ok: false,
      status: 400,
      message: 'Некорректное решение: ожидается allow или deny.',
    }
  }

  return {
    ok: true,
    value: {
      reqId,
      decision,
      selectedScopes: params.getAll('scope'),
    },
  }
}

export async function submitConsentDecision(
  input: SubmitConsentDecisionInput,
): Promise<AuthorizeFlowResult> {
  const reqId = typeof input.reqId === 'string' ? input.reqId : ''
  if (!reqId) {
    return htmlError(400, 'Не указан идентификатор запроса req.')
  }

  if (input.decision !== 'allow' && input.decision !== 'deny') {
    return htmlError(400, 'Некорректное решение: ожидается allow или deny.')
  }

  const sessionEmail = input.sessionEmail
  if (!sessionEmail) {
    const callbackUrl = safeAdminCallbackUrl('/oauth/consent?req=' + encodeURIComponent(reqId))
    const loginUrl = new URL('/admin/login', getCanonicalIssuer())
    loginUrl.searchParams.set('callbackUrl', callbackUrl)
    return redirect(loginUrl.toString())
  }

  const existing = await prisma.mcpOAuthRequest.findUnique({ where: { id: reqId } })
  if (!existing || existing.subjectEmail !== sessionEmail) {
    return htmlError(400, 'Неверный или чужой запрос на авторизацию.')
  }

  const now = new Date()
  const consumed = await prisma.mcpOAuthRequest.updateMany({
    where: {
      id: reqId,
      consumedAt: null,
      expiresAt: { gt: now },
      subjectEmail: sessionEmail,
    },
    data: { consumedAt: now },
  })

  if (consumed.count !== 1) {
    return htmlError(400, 'Запрос устарел или уже обработан.')
  }

  const fresh = await prisma.mcpOAuthRequest.findUnique({ where: { id: reqId } })
  const record = fresh ?? existing

  if (input.decision === 'deny') {
    await recordAuditEvent({
      eventType: 'consent_denied',
      integrationId: record.integrationId,
      outcome: 'denied',
    })
    return redirect(
      buildOAuthRedirectLocation(
        record.redirectUri,
        { error: 'access_denied', error_description: 'Владелец отклонил запрос доступа.' },
        record.state,
      ),
    )
  }

  const selectedScopes = Array.isArray(input.selectedScopes) ? input.selectedScopes : []
  const granted = splitScopes(record.scopes).filter(
    (s) => selectedScopes.includes(s) && filterDownstreamScopes([s]).length > 0,
  )

  if (granted.length === 0) {
    await recordAuditEvent({
      eventType: 'consent_denied',
      integrationId: record.integrationId,
      outcome: 'denied',
      detailCode: 'empty_scope',
    })
    return redirect(
      buildOAuthRedirectLocation(
        record.redirectUri,
        { error: 'access_denied', error_description: 'Не выбрано ни одного доступного разрешения.' },
        record.state,
      ),
    )
  }

  const scopesJoined = joinScopes(granted)
  const existingGrant = await prisma.mcpOAuthGrant.findFirst({
    where: {
      clientRefId: record.clientRefId,
      integrationId: record.integrationId,
      subjectEmail: record.subjectEmail,
      resource: record.resource,
      revokedAt: null,
    },
  })

  const grant = existingGrant
    ? await prisma.mcpOAuthGrant.update({
        where: { id: existingGrant.id },
        data: {
          scopes: scopesJoined,
          redirectUri: record.redirectUri,
          lastUsedAt: new Date(),
        },
      })
    : await prisma.mcpOAuthGrant.create({
        data: {
          clientRefId: record.clientRefId,
          integrationId: record.integrationId,
          subjectEmail: record.subjectEmail,
          resource: record.resource,
          redirectUri: record.redirectUri,
          scopes: scopesJoined,
          lastUsedAt: new Date(),
        },
      })

  const settings = await getMcpOAuthSettings()
  const code = randomToken('mcp_ac_')

  await prisma.mcpAuthorizationCode.create({
    data: {
      codeHash: hashToken(code),
      clientRefId: record.clientRefId,
      grantId: grant.id,
      integrationId: record.integrationId,
      redirectUri: record.redirectUri,
      codeChallenge: record.codeChallenge,
      scopes: scopesJoined,
      resource: record.resource,
      subjectEmail: record.subjectEmail,
      expiresAt: new Date(Date.now() + settings.codeTtlSeconds * 1000),
    },
  })

  await recordAuditEvent({
    eventType: 'consent_allowed',
    integrationId: record.integrationId,
    grantId: grant.id,
    outcome: 'ok',
  })

  return redirect(
    buildOAuthRedirectLocation(record.redirectUri, { code }, record.state),
  )
}

export function escapeHtml(value: string): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function renderOAuthErrorHtml(status: number, message: string): string {
  const safeStatus =
    Number.isInteger(status) && status >= 100 && status < 600 ? status : 400
  const safeMessage = escapeHtml(message)

  return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="strict-origin-when-cross-origin">
<title>Ошибка авторизации (${safeStatus})</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 24px; background: #0f172a; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; color: #0f172a; }
  .card { width: 100%; max-width: 440px; background: #ffffff; border-radius: 24px; padding: 32px; box-shadow: 0 25px 50px -12px rgba(0, 0, 0, 0.35); }
  .badge { display: inline-flex; align-items: center; justify-content: center; min-width: 48px; height: 40px; padding: 0 12px; border-radius: 12px; background: #fef2f2; color: #b91c1c; font-size: 14px; font-weight: 700; }
  h1 { margin: 20px 0 10px; font-size: 22px; line-height: 1.3; font-weight: 700; letter-spacing: -0.02em; color: #0f172a; }
  p { margin: 0; font-size: 15px; line-height: 1.6; color: #475569; overflow-wrap: anywhere; }
  .actions { margin-top: 24px; display: flex; flex-wrap: wrap; align-items: center; gap: 16px; }
  a.btn { display: inline-flex; align-items: center; justify-content: center; min-height: 44px; padding: 0 18px; border-radius: 12px; background: #0f172a; color: #ffffff; font-size: 14px; font-weight: 600; text-decoration: none; }
  a.btn:hover { background: #1e293b; }
  a.link { font-size: 14px; color: #475569; text-decoration: none; }
  a.link:hover { color: #0f172a; text-decoration: underline; }
</style>
</head>
<body>
<main class="card" role="alert">
  <div class="badge">${safeStatus}</div>
  <h1>Не удалось выполнить запрос</h1>
  <p>${safeMessage}</p>
  <div class="actions"><a class="btn" href="/admin/mcp">Вернуться в админку MCP</a><a class="link" href="/">На сайт</a></div>
</main>
</body>
</html>`
}
