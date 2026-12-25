import { randomUUID } from 'node:crypto'
import * as oauth4webapi from 'oauth4webapi'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { prisma } from '@/lib/prisma'
import { getUpstreamCallbackUrl } from '@/lib/mcp/config'
import { assertUrlAllowed, readResponseTextLimited } from '@/lib/mcp/ssrf'
import {
  decryptSecret,
  encryptSecret,
  redactSecrets,
  safeLogErrorMeta,
  SecretDecryptError,
  SecretsKeyMissingError,
  sha256Hex,
  randomToken,
} from '@/lib/mcp/crypto'
import { recordAuditEvent } from '@/lib/mcp/audit'
import type { UpstreamTokenResult } from '@/lib/mcp/types'
import type { McpIntegration } from '@/generated/prisma/client'

export type UpstreamFlowMode = 'callback' | 'verification_code'

export type StartUpstreamAttemptResult =
  | { ok: true; authorizeUrl: string; attemptId: string; redirectUri: string; expiresAt: string }
  | { ok: false; code: string; message: string }

export type CompleteUpstreamCodeResult =
  | { ok: true; subjectLogin?: string | null }
  | { ok: false; code: string; message: string }

export type CompleteUpstreamCallbackResult =
  | { ok: true; integrationId: string }
  | { ok: false; code: string; message: string; integrationId?: string }

export type SaveManualTokenResult =
  | { ok: true; subjectLogin: string | null }
  | { ok: false; code: string; message: string }

const ATTEMPT_TTL_MS = 10 * 60 * 1000
const REFRESH_SKEW_MS = 5 * 60 * 1000
const TOKEN_ENDPOINT_TIMEOUT_MS = 15_000
const TOKEN_RESPONSE_MAX_BYTES = 512 * 1024
const UPSTREAM_PROBE_TIMEOUT_MS = 15_000
const PROFILE_TIMEOUT_MS = 10_000
const PROFILE_RESPONSE_MAX_BYTES = 256 * 1024
const PROFILE_LABEL_MAX_LENGTH = 200
const DEFAULT_REFRESHED_EXPIRES_IN_SEC = 24 * 60 * 60

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])
const CODE_PATTERN = /^[a-zA-Z0-9_.:-]{1,64}$/
const MISSING_OAUTH_ENDPOINTS_MESSAGE =
  'Укажите Authorization URL и Token URL в настройках OAuth (или нажмите «Найти OAuth настройки автоматически»).'
const MISSING_CLIENT_ID_MESSAGE = 'Укажите client_id OAuth-приложения в настройках подключения.'
const INVALID_AUTHORIZE_URL_MESSAGE = 'Некорректный или небезопасный Authorization URL (нужен https://).'

const EXTRA_AUTH_PARAM_KEY_PATTERN = /^[A-Za-z0-9_-]{1,64}$/
const RESERVED_AUTHORIZE_PARAMS = new Set([
  'client_id',
  'redirect_uri',
  'response_type',
  'code_challenge',
  'code_challenge_method',
  'state',
  'scope',
  'login_hint',
  'force_confirm',
])

const PROFILE_LABEL_FIELDS = [
  'login',
  'email',
  'default_email',
  'preferred_username',
  'name',
  'sub',
  'id',
] as const

/**
 * Универсальные доп. параметры OAuth-авторизации: по одному `ключ=значение` на строку.
 * Служебные параметры PKCE/OAuth и стандартные поля интеграции нельзя переопределить через extras.
 */
export function applyExtraAuthParams(url: URL, rawParams: string): void {
  if (!rawParams || typeof rawParams !== 'string') return
  for (const rawLine of rawParams.split('\n')) {
    const line = rawLine.replace(/\r/g, '')
    if (!line.trim()) continue
    const eqIndex = line.indexOf('=')
    if (eqIndex <= 0) continue
    const key = line.slice(0, eqIndex).trim()
    if (!EXTRA_AUTH_PARAM_KEY_PATTERN.test(key)) continue
    if (RESERVED_AUTHORIZE_PARAMS.has(key)) continue
    const rawValue = line.slice(eqIndex + 1)
    if (/[\u0000-\u001f\u007f]/.test(rawValue)) continue
    url.searchParams.set(key, rawValue.trim())
  }
}

class OAuthClientConfigError extends Error {
  code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'OAuthClientConfigError'
    this.code = code
  }
}

/** Сетевой сбой ДО получения любого HTTP-ответа от token endpoint (fetch reject / таймаут соединения). */
class TokenEndpointTransportError extends Error {
  constructor(cause: unknown) {
    super('Token endpoint transport failure')
    this.name = 'TokenEndpointTransportError'
    this.cause = cause
  }
}

class TokenResponseTooLargeError extends Error {
  constructor() {
    super('Token response too large')
    this.name = 'TokenResponseTooLargeError'
  }
}

class ProbeAuthError extends Error {
  constructor() {
    super('Upstream probe returned HTTP 401')
    this.name = 'ProbeAuthError'
  }
}

function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase()
  return LOOPBACK_HOSTS.has(lower) || LOOPBACK_HOSTS.has(`[${lower}]`)
}

function validateEndpointUrl(rawUrl: string, kind: 'token' | 'authorize'): { url: URL; insecureHttp: boolean } {
  const trimmed = (rawUrl || '').trim()
  const label = kind === 'token' ? 'token endpoint' : 'адреса авторизации'
  if (!trimmed || trimmed.length > 2048) {
    throw new OAuthClientConfigError(`INVALID_${kind.toUpperCase()}_URL`, `Некорректный или пустой URL ${label}.`)
  }
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    throw new OAuthClientConfigError(`INVALID_${kind.toUpperCase()}_URL`, `Некорректный URL ${label}.`)
  }
  if (url.username || url.password || url.hash) {
    throw new OAuthClientConfigError(
      `INVALID_${kind.toUpperCase()}_URL`,
      `URL ${label} не должен содержать логин, пароль или фрагмент (#).`,
    )
  }
  if (url.protocol === 'https:') return { url, insecureHttp: false }
  if (url.protocol === 'http:' && isLoopbackHostname(url.hostname) && process.env.NODE_ENV !== 'production') {
    return { url, insecureHttp: true }
  }
  throw new OAuthClientConfigError(
    `INVALID_${kind.toUpperCase()}_URL`,
    `URL ${label} должен использовать HTTPS (http разрешён только для localhost/127.0.0.1 вне production).`,
  )
}

function sanitizeCode(value: string | null | undefined, fallback = 'oauth_error'): string {
  if (!value || typeof value !== 'string') return fallback
  const trimmed = value.trim()
  return CODE_PATTERN.test(trimmed) ? trimmed : fallback
}

function cleanNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed ? trimmed : null
}

function positiveSeconds(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null
  const num = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(num) || num <= 0) return null
  return num
}

type IntegrationUpdateData = Parameters<typeof prisma.mcpIntegration.update>[0]['data']
type IntegrationUpdateManyData = Parameters<typeof prisma.mcpIntegration.updateMany>[0]['data']

/** Все фоновые/ошибочные правки статуса делаем ТОЛЬКО условно по credentialsVersion. */
async function bestEffortVersionedIntegrationUpdate(
  integrationId: string,
  snapshotVersion: number,
  data: IntegrationUpdateManyData,
): Promise<void> {
  try {
    await prisma.mcpIntegration.updateMany({
      where: { id: integrationId, credentialsVersion: snapshotVersion },
      data,
    })
  } catch (error) {
    console.warn('mcp.upstream.integration_versioned_update_failed', safeLogErrorMeta(error))
  }
}

async function bestEffortConsumeAttempt(attemptId: string, integrationId?: string): Promise<void> {
  try {
    await prisma.mcpOAuthAttempt.updateMany({
      where: { id: attemptId, consumedAt: null },
      data: { consumedAt: new Date() },
    })
  } catch (error) {
    console.warn('mcp.upstream.attempt_consume_failed', {
      ...safeLogErrorMeta(error),
      integrationId,
    })
  }
}

async function bestEffortResetAttemptConsumption(attemptId: string): Promise<void> {
  try {
    await prisma.mcpOAuthAttempt.updateMany({
      where: { id: attemptId },
      data: { consumedAt: null },
    })
  } catch (error) {
    console.warn('mcp.upstream.attempt_reset_failed', safeLogErrorMeta(error))
  }
}

/**
 * oauth4webapi@3.8.9 принимает кастомный fetch ТОЛЬКО через symbol-ключ `[oauth.customFetch]`.
 * oauth4webapi сам передаёт `redirect: 'manual'`; мы явно заменяем на `'error'`, чтобы token endpoint
 * никогда не уходил по 3xx редиректу на чужой хост с client_secret / refresh_token в теле.
 */
async function safeFetchForOauth(
  url: string,
  init: oauth4webapi.CustomFetchOptions<'POST', URLSearchParams>,
): Promise<Response> {
  const timeoutSignal = AbortSignal.timeout(TOKEN_ENDPOINT_TIMEOUT_MS)
  const signal = init.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal
  try {
    return await globalThis.fetch(url, {
      method: init.method,
      headers: init.headers,
      body: init.body,
      redirect: 'error',
      signal,
    })
  } catch (error) {
    // Любой reject fetch означает, что HTTP-ответ от сервера авторизации получен НЕ был.
    throw new TokenEndpointTransportError(error)
  }
}

function buildOauthRequestOptions(allowInsecureHttp: boolean): oauth4webapi.TokenEndpointRequestOptions {
  return {
    [oauth4webapi.customFetch]: safeFetchForOauth,
    signal: () => AbortSignal.timeout(TOKEN_ENDPOINT_TIMEOUT_MS),
    ...(allowInsecureHttp ? { [oauth4webapi.allowInsecureRequests]: true } : {}),
  }
}

/**
 * Читает ответ token endpoint один раз с лимитом 512 КБ и убирает `id_token` из 2xx JSON.
 * Иначе oauth4webapi@3.8.9 при наличии `id_token` запускает JWT-валидацию (jwks_uri / alg / iss)
 * и падает на валидных OAuth-выдачах OIDC-провайдеров (Auth0, Keycloak и др.).
 */
async function sanitizeTokenEndpointResponse(response: Response): Promise<Response> {
  let text: string
  try {
    text = await readResponseTextLimited(response, TOKEN_RESPONSE_MAX_BYTES)
  } catch {
    throw new TokenResponseTooLargeError()
  }

  if (response.status >= 200 && response.status < 300) {
    try {
      const parsed: unknown = JSON.parse(text)
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const rest: Record<string, unknown> = { ...(parsed as Record<string, unknown>) }
        delete rest.id_token
        return new Response(JSON.stringify(rest), {
          status: response.status,
          statusText: response.statusText,
          headers: { 'Content-Type': 'application/json' },
        })
      }
    } catch {
      // Не JSON — вернём исходный текст, oauth4webapi сам выбросит штатную ошибку парсинга.
    }
    return new Response(text, {
      status: response.status,
      statusText: response.statusText,
      headers: { 'Content-Type': response.headers.get('content-type') || 'application/json' },
    })
  }

  const headers = new Headers(response.headers)
  headers.delete('content-length')
  if (response.status >= 400 && response.status < 500) {
    try {
      const parsed: unknown = JSON.parse(text)
      if (
        parsed !== null &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed) &&
        typeof (parsed as Record<string, unknown>).error === 'string'
      ) {
        // Гарантируем ResponseBodyError (с .error = invalid_client/invalid_grant), а не WWWAuthenticateChallengeError.
        headers.delete('WWW-Authenticate')
      }
    } catch {
      // Не JSON — оставляем заголовки как есть.
    }
  }
  if (!headers.get('content-type')) headers.set('content-type', 'application/json')
  return new Response(text, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

function buildClientAuth(clientSecret: string | null, useBasic: boolean): oauth4webapi.ClientAuth {
  if (!clientSecret) return oauth4webapi.None()
  return useBasic ? oauth4webapi.ClientSecretBasic(clientSecret) : oauth4webapi.ClientSecretPost(clientSecret)
}

function isInvalidClientAuthError(error: unknown): boolean {
  if (error instanceof oauth4webapi.ResponseBodyError) return error.error === 'invalid_client'
  if (error instanceof oauth4webapi.WWWAuthenticateChallengeError) return error.status === 401
  if (error instanceof oauth4webapi.OperationProcessingError) {
    const cause = (error as { cause?: unknown }).cause
    if (cause instanceof Response && cause.status === 401) return true
  }
  return false
}

type ResolvedOAuthContext = {
  as: oauth4webapi.AuthorizationServer
  client: oauth4webapi.Client
  hasClientSecret: boolean
  clientSecret: string | null
  tokenEndpoint: string
  allowInsecureHttp: boolean
}

function resolveOAuthContext(
  integration: Pick<McpIntegration, 'oauthClientId' | 'oauthClientSecretEnc' | 'tokenUrl' | 'authorizeUrl'>,
  clientIdOverride?: string | null,
): ResolvedOAuthContext {
  const clientId = cleanNonEmptyString(clientIdOverride) || cleanNonEmptyString(integration.oauthClientId)
  if (!clientId) {
    throw new OAuthClientConfigError('MISSING_CLIENT_ID', MISSING_CLIENT_ID_MESSAGE)
  }

  const rawTokenUrl = cleanNonEmptyString(integration.tokenUrl)
  if (!rawTokenUrl) {
    throw new OAuthClientConfigError('MISSING_OAUTH_ENDPOINTS', MISSING_OAUTH_ENDPOINTS_MESSAGE)
  }

  const { url: tokenUrl, insecureHttp } = validateEndpointUrl(rawTokenUrl, 'token')
  // Для grant token/refresh authorize endpoint в запросе не участвует; он обязателен только при старте OAuth-входа.
  const rawAuthorizeUrl = cleanNonEmptyString(integration.authorizeUrl)
  const authorizeUrl = rawAuthorizeUrl
    ? validateEndpointUrl(rawAuthorizeUrl, 'authorize').url
    : new URL('/authorize', tokenUrl.origin)

  const as: oauth4webapi.AuthorizationServer = {
    issuer: tokenUrl.origin,
    authorization_endpoint: authorizeUrl.toString(),
    token_endpoint: tokenUrl.toString(),
    code_challenge_methods_supported: ['S256'],
  }
  const client: oauth4webapi.Client = { client_id: clientId }

  let clientSecret: string | null = null
  if (cleanNonEmptyString(integration.oauthClientSecretEnc)) {
    clientSecret = decryptSecret(integration.oauthClientSecretEnc as string)
  }

  return {
    as,
    client,
    hasClientSecret: Boolean(clientSecret),
    clientSecret,
    tokenEndpoint: tokenUrl.toString(),
    allowInsecureHttp: insecureHttp,
  }
}

type CodeExchangeResult =
  | { ok: true; tokens: oauth4webapi.TokenEndpointResponse }
  | { ok: false; code: string; message: string }

function mapTokenEndpointError(
  error: unknown,
  options: { hasClientSecret: boolean; secrets: Array<string | null | undefined> },
): { code: string; message: string } {
  const clean = (text: string) => redactSecrets(text, options.secrets)

  if (error instanceof TokenEndpointTransportError) {
    return {
      code: 'TOKEN_ENDPOINT_TRANSPORT_ERROR',
      message: 'Временная ошибка связи с сервером авторизации — попробуйте обменять тот же код ещё раз через несколько секунд',
    }
  }

  if (error instanceof TokenResponseTooLargeError) {
    return {
      code: 'TOKEN_RESPONSE_INVALID',
      message: 'Сервер авторизации вернул слишком большой или некорректный ответ.',
    }
  }

  if (error instanceof oauth4webapi.ResponseBodyError) {
    const oauthCode = sanitizeCode(error.error, 'token_endpoint_error')
    if (oauthCode === 'invalid_client') {
      return {
        code: 'invalid_client',
        message: options.hasClientSecret
          ? 'Сервер авторизации отклонил client_id или client_secret. Проверьте данные OAuth-приложения в настройках.'
          : 'Провайдер не разрешил публичный обмен кода без client_secret для этого приложения. Укажите client_id и client_secret в настройках OAuth. Вставьте готовый OAuth-токен вручную способом ниже.',
      }
    }
    if (oauthCode === 'invalid_grant') {
      return {
        code: 'invalid_grant',
        message: 'Код недействителен, уже использован или истёк (срок кода 10 минут). Получите новый код и попробуйте ещё раз.',
      }
    }
    return {
      code: oauthCode,
      message: clean(
        `Сервер авторизации отклонил запрос (ошибка ${oauthCode}). Проверьте настройки OAuth-приложения, client_id/client_secret и запрашиваемые разрешения.`,
      ),
    }
  }

  if (error instanceof oauth4webapi.WWWAuthenticateChallengeError) {
    return {
      code: 'invalid_client',
      message: options.hasClientSecret
        ? 'Сервер авторизации отклонил аутентификацию клиента (401). Проверьте client_id и client_secret.'
        : 'Провайдер не разрешил публичный обмен кода без client_secret для этого приложения. Укажите client_id и client_secret в настройках OAuth. Вставьте готовый OAuth-токен вручную способом ниже.',
    }
  }

  if (error instanceof OAuthClientConfigError) {
    return { code: error.code, message: error.message }
  }

  if (error instanceof SecretDecryptError) {
    return {
      code: 'SECRET_DECRYPT_FAILED',
      message: 'Не удалось расшифровать сохранённый секрет OAuth. Проверьте NEXTAUTH_SECRET или сохраните client_secret заново.',
    }
  }

  if (error instanceof oauth4webapi.OperationProcessingError) {
    if (error.code === oauth4webapi.HTTP_REQUEST_FORBIDDEN || error.code === oauth4webapi.REQUEST_PROTOCOL_FORBIDDEN) {
      return {
        code: 'INVALID_TOKEN_URL',
        message: 'Token endpoint должен использовать HTTPS (http только для localhost вне production).',
      }
    }
  }

  const errName = error instanceof Error ? error.name : ''
  if (errName === 'TimeoutError' || errName === 'AbortError') {
    return {
      code: 'TOKEN_ENDPOINT_TIMEOUT',
      message: 'Сервер авторизации не ответил вовремя при обмене токена. Попробуйте ещё раз.',
    }
  }

  if (error instanceof TypeError || errName === 'TypeError') {
    return {
      code: 'TOKEN_ENDPOINT_UNREACHABLE',
      message: 'Не удалось связаться с сервером авторизации (ошибка сети или недопустимое перенаправление).',
    }
  }

  return {
    code: 'TOKEN_EXCHANGE_FAILED',
    message: 'Не удалось получить токен у сервера авторизации. Получите новый код и попробуйте ещё раз.',
  }
}

async function exchangeAuthorizationCode(
  ctx: ResolvedOAuthContext,
  input: { code: string; redirectUri: string; codeVerifier: string },
): Promise<CodeExchangeResult> {
  let callbackParameters: URLSearchParams
  try {
    // oauth4webapi@3.8.9 требует "branded" URLSearchParams из validateAuthResponse(), иначе кидает ERR_INVALID_ARG_VALUE.
    callbackParameters = oauth4webapi.validateAuthResponse(
      ctx.as,
      ctx.client,
      new URLSearchParams({ code: input.code }),
      oauth4webapi.expectNoState,
    )
  } catch (error) {
    const mapped = mapTokenEndpointError(error, {
      hasClientSecret: ctx.hasClientSecret,
      secrets: [ctx.clientSecret],
    })
    return { ok: false, code: mapped.code, message: mapped.message }
  }

  const runOnce = async (
    useBasic: boolean,
  ): Promise<
    { ok: true; tokens: oauth4webapi.TokenEndpointResponse } | { ok: false; error: unknown }
  > => {
    try {
      const response = await oauth4webapi.authorizationCodeGrantRequest(
        ctx.as,
        ctx.client,
        buildClientAuth(ctx.clientSecret, useBasic),
        callbackParameters,
        input.redirectUri,
        input.codeVerifier,
        buildOauthRequestOptions(ctx.allowInsecureHttp),
      )
      const sanitized = await sanitizeTokenEndpointResponse(response)
      const tokens = await oauth4webapi.processAuthorizationCodeResponse(ctx.as, ctx.client, sanitized)
      return { ok: true, tokens }
    } catch (error) {
      return { ok: false, error }
    }
  }

  // Сначала client_secret_post (широко поддерживается провайдерами); при invalid_client/401 — один retry с Basic.
  // При invalid_client AS отклоняет клиента ДО потребления кода, поэтому повтор с тем же code безопасен.
  let attempt = await runOnce(false)
  if (!attempt.ok && ctx.clientSecret && isInvalidClientAuthError(attempt.error)) {
    attempt = await runOnce(true)
  }

  if (attempt.ok) return { ok: true, tokens: attempt.tokens }

  console.warn('mcp.upstream.code_exchange_failed', safeLogErrorMeta(attempt.error))
  const mapped = mapTokenEndpointError(attempt.error, {
    hasClientSecret: ctx.hasClientSecret,
    secrets: [ctx.clientSecret, input.code, input.codeVerifier],
  })
  return { ok: false, code: mapped.code, message: mapped.message }
}

type ProbeResult =
  | { kind: 'ok'; toolCount: number | null }
  | { kind: 'unauthorized' }
  | { kind: 'unreachable'; message: string }

function upstreamAuthHeader(scheme: string | null | undefined, token: string): string | null {
  const normalized = (scheme || 'Bearer').trim()
  if (normalized.toLowerCase() === 'none') return null
  if (!token) return null
  return `${normalized} ${token}`
}

/**
 * Проверка токена официальным MCP SDK Client + StreamableHTTPClientTransport:
 * полноценная сессия initialize → notifications/initialized → tools/list (поддерживает stateful upstream и SSE).
 */
async function probeUpstreamToolsList(integration: McpIntegration, accessToken: string): Promise<ProbeResult> {
  let safeUrl: URL
  try {
    safeUrl = await assertUrlAllowed(integration.upstreamUrl, {
      allowPrivate: integration.allowPrivateUpstream === true,
    })
  } catch (error) {
    console.warn('mcp.upstream.probe_ssrf_blocked', safeLogErrorMeta(error))
    return {
      kind: 'unreachable',
      message: 'URL внешнего MCP-сервера заблокирован политикой безопасности (SSRF) или недоступен.',
    }
  }

  const timeoutSignal = AbortSignal.timeout(UPSTREAM_PROBE_TIMEOUT_MS)
  let postAuthFailed = false
  let postRateLimited = false
  const authHeader = upstreamAuthHeader(integration.upstreamAuthScheme, accessToken)

  const customFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const target = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const targetParsed = new URL(target)
    if (targetParsed.origin !== safeUrl.origin || targetParsed.pathname !== safeUrl.pathname) {
      throw new Error('Upstream probe URL mismatch')
    }

    const method = (init?.method || (input instanceof Request ? input.method : 'GET')).toUpperCase()
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    headers.delete('cookie')
    headers.delete('host')
    if (method === 'POST' && authHeader) headers.set('Authorization', authHeader)

    const signal = init?.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal
    const response = await globalThis.fetch(safeUrl.toString(), {
      method,
      headers,
      body: init?.body,
      redirect: 'error',
      signal,
    })

    if (method === 'POST' && response.status === 401) {
      postAuthFailed = true
      await response.body?.cancel().catch(() => undefined)
      throw new ProbeAuthError()
    }
    if (method === 'POST' && response.status === 429) {
      postRateLimited = true
    }
    return response
  }

  const transport = new StreamableHTTPClientTransport(safeUrl, {
    fetch: customFetch,
    reconnectionOptions: {
      initialReconnectionDelay: 60_000,
      maxReconnectionDelay: 60_000,
      reconnectionDelayGrowFactor: 1,
      maxRetries: 0,
    },
  })
  const client = new Client(
    { name: 'selickiy-upstream-probe', version: '1.0.0' },
    { capabilities: {} },
  )
  client.onerror = () => {
    // Фоновые ошибки опционального SSE GET (например 405/закрытие потока) не влияют на результат пробы.
  }

  try {
    await client.connect(transport, {
      signal: timeoutSignal,
      timeout: UPSTREAM_PROBE_TIMEOUT_MS,
    })
    const res = await client.listTools(undefined, {
      signal: timeoutSignal,
      timeout: UPSTREAM_PROBE_TIMEOUT_MS,
    })
    return { kind: 'ok', toolCount: Array.isArray(res.tools) ? res.tools.length : null }
  } catch (error) {
    if (
      postAuthFailed ||
      error instanceof ProbeAuthError ||
      (error && typeof error === 'object' && (error as { code?: unknown }).code === -32001)
    ) {
      return { kind: 'unauthorized' }
    }
    if (postRateLimited) {
      return {
        kind: 'unreachable',
        message: 'Внешний MCP-сервер временно ограничил частоту запросов (HTTP 429).',
      }
    }
    console.warn('mcp.upstream.probe_failed', safeLogErrorMeta(error))
    if (timeoutSignal.aborted || (error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name))) {
      return {
        kind: 'unreachable',
        message: 'Внешний MCP-сервер не ответил вовремя (таймаут 15 с) при проверке токена.',
      }
    }
    return {
      kind: 'unreachable',
      message: 'Внешний MCP-сервер вернул ошибку при проверке подключения (initialize/tools/list).',
    }
  } finally {
    await client.close().catch(() => undefined)
    await transport.close().catch(() => undefined)
  }
}

function cleanProfileLabelValue(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, '').trim()
  return cleaned ? cleaned.slice(0, PROFILE_LABEL_MAX_LENGTH) : null
}

function pickProfileLabel(raw: unknown): string | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const data = raw as Record<string, unknown>
  for (const field of PROFILE_LABEL_FIELDS) {
    const candidate = data[field]
    if (field === 'id' && typeof candidate === 'number' && Number.isFinite(candidate)) {
      const label = cleanProfileLabelValue(String(candidate))
      if (label) return label
      continue
    }
    const label = cleanProfileLabelValue(candidate)
    if (label) return label
  }
  return null
}

/**
 * Необязательный универсальный профиль аккаунта (userInfoUrl). Профиль — только косметическая подпись:
 * пустой userInfoUrl, SSRF-блокировка, 401/500, таймаут, невалидный JSON или >256 КБ никогда не роняют сохранение токена.
 */
async function fetchOptionalUserProfile(integration: McpIntegration, accessToken: string): Promise<string | null> {
  const userInfoUrl = (integration.userInfoUrl || '').trim()
  if (!userInfoUrl) return null

  try {
    const safeUrl = await assertUrlAllowed(userInfoUrl, {
      allowPrivate: integration.allowPrivateUpstream === true,
    })
    const headers: Record<string, string> = { Accept: 'application/json' }
    if (integration.upstreamAuthScheme !== 'None') {
      const scheme = integration.upstreamAuthScheme === 'OAuth' ? 'OAuth' : 'Bearer'
      headers.Authorization = `${scheme} ${accessToken}`
    }

    const response = await globalThis.fetch(safeUrl.toString(), {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(PROFILE_TIMEOUT_MS),
      headers,
    })
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined)
      return null
    }
    const text = await readResponseTextLimited(response, PROFILE_RESPONSE_MAX_BYTES)
    const raw: unknown = JSON.parse(text)
    return pickProfileLabel(raw)
  } catch (error) {
    console.warn('mcp.upstream.profile_fetch_failed', safeLogErrorMeta(error))
    return null
  }
}

type SaveTokensInput = {
  accessToken: string
  refreshToken: string | null
  expiresInSec?: number | string | null
  scopes: string
  upstreamMode: 'code_pkce' | 'manual_token'
  skipToolCheck?: boolean
}

async function saveAndValidateTokens(
  integrationId: string,
  input: SaveTokensInput,
): Promise<SaveManualTokenResult> {
  let integration: McpIntegration | null = null
  try {
    integration = await prisma.mcpIntegration.findUnique({ where: { id: integrationId } })
  } catch (error) {
    console.warn('mcp.upstream.load_integration_failed', safeLogErrorMeta(error))
    return { ok: false, code: 'INTEGRATION_LOAD_FAILED', message: 'Не удалось прочитать интеграцию из базы данных.' }
  }
  if (!integration) {
    return { ok: false, code: 'INTEGRATION_NOT_FOUND', message: 'Интеграция не найдена.' }
  }

  // 1. Проба токена через MCP tools/list. При skipToolCheck для ручного токена пробу пропускаем целиком.
  const skipProbe = input.upstreamMode === 'manual_token' && input.skipToolCheck === true
  let lastErrorCode: string | null = null

  if (!skipProbe) {
    const probe = await probeUpstreamToolsList(integration, input.accessToken)
    if (probe.kind === 'unauthorized') {
      // Настоящий 401 от upstream — единственная причина отклонить сохранение. Старый токен и его статус не трогаем.
      await recordAuditEvent({
        integrationId,
        eventType: 'upstream_connect_failed',
        outcome: 'error',
        detailCode: 'UPSTREAM_UNAUTHORIZED',
      })
      return {
        ok: false,
        code: 'UPSTREAM_UNAUTHORIZED',
        message: 'Внешний сервис не принял токен (401). Проверьте токен и права доступа.',
      }
    }

    if (probe.kind !== 'ok') {
      if (input.upstreamMode === 'manual_token') {
        await recordAuditEvent({
          integrationId,
          eventType: 'upstream_connect_failed',
          outcome: 'error',
          detailCode: 'UPSTREAM_PROBE_FAILED',
        })
        return {
          ok: false,
          code: 'UPSTREAM_PROBE_FAILED',
          message: `Не удалось проверить токен вызовом инструментов: ${probe.message} Если уверены в токене, отметьте «Пропустить проверку».`,
        }
      }
      // code_pkce: токены уже выданы в обмен на погашенный code. Временная недоступность upstream не должна их потерять.
      lastErrorCode = 'probe_unreachable'
    }
  }

  // 2. Необязательный универсальный профиль (userInfoUrl). При полном пересохранении токена subjectLogin обновляется
  //    честно (включая сброс в null, если userInfoUrl пуст или профиль недоступен); при авто-refresh subjectLogin не трогаем.
  const subjectLogin = await fetchOptionalUserProfile(integration, input.accessToken)

  const now = new Date()
  let tokenExpiresAt: Date | null = null
  if (input.upstreamMode !== 'manual_token') {
    const expiresSec = positiveSeconds(input.expiresInSec)
    tokenExpiresAt = expiresSec ? new Date(now.getTime() + expiresSec * 1000) : null
  }

  const scopesToSave =
    input.upstreamMode === 'manual_token'
      ? cleanNonEmptyString(input.scopes) || integration.upstreamScopes || ''
      : input.scopes || ''

  try {
    const data: IntegrationUpdateData = {
      accessTokenEnc: encryptSecret(input.accessToken),
      tokenExpiresAt,
      tokenScopes: scopesToSave,
      upstreamMode: input.upstreamMode,
      subjectLogin,
      subjectId: null,
      credentialStatus: 'active',
      lastErrorCode,
      lastCheckedAt: now,
      credentialsVersion: { increment: 1 },
    }
    if (input.upstreamMode === 'manual_token') {
      // Ручная вставка: сохраняем явно переданный refreshToken, иначе очищаем старый refresh_token.
      data.refreshTokenEnc = input.refreshToken ? encryptSecret(input.refreshToken) : null
    } else if (input.refreshToken) {
      data.refreshTokenEnc = encryptSecret(input.refreshToken)
    }
    // Для code_pkce без нового refresh_token ключ refreshTokenEnc в data НЕ передаём — Prisma сохранит прежний.

    await prisma.mcpIntegration.update({
      where: { id: integrationId },
      data,
    })
  } catch (error) {
    console.warn('mcp.upstream.save_tokens_failed', safeLogErrorMeta(error))
    if (error instanceof SecretsKeyMissingError) {
      return { ok: false, code: 'MCP_SECRETS_NOT_CONFIGURED', message: error.message }
    }
    return {
      ok: false,
      code: 'TOKEN_SAVE_FAILED',
      message: 'Проверка прошла, но не удалось сохранить токены в базе данных. Попробуйте ещё раз.',
    }
  }

  await recordAuditEvent({
    integrationId,
    eventType: 'upstream_connected',
    outcome: 'ok',
    detailCode: input.upstreamMode,
  })

  return { ok: true, subjectLogin }
}

export async function startUpstreamOAuthAttempt(
  integrationId: string,
  createdByEmail: string,
  options: { flowMode: UpstreamFlowMode },
): Promise<StartUpstreamAttemptResult> {
  try {
    const integration = await prisma.mcpIntegration.findUnique({ where: { id: integrationId } })
    if (!integration) {
      return { ok: false, code: 'INTEGRATION_NOT_FOUND', message: 'Интеграция не найдена.' }
    }

    const oauthClientId = cleanNonEmptyString(integration.oauthClientId)
    if (!oauthClientId) {
      return {
        ok: false,
        code: 'MISSING_CLIENT_ID',
        message: MISSING_CLIENT_ID_MESSAGE,
      }
    }

    const rawAuthorizeUrl = (integration.authorizeUrl || '').trim()
    const rawTokenUrl = (integration.tokenUrl || '').trim()
    if (!rawAuthorizeUrl || !rawTokenUrl) {
      return { ok: false, code: 'MISSING_OAUTH_ENDPOINTS', message: MISSING_OAUTH_ENDPOINTS_MESSAGE }
    }

    let authorizeUrl: URL
    try {
      authorizeUrl = validateEndpointUrl(rawAuthorizeUrl, 'authorize').url
    } catch {
      return { ok: false, code: 'INVALID_AUTHORIZE_URL', message: INVALID_AUTHORIZE_URL_MESSAGE }
    }
    validateEndpointUrl(rawTokenUrl, 'token')

    const flowMode: UpstreamFlowMode = options?.flowMode === 'verification_code' ? 'verification_code' : 'callback'
    // callback: ВСЕГДА наш серверный callback. verification_code: upstreamRedirectUri или fallback на наш callback.
    const redirectUri =
      flowMode === 'verification_code'
        ? (integration.upstreamRedirectUri || '').trim() || getUpstreamCallbackUrl()
        : getUpstreamCallbackUrl()

    const codeVerifier = oauth4webapi.generateRandomCodeVerifier()
    const codeChallenge = await oauth4webapi.calculatePKCECodeChallenge(codeVerifier)
    const state = randomToken('mcp_st_')
    const now = new Date()
    const expiresAt = new Date(now.getTime() + ATTEMPT_TTL_MS)
    const attemptId = randomUUID()

    let codeVerifierEnc: string
    try {
      codeVerifierEnc = encryptSecret(codeVerifier)
    } catch (error) {
      if (error instanceof SecretsKeyMissingError) {
        return { ok: false, code: 'MCP_SECRETS_NOT_CONFIGURED', message: error.message }
      }
      throw error
    }

    // Закрываем предыдущие незавершённые попытки этого же пользователя и режима, чтобы выбор последней был однозначным.
    await prisma.mcpOAuthAttempt.updateMany({
      where: { integrationId, flowMode, createdByEmail, consumedAt: null },
      data: { consumedAt: now },
    })

    await prisma.mcpOAuthAttempt.create({
      data: {
        id: attemptId,
        integrationId,
        createdByEmail,
        clientIdSnapshot: oauthClientId,
        redirectUri,
        codeVerifierEnc,
        stateHash: sha256Hex(state),
        flowMode,
        expiresAt,
      },
    })

    authorizeUrl.searchParams.set('response_type', 'code')
    authorizeUrl.searchParams.set('client_id', oauthClientId)
    authorizeUrl.searchParams.set('redirect_uri', redirectUri)
    authorizeUrl.searchParams.set('code_challenge', codeChallenge)
    authorizeUrl.searchParams.set('code_challenge_method', 'S256')
    authorizeUrl.searchParams.set('state', state)

    const scopes = (integration.upstreamScopes || '').trim()
    if (scopes) authorizeUrl.searchParams.set('scope', scopes)

    const loginHint = (integration.loginHint || '').trim()
    if (loginHint) authorizeUrl.searchParams.set('login_hint', loginHint)

    if (integration.forceConfirm) authorizeUrl.searchParams.set('force_confirm', 'yes')

    applyExtraAuthParams(authorizeUrl, integration.extraAuthParams || '')

    return {
      ok: true,
      authorizeUrl: authorizeUrl.toString(),
      attemptId,
      redirectUri,
      expiresAt: expiresAt.toISOString(),
    }
  } catch (error) {
    console.warn('mcp.upstream.start_attempt_failed', safeLogErrorMeta(error))
    if (error instanceof OAuthClientConfigError) {
      return { ok: false, code: error.code, message: error.message }
    }
    return {
      ok: false,
      code: 'START_ATTEMPT_FAILED',
      message: 'Не удалось начать попытку OAuth-подключения. Проверьте настройки OAuth.',
    }
  }
}

type AttemptRow = {
  id: string
  integrationId: string
  createdByEmail: string
  clientIdSnapshot: string
  redirectUri: string
  codeVerifierEnc: string
  expiresAt: Date
  consumedAt: Date | null
}

async function exchangeAttemptCodeAndSave(
  integrationId: string,
  attempt: AttemptRow,
  rawCode: string,
): Promise<SaveManualTokenResult> {
  const integration = await prisma.mcpIntegration.findUnique({ where: { id: integrationId } })
  if (!integration) {
    return { ok: false, code: 'INTEGRATION_NOT_FOUND', message: 'Интеграция не найдена.' }
  }

  let ctx: ResolvedOAuthContext
  try {
    ctx = resolveOAuthContext(integration, attempt.clientIdSnapshot)
  } catch (error) {
    console.warn('mcp.upstream.oauth_context_failed', safeLogErrorMeta(error))
    const mapped = mapTokenEndpointError(error, { hasClientSecret: false, secrets: [] })
    return { ok: false, code: mapped.code, message: mapped.message }
  }

  let codeVerifier: string
  try {
    codeVerifier = decryptSecret(attempt.codeVerifierEnc)
  } catch (error) {
    console.warn('mcp.upstream.verifier_decrypt_failed', safeLogErrorMeta(error))
    return {
      ok: false,
      code: 'SECRET_DECRYPT_FAILED',
      message: 'Не удалось расшифровать PKCE verifier попытки. Нажмите «Получить код» заново.',
    }
  }

  const exchanged = await exchangeAuthorizationCode(ctx, {
    code: rawCode.trim(),
    redirectUri: attempt.redirectUri,
    codeVerifier,
  })
  if (!exchanged.ok) return { ok: false, code: exchanged.code, message: exchanged.message }

  const { tokens } = exchanged
  return saveAndValidateTokens(integrationId, {
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token ?? null,
    expiresInSec: tokens.expires_in ?? null,
    scopes: tokens.scope ?? integration.upstreamScopes,
    upstreamMode: 'code_pkce',
  })
}

export async function completeUpstreamManualCode(
  integrationId: string,
  attemptId: string | null | undefined,
  code: string,
  createdByEmail: string,
): Promise<CompleteUpstreamCodeResult> {
  const normalizedCode = typeof code === 'string' ? code.trim() : ''
  if (!normalizedCode) {
    return { ok: false, code: 'MISSING_CODE', message: 'Вставьте код подтверждения от провайдера.' }
  }

  try {
    const normalizedAttemptId = typeof attemptId === 'string' ? attemptId.trim() : ''
    let attempt: AttemptRow | null = null

    if (normalizedAttemptId) {
      const found = await prisma.mcpOAuthAttempt.findFirst({
        where: { id: normalizedAttemptId, integrationId },
      })
      if (!found) {
        return {
          ok: false,
          code: 'ATTEMPT_NOT_FOUND',
          message: 'Попытка получения кода не найдена. Нажмите «Получить код» заново.',
        }
      }
      if (found.createdByEmail !== createdByEmail) {
        return {
          ok: false,
          code: 'ATTEMPT_FORBIDDEN',
          message: 'Эта попытка подключения принадлежит другому пользователю. Получите код заново под своей учётной записью.',
        }
      }
      if (found.consumedAt !== null || new Date(found.expiresAt).getTime() <= Date.now()) {
        return { ok: false, code: 'ATTEMPT_CONSUMED', message: 'Код уже обработан или попытка истекла — получите новый код' }
      }
      attempt = found
    } else {
      attempt = await prisma.mcpOAuthAttempt.findFirst({
        where: {
          integrationId,
          flowMode: 'verification_code',
          createdByEmail,
          consumedAt: null,
          expiresAt: { gt: new Date() },
        },
        orderBy: { createdAt: 'desc' },
      })
      if (!attempt) {
        return {
          ok: false,
          code: 'NO_ACTIVE_ATTEMPT',
          message: 'Нет активной попытки получения кода (истекло 10 минут). Нажмите «Получить код» заново.',
        }
      }
    }

    const consumed = await prisma.mcpOAuthAttempt.updateMany({
      where: { id: attempt.id, consumedAt: null, expiresAt: { gt: new Date() } },
      data: { consumedAt: new Date() },
    })
    if (consumed.count !== 1) {
      return { ok: false, code: 'ATTEMPT_CONSUMED', message: 'Код уже обработан или попытка истекла — получите новый код' }
    }

    const result = await exchangeAttemptCodeAndSave(integrationId, attempt, normalizedCode)
    if (!result.ok) {
      if (result.code === 'TOKEN_ENDPOINT_TRANSPORT_ERROR') {
        // HTTP-ответ от AS получен не был — код у провайдера ещё валиден, позволяем повторить с той же попыткой.
        await bestEffortResetAttemptConsumption(attempt.id)
      }
      return { ok: false, code: result.code, message: result.message }
    }
    return { ok: true, subjectLogin: result.subjectLogin }
  } catch (error) {
    console.warn('mcp.upstream.complete_manual_code_failed', safeLogErrorMeta(error))
    return {
      ok: false,
      code: 'MANUAL_CODE_FAILED',
      message: 'Не удалось обработать код авторизации. Получите новый код и попробуйте ещё раз.',
    }
  }
}

export async function completeUpstreamCallback(
  state: string,
  code: string | null,
  oauthError: string | null,
  sessionEmail: string,
): Promise<CompleteUpstreamCallbackResult> {
  try {
    if (!state || typeof state !== 'string' || !state.trim()) {
      return { ok: false, code: 'MISSING_STATE', message: 'В ответе OAuth отсутствует параметр state.' }
    }

    const attempt = await prisma.mcpOAuthAttempt.findUnique({
      where: { stateHash: sha256Hex(state) },
    })

    if (oauthError) {
      const safeErrorCode = sanitizeCode(oauthError, 'access_denied')
      if (!attempt) {
        return {
          ok: false,
          code: safeErrorCode,
          message: 'Вход в OAuth отклонён или отменён внешним сервисом.',
        }
      }
      await bestEffortConsumeAttempt(attempt.id, attempt.integrationId)
      await recordAuditEvent({
        integrationId: attempt.integrationId,
        eventType: 'upstream_connect_failed',
        outcome: 'denied',
        detailCode: safeErrorCode,
      })
      return {
        ok: false,
        code: safeErrorCode,
        message: 'Вход в OAuth отклонён или отменён внешним сервисом.',
        integrationId: attempt.integrationId,
      }
    }

    if (!attempt) {
      return {
        ok: false,
        code: 'ATTEMPT_NOT_FOUND',
        message: 'Попытка OAuth не найдена или уже устарела. Начните подключение заново.',
      }
    }

    if (attempt.createdByEmail !== sessionEmail) {
      return {
        ok: false,
        code: 'SESSION_MISMATCH',
        message: 'Этот ответ OAuth относится к другой учётной записи администратора. Начните подключение заново под своей учётной записью.',
        integrationId: attempt.integrationId,
      }
    }

    if (attempt.consumedAt !== null) {
      return {
        ok: false,
        code: 'ATTEMPT_CONSUMED',
        message: 'Эта попытка подключения уже обработана. Начните подключение заново.',
        integrationId: attempt.integrationId,
      }
    }

    if (new Date(attempt.expiresAt).getTime() <= Date.now()) {
      return {
        ok: false,
        code: 'ATTEMPT_EXPIRED',
        message: 'Время попытки подключения истекло (10 минут). Начните подключение заново.',
        integrationId: attempt.integrationId,
      }
    }

    const consumed = await prisma.mcpOAuthAttempt.updateMany({
      where: { id: attempt.id, consumedAt: null, expiresAt: { gt: new Date() } },
      data: { consumedAt: new Date() },
    })
    if (consumed.count !== 1) {
      return {
        ok: false,
        code: 'ATTEMPT_CONSUMED',
        message: 'Попытка подключения уже обработана или истекла. Начните подключение заново.',
        integrationId: attempt.integrationId,
      }
    }

    if (!code || !code.trim()) {
      return {
        ok: false,
        code: 'MISSING_CODE',
        message: 'В ответе OAuth отсутствует код авторизации (code).',
        integrationId: attempt.integrationId,
      }
    }

    const result = await exchangeAttemptCodeAndSave(attempt.integrationId, attempt, code.trim())
    if (!result.ok) {
      if (result.code === 'TOKEN_ENDPOINT_TRANSPORT_ERROR') {
        await bestEffortResetAttemptConsumption(attempt.id)
      }
      return {
        ok: false,
        code: result.code,
        message: result.message,
        integrationId: attempt.integrationId,
      }
    }

    await recordAuditEvent({
      integrationId: attempt.integrationId,
      eventType: 'upstream_oauth_callback',
      outcome: 'ok',
    })

    return { ok: true, integrationId: attempt.integrationId }
  } catch (error) {
    console.warn('mcp.upstream.callback_failed', safeLogErrorMeta(error))
    return {
      ok: false,
      code: 'CALLBACK_FAILED',
      message: 'Не удалось завершить OAuth-подключение. Начните подключение заново.',
    }
  }
}

function cleanManualTokenInput(rawToken: string): string {
  let value = (rawToken || '').trim()
  value = value.replace(/^authorization\s*:\s*/i, '').trim()
  value = value.replace(/^(oauth|bearer)\s+/i, '').trim()
  return value
}

export async function saveManualUpstreamToken(
  integrationId: string,
  rawToken: string,
  _createdByEmail: string,
  options?: { skipToolCheck?: boolean; refreshToken?: string },
): Promise<SaveManualTokenResult> {
  const token = cleanManualTokenInput(rawToken)
  if (!/^[^\s]{16,2048}$/.test(token)) {
    return {
      ok: false,
      code: 'INVALID_TOKEN_FORMAT',
      message: 'Вставьте токен одной строкой без пробелов (длина от 16 до 2048 символов). Префиксы Authorization: / OAuth / Bearer можно оставить — мы уберём их сами.',
    }
  }

  const refreshToken = typeof options?.refreshToken === 'string' ? options.refreshToken.trim() : ''
  if (refreshToken && !/^[^\s]{10,2048}$/.test(refreshToken)) {
    return {
      ok: false,
      code: 'INVALID_TOKEN_FORMAT',
      message: 'Refresh token должен быть одной строкой без пробелов (или оставьте поле пустым).',
    }
  }

  try {
    return await saveAndValidateTokens(integrationId, {
      accessToken: token,
      refreshToken: refreshToken || null,
      expiresInSec: null,
      scopes: '',
      upstreamMode: 'manual_token',
      skipToolCheck: options?.skipToolCheck === true,
    })
  } catch (error) {
    console.warn('mcp.upstream.save_manual_token_failed', safeLogErrorMeta(error))
    return {
      ok: false,
      code: 'SAVE_MANUAL_TOKEN_FAILED',
      message: 'Не удалось сохранить вручную вставленный токен. Попробуйте ещё раз.',
    }
  }
}

const inFlightRefreshes = new Map<string, Promise<UpstreamTokenResult>>()

export async function getValidUpstreamToken(
  integrationId: string,
  options?: { forceRefresh?: boolean },
): Promise<UpstreamTokenResult> {
  const forceRefresh = options?.forceRefresh === true
  try {
    const integration = await prisma.mcpIntegration.findUnique({ where: { id: integrationId } })
    if (!integration) {
      return {
        ok: false,
        status: 'disconnected',
        code: 'UPSTREAM_DISCONNECTED',
        message: 'Токен внешнего сервиса не настроен в админке.',
      }
    }

    if (!integration.accessTokenEnc) {
      if (integration.upstreamAuthScheme === 'None') {
        return { ok: true, accessToken: '' }
      }
      return {
        ok: false,
        status: 'disconnected',
        code: 'UPSTREAM_DISCONNECTED',
        message: 'Токен внешнего сервиса не настроен в админке.',
      }
    }

    let accessToken: string
    try {
      accessToken = decryptSecret(integration.accessTokenEnc)
    } catch (error) {
      console.warn('mcp.upstream.access_decrypt_failed', safeLogErrorMeta(error))
      await bestEffortVersionedIntegrationUpdate(integrationId, integration.credentialsVersion, {
        credentialStatus: 'reauth_required',
        lastErrorCode: 'secret_decrypt_failed',
        lastCheckedAt: new Date(),
      })
      return {
        ok: false,
        status: 'reauth_required',
        code: 'SECRET_DECRYPT_FAILED',
        message:
          'Не удалось расшифровать сохранённый токен внешнего сервиса (возможно, изменился NEXTAUTH_SECRET). Переподключите токен в админке.',
      }
    }

    const hasRefreshToken = Boolean(cleanNonEmptyString(integration.refreshTokenEnc))
    const expiresAtMs = integration.tokenExpiresAt ? new Date(integration.tokenExpiresAt).getTime() : null
    const nowMs = Date.now()

    if (!hasRefreshToken) {
      if (expiresAtMs !== null && expiresAtMs <= nowMs) {
        await bestEffortVersionedIntegrationUpdate(integrationId, integration.credentialsVersion, {
          credentialStatus: 'reauth_required',
          lastCheckedAt: new Date(),
        })
        return {
          ok: false,
          status: 'reauth_required',
          code: 'UPSTREAM_TOKEN_EXPIRED',
          message: 'Срок действия токена внешнего сервиса истёк, а refresh_token отсутствует. Вставьте новый токен в админке.',
        }
      }
      return { ok: true, accessToken }
    }

    // Единый mutex на integrationId для auto и force refresh: одноразовый refresh_token нельзя погасить дважды.
    const existing = inFlightRefreshes.get(integrationId)
    if (existing) return existing

    const needsRefresh =
      forceRefresh || (expiresAtMs !== null && expiresAtMs - nowMs < REFRESH_SKEW_MS)
    if (!needsRefresh) {
      // Быстрый путь без refresh в Map не кэшируем.
      return { ok: true, accessToken }
    }

    const refreshPromise: Promise<UpstreamTokenResult> = runUpstreamRefresh(
      integration,
      accessToken,
      forceRefresh,
    ).finally(() => {
      if (inFlightRefreshes.get(integrationId) === refreshPromise) {
        inFlightRefreshes.delete(integrationId)
      }
    })
    inFlightRefreshes.set(integrationId, refreshPromise)
    return refreshPromise
  } catch (error) {
    console.warn('mcp.upstream.get_valid_token_failed', safeLogErrorMeta(error))
    return {
      ok: false,
      status: 'refresh_failed',
      code: 'UPSTREAM_TOKEN_ERROR',
      message: 'Не удалось получить токен внешнего сервиса. Попробуйте переподключить доступ в админке.',
    }
  }
}

function isTransientRefreshError(error: unknown): boolean {
  if (error instanceof TokenEndpointTransportError) return true
  if (error instanceof oauth4webapi.ResponseBodyError) {
    return ['temporarily_unavailable', 'server_error', 'slow_down'].includes(error.error)
  }
  if (error instanceof TypeError) return true
  const name = error instanceof Error ? error.name : ''
  if (name === 'TimeoutError' || name === 'AbortError') return true
  if (error instanceof oauth4webapi.OperationProcessingError) {
    return [
      oauth4webapi.RESPONSE_IS_NOT_CONFORM,
      oauth4webapi.RESPONSE_IS_NOT_JSON,
      oauth4webapi.PARSE_ERROR,
    ].includes(error.code || '')
  }
  return false
}

async function readFreshTokenIfVersionChanged(
  integrationId: string,
  snapshotVersion: number,
): Promise<{ ok: true; accessToken: string } | null> {
  try {
    const fresh = await prisma.mcpIntegration.findUnique({ where: { id: integrationId } })
    if (fresh && fresh.accessTokenEnc && fresh.credentialsVersion !== snapshotVersion) {
      return { ok: true, accessToken: decryptSecret(fresh.accessTokenEnc) }
    }
  } catch (error) {
    console.warn('mcp.upstream.reread_token_failed', safeLogErrorMeta(error))
  }
  return null
}

async function runUpstreamRefresh(
  snapshot: McpIntegration,
  currentAccessToken: string,
  forceRefresh: boolean,
): Promise<UpstreamTokenResult> {
  const integrationId = snapshot.id
  let refreshToken: string
  try {
    refreshToken = decryptSecret(snapshot.refreshTokenEnc as string)
  } catch (error) {
    console.warn('mcp.upstream.refresh_decrypt_failed', safeLogErrorMeta(error))
    await bestEffortVersionedIntegrationUpdate(integrationId, snapshot.credentialsVersion, {
      credentialStatus: 'reauth_required',
      lastErrorCode: 'secret_decrypt_failed',
      lastCheckedAt: new Date(),
    })
    return {
      ok: false,
      status: 'reauth_required',
      code: 'SECRET_DECRYPT_FAILED',
      message: 'Не удалось расшифровать refresh_token. Переподключите доступ внешнего сервиса в админке.',
    }
  }

  let ctx: ResolvedOAuthContext
  try {
    ctx = resolveOAuthContext(snapshot)
  } catch (error) {
    console.warn('mcp.upstream.refresh_context_failed', safeLogErrorMeta(error))
    const mapped = mapTokenEndpointError(error, { hasClientSecret: false, secrets: [refreshToken] })
    return { ok: false, status: 'refresh_failed', code: mapped.code, message: mapped.message }
  }

  const refreshOnce = async (
    useBasic: boolean,
  ): Promise<
    { ok: true; tokens: oauth4webapi.TokenEndpointResponse } | { ok: false; error: unknown }
  > => {
    try {
      const response = await oauth4webapi.refreshTokenGrantRequest(
        ctx.as,
        ctx.client,
        buildClientAuth(ctx.clientSecret, useBasic),
        refreshToken,
        buildOauthRequestOptions(ctx.allowInsecureHttp),
      )
      const sanitized = await sanitizeTokenEndpointResponse(response)
      const tokens = await oauth4webapi.processRefreshTokenResponse(ctx.as, ctx.client, sanitized)
      return { ok: true, tokens }
    } catch (error) {
      return { ok: false, error }
    }
  }

  // Сначала client_secret_post, при invalid_client/401 — ровно один retry с client_secret_basic.
  let attempt = await refreshOnce(false)
  if (!attempt.ok && ctx.clientSecret && isInvalidClientAuthError(attempt.error)) {
    attempt = await refreshOnce(true)
  }

  if (!attempt.ok) {
    const error = attempt.error
    console.warn('mcp.upstream.refresh_failed', safeLogErrorMeta(error))
    const secrets = [currentAccessToken, refreshToken, ctx.clientSecret]

    if (error instanceof oauth4webapi.ResponseBodyError && error.error === 'invalid_grant') {
      const freshResult = await readFreshTokenIfVersionChanged(integrationId, snapshot.credentialsVersion)
      if (freshResult) return freshResult

      await bestEffortVersionedIntegrationUpdate(integrationId, snapshot.credentialsVersion, {
        credentialStatus: 'reauth_required',
        lastErrorCode: 'upstream_invalid_grant',
        lastCheckedAt: new Date(),
      })
      await recordAuditEvent({
        integrationId,
        eventType: 'upstream_reauth_required',
        outcome: 'error',
        detailCode: 'invalid_grant',
      })
      return {
        ok: false,
        status: 'reauth_required',
        code: 'UPSTREAM_REAUTH_REQUIRED',
        message: 'Токен внешнего сервиса истёк или отозван. Переподключите его в разделе «MCP и OAuth» в админке.',
      }
    }

    if (
      (error instanceof oauth4webapi.ResponseBodyError &&
        ['invalid_client', 'unauthorized_client'].includes(error.error)) ||
      (error instanceof oauth4webapi.WWWAuthenticateChallengeError && error.status === 401)
    ) {
      const freshResult = await readFreshTokenIfVersionChanged(integrationId, snapshot.credentialsVersion)
      if (freshResult) return freshResult

      const detail =
        error instanceof oauth4webapi.ResponseBodyError
          ? sanitizeCode(error.error, 'invalid_client')
          : 'invalid_client'
      await bestEffortVersionedIntegrationUpdate(integrationId, snapshot.credentialsVersion, {
        credentialStatus: 'reauth_required',
        lastErrorCode: `upstream_${detail}`,
        lastCheckedAt: new Date(),
      })
      return {
        ok: false,
        status: 'reauth_required',
        code: 'UPSTREAM_REAUTH_REQUIRED',
        message: redactSecrets(
          `Сервер авторизации отклонил обновление токена (${detail}). Проверьте client_id/client_secret или переподключите токен в админке.`,
          secrets,
        ),
      }
    }

    if (isTransientRefreshError(error)) {
      const expiresAtMs = snapshot.tokenExpiresAt ? new Date(snapshot.tokenExpiresAt).getTime() : null
      const tokenStillValid = expiresAtMs === null || expiresAtMs > Date.now()

      if (!forceRefresh && tokenStillValid) {
        await bestEffortVersionedIntegrationUpdate(integrationId, snapshot.credentialsVersion, {
          lastErrorCode: 'upstream_refresh_unavailable',
          lastCheckedAt: new Date(),
        })
        return { ok: true, accessToken: currentAccessToken }
      }

      await bestEffortVersionedIntegrationUpdate(integrationId, snapshot.credentialsVersion, {
        credentialStatus: 'active',
        lastErrorCode: 'upstream_refresh_unavailable',
        lastCheckedAt: new Date(),
      })
      return {
        ok: false,
        status: 'refresh_failed',
        code: 'UPSTREAM_REFRESH_UNAVAILABLE',
        message: 'Не удалось обновить токен: временная ошибка связи с сервером авторизации.',
      }
    }

    const freshResult = await readFreshTokenIfVersionChanged(integrationId, snapshot.credentialsVersion)
    if (freshResult) return freshResult

    await bestEffortVersionedIntegrationUpdate(integrationId, snapshot.credentialsVersion, {
      lastErrorCode: 'upstream_refresh_invalid_response',
      lastCheckedAt: new Date(),
    })
    return {
      ok: false,
      status: 'refresh_failed',
      code: 'UPSTREAM_REFRESH_FAILED',
      message: 'Не удалось обновить токен внешнего сервиса: некорректный ответ сервера авторизации.',
    }
  }

  const tokens = attempt.tokens
  const now = new Date()
  const expiresInSec = positiveSeconds(tokens.expires_in) ?? DEFAULT_REFRESHED_EXPIRES_IN_SEC
  const newRefreshToken = cleanNonEmptyString(tokens.refresh_token)

  try {
    const updated = await prisma.mcpIntegration.updateMany({
      where: { id: integrationId, credentialsVersion: snapshot.credentialsVersion },
      data: {
        accessTokenEnc: encryptSecret(tokens.access_token),
        refreshTokenEnc: newRefreshToken ? encryptSecret(newRefreshToken) : snapshot.refreshTokenEnc,
        tokenExpiresAt: new Date(now.getTime() + expiresInSec * 1000),
        tokenScopes: tokens.scope ?? snapshot.tokenScopes ?? '',
        credentialStatus: 'active',
        lastErrorCode: null,
        lastCheckedAt: now,
        credentialsVersion: { increment: 1 },
      },
    })

    if (updated.count === 0) {
      // Другой процесс уже обновил токены — используем актуальный токен из БД, а не свой проигравший.
      const fresh = await prisma.mcpIntegration.findUnique({ where: { id: integrationId } })
      if (fresh && fresh.accessTokenEnc) {
        try {
          return { ok: true, accessToken: decryptSecret(fresh.accessTokenEnc) }
        } catch {
          // Если расшифровать свежую запись не вышло — сообщим ниже типизированную ошибку.
        }
        return {
          ok: false,
          status: 'reauth_required',
          code: 'SECRET_DECRYPT_FAILED',
          message: 'Не удалось расшифровать обновлённый токен из базы данных. Проверьте NEXTAUTH_SECRET.',
        }
      }
      return {
        ok: false,
        status: 'disconnected',
        code: 'UPSTREAM_DISCONNECTED',
        message: 'Токен внешнего сервиса был отключён во время обновления.',
      }
    }
  } catch (error) {
    console.warn('mcp.upstream.persist_refreshed_failed', safeLogErrorMeta(error))
    return {
      ok: false,
      status: 'refresh_failed',
      code: 'UPSTREAM_REFRESH_SAVE_FAILED',
      message: 'Не удалось сохранить обновлённые токены в базе данных.',
    }
  }

  await recordAuditEvent({
    integrationId,
    eventType: 'upstream_token_refreshed',
    outcome: 'ok',
  })

  return { ok: true, accessToken: tokens.access_token }
}
