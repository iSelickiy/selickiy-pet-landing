import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import * as oauth4webapi from 'oauth4webapi'
import { decryptSecret, encryptSecret, sha256Hex } from '@/lib/mcp/crypto'
import type { assertUrlAllowed } from '@/lib/mcp/ssrf'
import type { McpIntegration } from '@/generated/prisma/client'
import {
  applyExtraAuthParams,
  completeUpstreamCallback,
  completeUpstreamManualCode,
  getValidUpstreamToken,
  saveManualUpstreamToken,
  startUpstreamOAuthAttempt,
} from '@/lib/mcp/upstream/oauthClient'

const db = vi.hoisted(() => ({
  mcpIntegration: {
    findUnique: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
  },
  mcpOAuthAttempt: {
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    create: vi.fn(),
    updateMany: vi.fn(),
  },
  mcpAuditEvent: {
    create: vi.fn(),
  },
}))

const ssrfMock = vi.hoisted(() => ({
  assertUrlAllowed: vi.fn(),
  realAssertUrlAllowed: undefined as unknown as typeof assertUrlAllowed,
}))

vi.mock('@/lib/prisma', () => ({ prisma: db }))

vi.mock('@/lib/mcp/ssrf', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/mcp/ssrf')>()
  ssrfMock.realAssertUrlAllowed = actual.assertUrlAllowed
  return {
    ...actual,
    assertUrlAllowed: ssrfMock.assertUrlAllowed,
  }
})

import { SsrfBlockedError } from '@/lib/mcp/ssrf'

const ISSUER = 'https://selickiy.space'
const CALLBACK_URL = `${ISSUER}/api/admin/mcp/oauth-callback`
const AUTHORIZE_URL = 'https://auth.example.com/authorize'
const TOKEN_URL = 'https://auth.example.com/token'
const TOOLS_URL = 'https://mcp.example.com/mcp'
const PROFILE_URL = 'https://api.example.com/userinfo'
const PROVIDER_CODE_REDIRECT = 'https://provider.example/code'
const ADMIN_EMAIL = 'admin@example.com'
const NEXTAUTH_SECRET = 'upstream-test-nextauth-secret-32chars'

type FetchInput = Parameters<typeof fetch>[0]
type FetchInit = Parameters<typeof fetch>[1]

function urlOf(input: FetchInput): string {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.href
  return input.url
}

function headersOf(init: FetchInit): Record<string, string> {
  const out: Record<string, string> = {}
  new Headers(init?.headers).forEach((value, key) => {
    out[key.toLowerCase()] = value
  })
  return out
}

function jsonResponse(body: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...extraHeaders },
  })
}

function tokenJson(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    access_token: 'at-token-abcdef123456',
    token_type: 'bearer',
    expires_in: 3600,
    refresh_token: 'rt-token-fedcba654321',
    ...overrides,
  }
}

function toolsResult(names = ['docs.list_folders', 'docs.read_item']): Record<string, unknown> {
  return { tools: names.map((name) => ({ name, inputSchema: { type: 'object' } })) }
}

function makeIntegration(overrides: Partial<McpIntegration> = {}): McpIntegration {
  return {
    id: 'int-1',
    slug: 'example-service',
    name: 'Example Service',
    description: '',
    enabled: true,
    upstreamUrl: TOOLS_URL,
    upstreamAuthScheme: 'OAuth',
    oauthClientId: 'client-123',
    oauthClientSecretEnc: null,
    authorizeUrl: AUTHORIZE_URL,
    tokenUrl: TOKEN_URL,
    upstreamScopes: '',
    upstreamRedirectUri: '',
    userInfoUrl: '',
    extraAuthParams: '',
    providerAccessUrl: '',
    loginHint: '',
    forceConfirm: false,
    allowPrivateUpstream: false,
    upstreamMode: null,
    accessTokenEnc: null,
    refreshTokenEnc: null,
    tokenExpiresAt: null,
    tokenScopes: '',
    subjectLogin: null,
    subjectId: null,
    credentialStatus: 'disconnected',
    lastErrorCode: null,
    lastCheckedAt: null,
    credentialsVersion: 0,
    lastSyncedAt: null,
    defaultScopes: 'mcp:read',
    createdAt: new Date('2026-12-25T00:00:00.000Z'),
    updatedAt: new Date('2026-12-25T00:00:00.000Z'),
    ...overrides,
  }
}

function makeAttempt(overrides: Record<string, unknown> = {}) {
  return {
    id: 'att-1',
    integrationId: 'int-1',
    createdByEmail: ADMIN_EMAIL,
    clientIdSnapshot: 'client-123',
    redirectUri: PROVIDER_CODE_REDIRECT,
    codeVerifierEnc: encryptSecret('verifier-'.padEnd(64, 'x')),
    stateHash: sha256Hex('plain-state-123'),
    flowMode: 'verification_code',
    expiresAt: new Date(Date.now() + 10 * 60 * 1000),
    consumedAt: null,
    createdAt: new Date(),
    ...overrides,
  }
}

/**
 * Stateful mock MCP upstream (initialize -> notifications/initialized -> tools/list, Mcp-Session-Id).
 * Отклоняет tools/list (400 Server not initialized), если сессия не прошла initialize/initialized.
 */
type McpMockOptions = {
  upstreamUrl?: string
  toolNames?: string[]
  format?: 'json' | 'sse'
  requireSession?: boolean
  onPostBeforeState?: (ctx: {
    rpcMethod: string
    headers: Record<string, string>
    body: Record<string, unknown>
  }) => Response | null | undefined
  onToolsList?: (ctx: {
    headers: Record<string, string>
    body: Record<string, unknown>
  }) => Response | Promise<Response>
}

function createMcpMock(options: McpMockOptions = {}) {
  const upstreamUrl = options.upstreamUrl ?? TOOLS_URL
  const toolNames = options.toolNames ?? ['docs.list_folders', 'docs.read_item']
  const requireSession = options.requireSession ?? true
  const sessions = new Map<string, { initialized: boolean }>()
  let sessionSeq = 0

  const stats = {
    initializeCalls: 0,
    initializedNotifications: 0,
    toolsListCalls: 0,
    uninitializedToolsRejections: 0,
    getCalls: 0,
  }
  const toolsAuthHeaders: string[] = []

  const handle = async (input: FetchInput, init: FetchInit): Promise<Response | null> => {
    const url = urlOf(input)
    if (url !== upstreamUrl) return null
    const headers = headersOf(init)
    const method = (init?.method || 'POST').toUpperCase()

    if (method === 'GET') {
      stats.getCalls += 1
      return new Response(null, { status: 405 })
    }
    if (method !== 'POST') {
      return new Response(null, { status: 405 })
    }

    const rawBody = init?.body
    const text =
      typeof rawBody === 'string'
        ? rawBody
        : rawBody instanceof Uint8Array
          ? new TextDecoder().decode(rawBody)
          : String(rawBody ?? '{}')
    const msg = JSON.parse(text) as Record<string, unknown>
    const rpcMethod = typeof msg.method === 'string' ? msg.method : ''

    if (options.onPostBeforeState) {
      const custom = options.onPostBeforeState({ rpcMethod, headers, body: msg })
      if (custom) return custom
    }

    if (rpcMethod === 'initialize') {
      stats.initializeCalls += 1
      const sessionId = `sess-${++sessionSeq}`
      sessions.set(sessionId, { initialized: !requireSession })
      const params = (msg.params ?? {}) as Record<string, unknown>
      return jsonResponse(
        {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: (params.protocolVersion as string) || '2025-06-18',
            capabilities: { tools: {} },
            serverInfo: { name: 'mock-mcp', version: '1.0.0' },
          },
        },
        200,
        { 'mcp-session-id': sessionId },
      )
    }

    const sessionId = headers['mcp-session-id']
    const session = sessionId ? sessions.get(sessionId) : undefined

    if (rpcMethod === 'notifications/initialized') {
      if (session) session.initialized = true
      stats.initializedNotifications += 1
      return new Response(null, { status: 202 })
    }

    if (rpcMethod === 'tools/list') {
      stats.toolsListCalls += 1
      toolsAuthHeaders.push(headers.authorization ?? '')
      if (requireSession && (!session || !session.initialized)) {
        stats.uninitializedToolsRejections += 1
        return jsonResponse(
          { jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Server not initialized' } },
          400,
        )
      }
      if (options.onToolsList) {
        return options.onToolsList({ headers, body: msg })
      }
      if (options.format === 'sse') {
        return new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: toolsResult(toolNames) })}\n\n`, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })
      }
      return jsonResponse({ jsonrpc: '2.0', id: msg.id, result: toolsResult(toolNames) })
    }

    return jsonResponse({ jsonrpc: '2.0', id: msg.id ?? null, result: {} })
  }

  return { handle, stats, toolsAuthHeaders }
}

type TokenHandler = (
  url: string,
  init: FetchInit,
  body: URLSearchParams,
  headers: Record<string, string>,
) => Promise<Response> | Response

function installFetchRouter(opts: {
  tokenUrl?: string
  onToken?: TokenHandler
  mcp?: McpMockOptions
  onProfile?: (url: string, init: FetchInit) => Promise<Response> | Response
} = {}) {
  const tokenUrl = opts.tokenUrl ?? TOKEN_URL
  const mcp = createMcpMock(opts.mcp)
  const tokenCalls: Array<{ url: string; init: FetchInit; body: URLSearchParams; headers: Record<string, string> }> = []
  const profileCalls: Array<{ url: string; init: FetchInit; method: string; headers: Record<string, string> }> = []

  const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = urlOf(input)
    if (url === tokenUrl) {
      const body = init?.body instanceof URLSearchParams ? init.body : new URLSearchParams(String(init?.body ?? ''))
      const headers = headersOf(init)
      tokenCalls.push({ url, init, body, headers })
      if (opts.onToken) return opts.onToken(url, init, body, headers)
      return jsonResponse(tokenJson())
    }
    if (url === PROFILE_URL) {
      profileCalls.push({
        url,
        init,
        method: (init?.method || 'GET').toUpperCase(),
        headers: headersOf(init),
      })
      if (opts.onProfile) return opts.onProfile(url, init)
      return jsonResponse({ login: 'test_login', id: '777001' })
    }
    const handled = await mcp.handle(input, init)
    if (handled) return handled
    throw new Error(`Unexpected fetch URL in unit test: ${url}`)
  })

  return { spy, mcp, tokenCalls, profileCalls }
}

beforeEach(() => {
  for (const table of Object.values(db)) {
    for (const fn of Object.values(table)) fn.mockReset()
  }
  // Нулевая конфигурация отдельного ключа: шифрование обязано работать из NEXTAUTH_SECRET.
  process.env.NEXTAUTH_SECRET = NEXTAUTH_SECRET
  process.env.NEXTAUTH_URL = ISSUER
  delete process.env.MCP_SECRETS_KEY
  delete process.env.MCP_OAUTH_ISSUER

  // Реальный assertUrlAllowed для loopback и IP-литералов (без внешнего DNS), для тестовых HTTPS-доменов — без DNS lookup.
  ssrfMock.assertUrlAllowed.mockReset()
  ssrfMock.assertUrlAllowed.mockImplementation(async (url: string, options?: { allowPrivate?: boolean }) => {
    const parsed = new URL(url)
    const host = parsed.hostname
    if (
      host === 'localhost' ||
      /^\d+\.\d+\.\d+\.\d+$/.test(host) ||
      host.includes(':')
    ) {
      return ssrfMock.realAssertUrlAllowed(url, options)
    }
    if (parsed.protocol !== 'https:') {
      return ssrfMock.realAssertUrlAllowed(url, options)
    }
    return parsed
  })

  db.mcpIntegration.findUnique.mockResolvedValue(null)
  db.mcpIntegration.update.mockResolvedValue({})
  db.mcpIntegration.updateMany.mockResolvedValue({ count: 1 })
  db.mcpOAuthAttempt.findUnique.mockResolvedValue(null)
  db.mcpOAuthAttempt.findFirst.mockResolvedValue(null)
  db.mcpOAuthAttempt.create.mockResolvedValue({})
  db.mcpOAuthAttempt.updateMany.mockResolvedValue({ count: 1 })
  db.mcpAuditEvent.create.mockResolvedValue({})
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('contract signature compatibility', () => {
  it('exports functions assignable to the exact spec contract types (plus optional refreshToken in manual token options)', () => {
    const start: (
      integrationId: string,
      createdByEmail: string,
      options: { flowMode: 'callback' | 'verification_code' },
    ) => Promise<
      | { ok: true; authorizeUrl: string; attemptId: string; redirectUri: string; expiresAt: string }
      | { ok: false; code: string; message: string }
    > = startUpstreamOAuthAttempt

    const manual: (
      integrationId: string,
      attemptId: string | null | undefined,
      code: string,
      createdByEmail: string,
    ) => Promise<
      { ok: true; subjectLogin?: string | null } | { ok: false; code: string; message: string }
    > = completeUpstreamManualCode

    const cb: (
      state: string,
      code: string | null,
      oauthError: string | null,
      sessionEmail: string,
    ) => Promise<
      | { ok: true; integrationId: string }
      | { ok: false; code: string; message: string; integrationId?: string }
    > = completeUpstreamCallback

    const manualToken: (
      integrationId: string,
      rawToken: string,
      createdByEmail: string,
      options?: { skipToolCheck?: boolean; refreshToken?: string },
    ) => Promise<{ ok: true; subjectLogin: string | null } | { ok: false; code: string; message: string }> =
      saveManualUpstreamToken

    // Старая сигнатура вызывающей стороны (без refreshToken в options) остаётся совместимой.
    const manualTokenLegacyCaller: (
      integrationId: string,
      rawToken: string,
      createdByEmail: string,
      options?: { skipToolCheck?: boolean },
    ) => Promise<{ ok: true; subjectLogin: string | null } | { ok: false; code: string; message: string }> =
      saveManualUpstreamToken

    const tokenGetter: (
      integrationId: string,
      options?: { forceRefresh?: boolean },
    ) => Promise<
      | { ok: true; accessToken: string }
      | {
          ok: false
          status: 'disconnected' | 'reauth_required' | 'refresh_failed'
          code: string
          message: string
        }
    > = getValidUpstreamToken

    expect([start, manual, cb, manualToken, manualTokenLegacyCaller, tokenGetter]).toHaveLength(6)
  })
})

describe('applyExtraAuthParams', () => {
  it('adds key=value lines, supports CRLF, "=" inside value and empty values, skips invalid/control keys and values', () => {
    const url = new URL('https://auth.example.com/authorize?keep=1')
    applyExtraAuthParams(
      url,
      [
        'access_type=offline',
        ' prompt=consent ',
        'redirect_target=a=b=c',
        'empty_param=',
        'bad key=1',
        '=nokey',
        `${'x'.repeat(65)}=toolong`,
        `ctrl=ab\u0007cd`,
        'unicode_ключ=значение',
        'valid-key_2=yes',
      ].join('\r\n'),
    )

    expect(url.searchParams.get('keep')).toBe('1')
    expect(url.searchParams.get('access_type')).toBe('offline')
    expect(url.searchParams.get('prompt')).toBe('consent')
    expect(url.searchParams.get('redirect_target')).toBe('a=b=c')
    expect(url.searchParams.has('empty_param')).toBe(true)
    expect(url.searchParams.get('empty_param')).toBe('')
    expect(url.searchParams.get('valid-key_2')).toBe('yes')

    expect(url.searchParams.has('bad key')).toBe(false)
    expect(url.searchParams.has('')).toBe(false)
    expect(url.searchParams.has('x'.repeat(65))).toBe(false)
    expect(url.searchParams.has('ctrl')).toBe(false)
    expect(url.searchParams.has('unicode_ключ')).toBe(false)
  })

  it('silently ignores forbidden override keys', () => {
    const url = new URL('https://auth.example.com/authorize')
    url.searchParams.set('redirect_uri', CALLBACK_URL)
    url.searchParams.set('state', 'real-state')
    applyExtraAuthParams(
      url,
      [
        'client_id=evil',
        'redirect_uri=https://evil.example',
        'response_type=token',
        'code_challenge=evil',
        'code_challenge_method=plain',
        'state=evil',
        'scope=admin',
        'login_hint=evil',
        'force_confirm=no',
        'access_type=offline',
      ].join('\n'),
    )
    expect(url.searchParams.get('redirect_uri')).toBe(CALLBACK_URL)
    expect(url.searchParams.get('state')).toBe('real-state')
    expect(url.searchParams.get('access_type')).toBe('offline')
    expect(url.searchParams.has('client_id')).toBe(false)
    expect(url.searchParams.has('response_type')).toBe(false)
    expect(url.searchParams.get('response_type')).toBeNull()
    expect(url.searchParams.get('code_challenge')).toBeNull()
    expect(url.searchParams.get('scope')).toBeNull()
  })
})

describe('startUpstreamOAuthAttempt', () => {
  it('builds callback flow with PKCE S256, stores only hashes/encrypted verifier and omits empty scope', async () => {
    const integration = makeIntegration({ upstreamScopes: '   ', loginHint: ' ', forceConfirm: false })
    db.mcpIntegration.findUnique.mockResolvedValue(integration)

    const res = await startUpstreamOAuthAttempt('int-1', ADMIN_EMAIL, { flowMode: 'callback' })
    expect(res.ok).toBe(true)
    if (!res.ok) return

    expect(res.redirectUri).toBe(CALLBACK_URL)
    expect(res.expiresAt).toBe(new Date(res.expiresAt).toISOString())
    const expiresMs = new Date(res.expiresAt).getTime() - Date.now()
    expect(expiresMs).toBeGreaterThan(9 * 60 * 1000)
    expect(expiresMs).toBeLessThanOrEqual(10 * 60 * 1000)

    const url = new URL(res.authorizeUrl)
    expect(url.origin + url.pathname).toBe(AUTHORIZE_URL)
    expect(url.searchParams.get('response_type')).toBe('code')
    expect(url.searchParams.get('client_id')).toBe('client-123')
    expect(url.searchParams.get('redirect_uri')).toBe(CALLBACK_URL)
    expect(url.searchParams.get('code_challenge_method')).toBe('S256')
    expect(url.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/)
    const stateInUrl = url.searchParams.get('state')
    expect(stateInUrl).toBeTruthy()
    expect(url.searchParams.has('scope')).toBe(false)
    expect(url.searchParams.has('login_hint')).toBe(false)
    expect(url.searchParams.has('force_confirm')).toBe(false)

    const createData = db.mcpOAuthAttempt.create.mock.calls[0][0].data
    expect(createData.id).toBe(res.attemptId)
    expect(createData.redirectUri).toBe(CALLBACK_URL)
    expect(createData.stateHash).toBe(sha256Hex(stateInUrl as string))
    expect(createData.codeVerifierEnc).toMatch(/^v1\./)

    const decryptedVerifier = decryptSecret(createData.codeVerifierEnc)
    expect(res.authorizeUrl).not.toContain(decryptedVerifier)
    const expectedChallenge = await oauth4webapi.calculatePKCECodeChallenge(decryptedVerifier)
    expect(url.searchParams.get('code_challenge')).toBe(expectedChallenge)
  })

  it('callback flow ALWAYS uses getUpstreamCallbackUrl() even when upstreamRedirectUri is set (incl. http loopback NEXTAUTH_URL)', async () => {
    process.env.NEXTAUTH_URL = 'http://127.0.0.1:9999'
    db.mcpIntegration.findUnique.mockResolvedValue(
      makeIntegration({ upstreamRedirectUri: PROVIDER_CODE_REDIRECT }),
    )

    const res = await startUpstreamOAuthAttempt('int-1', ADMIN_EMAIL, { flowMode: 'callback' })
    expect(res.ok).toBe(true)
    if (!res.ok) return

    const expectedCallback = 'http://127.0.0.1:9999/api/admin/mcp/oauth-callback'
    expect(res.redirectUri).toBe(expectedCallback)
    expect(new URL(res.authorizeUrl).searchParams.get('redirect_uri')).toBe(expectedCallback)
    expect(db.mcpOAuthAttempt.create.mock.calls[0][0].data.redirectUri).toBe(expectedCallback)
  })

  it('verification_code flow uses upstreamRedirectUri when set (trimmed) plus scope, login_hint and force_confirm', async () => {
    db.mcpIntegration.findUnique.mockResolvedValue(
      makeIntegration({
        upstreamRedirectUri: `  ${PROVIDER_CODE_REDIRECT}  `,
        upstreamScopes: '  items:read items:write  ',
        loginHint: '  owner@example.com ',
        forceConfirm: true,
      }),
    )
    const res = await startUpstreamOAuthAttempt('int-1', ADMIN_EMAIL, { flowMode: 'verification_code' })
    expect(res.ok).toBe(true)
    if (!res.ok) return

    expect(res.redirectUri).toBe(PROVIDER_CODE_REDIRECT)
    const url = new URL(res.authorizeUrl)
    expect(url.searchParams.get('redirect_uri')).toBe(PROVIDER_CODE_REDIRECT)
    expect(url.searchParams.get('scope')).toBe('items:read items:write')
    expect(url.searchParams.get('login_hint')).toBe('owner@example.com')
    expect(url.searchParams.get('force_confirm')).toBe('yes')
    const createData = db.mcpOAuthAttempt.create.mock.calls[0][0].data
    expect(createData.flowMode).toBe('verification_code')
    expect(createData.redirectUri).toBe(PROVIDER_CODE_REDIRECT)
  })

  it('verification_code flow falls back to getUpstreamCallbackUrl() when upstreamRedirectUri is blank', async () => {
    db.mcpIntegration.findUnique.mockResolvedValue(
      makeIntegration({ upstreamRedirectUri: '   ' }),
    )
    const res = await startUpstreamOAuthAttempt('int-1', ADMIN_EMAIL, { flowMode: 'verification_code' })
    expect(res.ok).toBe(true)
    if (!res.ok) return

    expect(res.redirectUri).toBe(CALLBACK_URL)
    expect(new URL(res.authorizeUrl).searchParams.get('redirect_uri')).toBe(CALLBACK_URL)
    expect(db.mcpOAuthAttempt.create.mock.calls[0][0].data.redirectUri).toBe(CALLBACK_URL)
  })

  it('integration extraAuthParams adds allowed params and never overrides redirect_uri or PKCE/state', async () => {
    db.mcpIntegration.findUnique.mockResolvedValue(
      makeIntegration({
        extraAuthParams:
          'access_type=offline\nprompt=consent\nredirect_uri=https://evil.example\ninvalid line\nstate=evil-state\ncode_challenge=evil-challenge',
      }),
    )
    const res = await startUpstreamOAuthAttempt('int-1', ADMIN_EMAIL, { flowMode: 'callback' })
    expect(res.ok).toBe(true)
    if (!res.ok) return

    const url = new URL(res.authorizeUrl)
    expect(url.searchParams.get('access_type')).toBe('offline')
    expect(url.searchParams.get('prompt')).toBe('consent')
    expect(url.searchParams.get('redirect_uri')).toBe(CALLBACK_URL)
    expect(url.searchParams.get('state')).not.toBe('evil-state')
    expect(url.searchParams.get('code_challenge')).not.toBe('evil-challenge')
    expect(db.mcpOAuthAttempt.create.mock.calls[0][0].data.stateHash).toBe(sha256Hex(url.searchParams.get('state')!))
  })

  it('returns MISSING_CLIENT_ID with exact message without creating an attempt when oauthClientId is blank', async () => {
    db.mcpIntegration.findUnique.mockResolvedValue(makeIntegration({ oauthClientId: '   ' }))
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const res = await startUpstreamOAuthAttempt('int-1', ADMIN_EMAIL, { flowMode: 'callback' })
    expect(res).toEqual({
      ok: false,
      code: 'MISSING_CLIENT_ID',
      message: 'Укажите client_id OAuth-приложения в настройках подключения.',
    })
    expect(db.mcpOAuthAttempt.create).not.toHaveBeenCalled()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('rejects non-https / unsafe authorizeUrl with INVALID_AUTHORIZE_URL and allows http loopback outside production', async () => {
    for (const badUrl of ['http://evil.example.com/authorize', 'javascript:alert(1)', 'ftp://example.com/a', 'not-a-url']) {
      db.mcpIntegration.findUnique.mockResolvedValue(makeIntegration({ authorizeUrl: badUrl }))
      const res = await startUpstreamOAuthAttempt('int-1', ADMIN_EMAIL, { flowMode: 'callback' })
      expect(res).toEqual({
        ok: false,
        code: 'INVALID_AUTHORIZE_URL',
        message: 'Некорректный или небезопасный Authorization URL (нужен https://).',
      })
    }
    expect(db.mcpOAuthAttempt.create).not.toHaveBeenCalled()

    db.mcpIntegration.findUnique.mockResolvedValue(
      makeIntegration({
        authorizeUrl: 'http://127.0.0.1:8080/authorize',
        tokenUrl: 'http://127.0.0.1:8080/token',
      }),
    )
    const loopbackRes = await startUpstreamOAuthAttempt('int-1', ADMIN_EMAIL, { flowMode: 'callback' })
    expect(loopbackRes.ok).toBe(true)
  })

  it('custom integration with blank authorizeUrl or blank tokenUrl gets MISSING_OAUTH_ENDPOINTS and never calls fetch', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    for (const custom of [
      makeIntegration({ authorizeUrl: '', tokenUrl: '' }),
      makeIntegration({ authorizeUrl: '', tokenUrl: TOKEN_URL }),
      makeIntegration({ authorizeUrl: AUTHORIZE_URL, tokenUrl: '   ' }),
      makeIntegration({ authorizeUrl: '   ', tokenUrl: '  \n ' }),
    ]) {
      db.mcpIntegration.findUnique.mockResolvedValue(custom)
      const res = await startUpstreamOAuthAttempt('int-1', ADMIN_EMAIL, { flowMode: 'callback' })
      expect(res).toEqual({
        ok: false,
        code: 'MISSING_OAUTH_ENDPOINTS',
        message: 'Укажите Authorization URL и Token URL в настройках OAuth (или нажмите «Найти OAuth настройки автоматически»).',
      })
    }
    expect(db.mcpOAuthAttempt.create).not.toHaveBeenCalled()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('builds authorizeUrl strictly from integration fields on its own domain and preserves pre-existing query', async () => {
    db.mcpIntegration.findUnique.mockResolvedValue(
      makeIntegration({
        authorizeUrl: 'https://auth.example.com/authorize?existing=1',
        tokenUrl: TOKEN_URL,
      }),
    )
    const res = await startUpstreamOAuthAttempt('int-1', ADMIN_EMAIL, { flowMode: 'callback' })
    expect(res.ok).toBe(true)
    if (res.ok) {
      const u = new URL(res.authorizeUrl)
      expect(u.origin).toBe('https://auth.example.com')
      expect(u.searchParams.get('existing')).toBe('1')
      expect(u.searchParams.get('client_id')).toBe('client-123')
    }
  })
})

describe('completeUpstreamManualCode & SDK probe', () => {
  it('exchanges code, runs full MCP initialize/session/tools/list probe and saves tokens (userInfoUrl empty -> no profile fetch)', async () => {
    const verifier = 'pkce-verifier-'.padEnd(64, 'q')
    const attempt = makeAttempt({ codeVerifierEnc: encryptSecret(verifier) })
    const integration = makeIntegration({ subjectLogin: 'previous-stale-login' })
    db.mcpOAuthAttempt.findFirst.mockResolvedValue(attempt)
    db.mcpIntegration.findUnique.mockResolvedValue(integration)

    const { mcp, tokenCalls, profileCalls } = installFetchRouter({
      onToken: (url, init, body) => {
        expect(url).toBe(TOKEN_URL)
        expect(body.get('grant_type')).toBe('authorization_code')
        expect(body.get('code')).toBe('code-from-user-42')
        expect(body.get('code_verifier')).toBe(verifier)
        expect(body.get('redirect_uri')).toBe(attempt.redirectUri)
        expect(init?.redirect).toBe('error')
        return jsonResponse(
          tokenJson({
            access_token: 'brand-new-access-token-xyz',
            refresh_token: 'brand-new-refresh-token-xyz',
            expires_in: 7200,
            scope: 'items:read items:write',
          }),
        )
      },
      mcp: { toolNames: ['a', 'b'] },
    })

    const res = await completeUpstreamManualCode('int-1', 'att-1', '  code-from-user-42  ', ADMIN_EMAIL)
    expect(res).toEqual({ ok: true, subjectLogin: null })

    expect(mcp.stats.initializeCalls).toBe(1)
    expect(mcp.stats.initializedNotifications).toBe(1)
    expect(mcp.stats.toolsListCalls).toBe(1)
    expect(mcp.stats.uninitializedToolsRejections).toBe(0)
    expect(mcp.toolsAuthHeaders).toEqual(['OAuth brand-new-access-token-xyz'])
    expect(tokenCalls.length).toBe(1)
    expect(profileCalls.length).toBe(0)

    expect(db.mcpIntegration.update).toHaveBeenCalledTimes(1)
    const updateArgs = db.mcpIntegration.update.mock.calls[0][0]
    expect(decryptSecret(updateArgs.data.accessTokenEnc)).toBe('brand-new-access-token-xyz')
    expect(decryptSecret(updateArgs.data.refreshTokenEnc)).toBe('brand-new-refresh-token-xyz')
    expect(updateArgs.data.tokenScopes).toBe('items:read items:write')
    expect(updateArgs.data.upstreamMode).toBe('code_pkce')
    expect(updateArgs.data.subjectLogin).toBeNull()
    expect(updateArgs.data.tokenExpiresAt).toBeInstanceOf(Date)
    expect(updateArgs.data.credentialStatus).toBe('active')
    expect(updateArgs.data.lastErrorCode).toBeNull()
    expect(updateArgs.data.credentialsVersion).toEqual({ increment: 1 })
  })

  it('works with explicit attemptId for ANY flowMode (including callback attempts) and uses attempt redirectUri', async () => {
    const attempt = makeAttempt({
      id: 'callback-attempt-manual',
      flowMode: 'callback',
      redirectUri: CALLBACK_URL,
    })
    db.mcpOAuthAttempt.findFirst.mockResolvedValue(attempt)
    db.mcpIntegration.findUnique.mockResolvedValue(makeIntegration())
    const { tokenCalls } = installFetchRouter({})

    const res = await completeUpstreamManualCode('int-1', 'callback-attempt-manual', 'cb-code-via-manual', ADMIN_EMAIL)
    expect(res.ok).toBe(true)
    expect(tokenCalls.length).toBe(1)
    expect(tokenCalls[0].body.get('redirect_uri')).toBe(CALLBACK_URL)
    expect(db.mcpOAuthAttempt.findFirst.mock.calls[0][0].where).toEqual({
      id: 'callback-attempt-manual',
      integrationId: 'int-1',
    })
  })

  it('id_token (ES256, foreign iss) in code exchange response does NOT break saving tokens', async () => {
    db.mcpOAuthAttempt.findFirst.mockResolvedValue(makeAttempt())
    db.mcpIntegration.findUnique.mockResolvedValue(makeIntegration())

    installFetchRouter({
      onToken: () =>
        jsonResponse(
          tokenJson({
            access_token: 'access-with-oidc-12345',
            refresh_token: 'refresh-with-oidc-12345',
            id_token: 'eyJhbGciOiJFUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJodHRwczovL2V2aWwuZXhhbXBsZSJ9.badSignature',
          }),
        ),
    })

    const res = await completeUpstreamManualCode('int-1', 'att-1', 'code-oidc', ADMIN_EMAIL)
    expect(res.ok).toBe(true)
    expect(db.mcpIntegration.update).toHaveBeenCalledTimes(1)
    const data = db.mcpIntegration.update.mock.calls[0][0].data
    expect(decryptSecret(data.accessTokenEnc)).toBe('access-with-oidc-12345')
    expect(decryptSecret(data.refreshTokenEnc)).toBe('refresh-with-oidc-12345')
  })

  it('code_pkce still saves fresh tokens when probe is unreachable (network error or 5xx)', async () => {
    db.mcpOAuthAttempt.findFirst.mockResolvedValue(makeAttempt())
    db.mcpIntegration.findUnique.mockResolvedValue(
      makeIntegration({ accessTokenEnc: encryptSecret('previous-token-value') }),
    )

    // 1) сетевая ошибка при MCP запросах
    const r1 = installFetchRouter({
      onToken: () => jsonResponse(tokenJson({ access_token: 'fresh-code-access-1', refresh_token: 'fresh-rt-1' })),
      mcp: {
        onPostBeforeState: () => {
          throw new TypeError('network down')
        },
      },
    })
    const res1 = await completeUpstreamManualCode('int-1', 'att-1', 'code-net-fail', ADMIN_EMAIL)
    expect(res1.ok).toBe(true)
    let data = db.mcpIntegration.update.mock.calls.at(-1)?.[0].data
    expect(decryptSecret(data.accessTokenEnc)).toBe('fresh-code-access-1')
    expect(data.credentialStatus).toBe('active')
    expect(data.lastErrorCode).toBe('probe_unreachable')
    expect(r1.mcp.stats.toolsListCalls).toBe(0)

    // 2) HTTP 503 на tools/list
    db.mcpIntegration.update.mockClear()
    db.mcpIntegration.findUnique.mockResolvedValue(makeIntegration())
    r1.spy.mockRestore()
    installFetchRouter({
      onToken: () => jsonResponse(tokenJson({ access_token: 'fresh-code-access-2', refresh_token: 'fresh-rt-2' })),
      mcp: {
        onToolsList: () => jsonResponse({ error: 'bad gateway' }, 503),
      },
    })
    const res2 = await completeUpstreamManualCode('int-1', 'att-1', 'code-503', ADMIN_EMAIL)
    expect(res2.ok).toBe(true)
    data = db.mcpIntegration.update.mock.calls[0][0].data
    expect(decryptSecret(data.accessTokenEnc)).toBe('fresh-code-access-2')
    expect(data.lastErrorCode).toBe('probe_unreachable')
  })

  it('code_pkce rejects with UPSTREAM_UNAUTHORIZED on real 401 and never overwrites old token (or fetches profile)', async () => {
    db.mcpOAuthAttempt.findFirst.mockResolvedValue(makeAttempt())
    db.mcpIntegration.findUnique.mockResolvedValue(
      makeIntegration({
        accessTokenEnc: encryptSecret('old-good-token-1234567890'),
        userInfoUrl: PROFILE_URL,
      }),
    )

    // Вариант A: 401 уже на initialize
    const rA = installFetchRouter({
      onToken: () => jsonResponse(tokenJson({ access_token: 'bad-new-token-111111111' })),
      mcp: {
        onPostBeforeState: () => jsonResponse({ error: 'unauthorized' }, 401, { 'WWW-Authenticate': 'OAuth' }),
      },
    })
    const resA = await completeUpstreamManualCode('int-1', 'att-1', 'code-a', ADMIN_EMAIL)
    expect(resA).toEqual({
      ok: false,
      code: 'UPSTREAM_UNAUTHORIZED',
      message: 'Внешний сервис не принял токен (401). Проверьте токен и права доступа.',
    })
    expect(db.mcpIntegration.update).not.toHaveBeenCalled()
    expect(rA.profileCalls.length).toBe(0)
    rA.spy.mockRestore()

    // Вариант B: initialize прошёл, но 401 на tools/list (например нет scope MCP)
    const rB = installFetchRouter({
      onToken: () => jsonResponse(tokenJson({ access_token: 'bad-new-token-222222222' })),
      mcp: {
        onToolsList: () => jsonResponse({ jsonrpc: '2.0', id: 1, error: { code: -32001, message: 'Unauthorized' } }, 401),
      },
    })
    const resB = await completeUpstreamManualCode('int-1', 'att-1', 'code-b', ADMIN_EMAIL)
    expect(resB.ok).toBe(false)
    if (!resB.ok) expect(resB.code).toBe('UPSTREAM_UNAUTHORIZED')
    expect(db.mcpIntegration.update).not.toHaveBeenCalled()
    expect(rB.profileCalls.length).toBe(0)
  })

  it('repeat code_pkce without refresh_token in response does NOT wipe old refreshTokenEnc', async () => {
    db.mcpOAuthAttempt.findFirst.mockResolvedValue(makeAttempt())
    const existing = makeIntegration({ refreshTokenEnc: encryptSecret('existing-refresh-keep-me') })
    db.mcpIntegration.findUnique.mockResolvedValue(existing)
    installFetchRouter({
      onToken: () =>
        jsonResponse({
          access_token: 'brand-new-access-only',
          token_type: 'bearer',
          expires_in: 3600,
        }),
    })

    const res = await completeUpstreamManualCode('int-1', 'att-1', 'second-grant-code', ADMIN_EMAIL)
    expect(res.ok).toBe(true)
    const data = db.mcpIntegration.update.mock.calls[0][0].data
    expect('refreshTokenEnc' in data).toBe(false)
    expect(decryptSecret(data.accessTokenEnc)).toBe('brand-new-access-only')
  })

  it('falls back from ClientSecretPost to ClientSecretBasic on invalid_client and succeeds', async () => {
    db.mcpOAuthAttempt.findFirst.mockResolvedValue(makeAttempt())
    db.mcpIntegration.findUnique.mockResolvedValue(
      makeIntegration({ oauthClientSecretEnc: encryptSecret('top-secret-cs') }),
    )
    const { tokenCalls } = installFetchRouter({
      onToken: (_url, _init, body, headers) => {
        if (!headers.authorization) {
          // client_secret_post отклонён сервером — даже с WWW-Authenticate, чтобы проверить снятие заголовка
          expect(body.get('client_secret')).toBe('top-secret-cs')
          return jsonResponse(
            { error: 'invalid_client', error_description: 'Basic required' },
            401,
            { 'WWW-Authenticate': 'Basic realm="oauth"' },
          )
        }
        if (headers.authorization.startsWith('Basic ')) {
          const decoded = Buffer.from(headers.authorization.slice('Basic '.length), 'base64').toString('utf8')
          const sep = decoded.indexOf(':')
          expect(decodeURIComponent(decoded.slice(0, sep))).toBe('client-123')
          expect(decodeURIComponent(decoded.slice(sep + 1))).toBe('top-secret-cs')
          expect(body.get('client_secret')).toBeNull()
          return jsonResponse(tokenJson({ access_token: 'basic-fallback-token-123' }))
        }
        return jsonResponse({ error: 'invalid_client' }, 400)
      },
    })

    const res = await completeUpstreamManualCode('int-1', 'att-1', 'code-for-basic', ADMIN_EMAIL)
    expect(res.ok).toBe(true)
    expect(tokenCalls.length).toBe(2)
    expect(tokenCalls[0].headers.authorization).toBeUndefined()
    expect(tokenCalls[1].headers.authorization?.startsWith('Basic ')).toBe(true)
    const data = db.mcpIntegration.update.mock.calls[0][0].data
    expect(decryptSecret(data.accessTokenEnc)).toBe('basic-fallback-token-123')
  })

  it('does NOT retry with Basic on invalid_grant', async () => {
    db.mcpOAuthAttempt.findFirst.mockResolvedValue(makeAttempt())
    db.mcpIntegration.findUnique.mockResolvedValue(
      makeIntegration({ oauthClientSecretEnc: encryptSecret('top-secret-cs') }),
    )
    const { tokenCalls } = installFetchRouter({
      onToken: () =>
        jsonResponse({ error: 'invalid_grant' }, 400, { 'WWW-Authenticate': 'Basic realm="oauth"' }),
    })

    const res = await completeUpstreamManualCode('int-1', 'att-1', 'bad-code', ADMIN_EMAIL)
    expect(res).toMatchObject({ ok: false, code: 'invalid_grant' })
    expect(tokenCalls.length).toBe(1)
    expect(tokenCalls[0].body.get('client_secret')).toBe('top-secret-cs')
    expect(db.mcpIntegration.update).not.toHaveBeenCalled()
  })

  it('integration with blank tokenUrl fails with MISSING_OAUTH_ENDPOINTS on exchange (no fallback endpoints)', async () => {
    db.mcpOAuthAttempt.findFirst.mockResolvedValue(makeAttempt())
    db.mcpIntegration.findUnique.mockResolvedValue(
      makeIntegration({ authorizeUrl: AUTHORIZE_URL, tokenUrl: '' }),
    )
    const { spy } = installFetchRouter({})
    const res = await completeUpstreamManualCode('int-1', 'att-1', 'some-code', ADMIN_EMAIL)
    expect(res).toMatchObject({ ok: false, code: 'MISSING_OAUTH_ENDPOINTS' })
    expect(spy).not.toHaveBeenCalled()
  })

  it('resets attempt consumedAt on pure network/transport failure before token response, keeps on 4xx', async () => {
    db.mcpOAuthAttempt.findFirst.mockResolvedValue(makeAttempt())
    db.mcpIntegration.findUnique.mockResolvedValue(makeIntegration())

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('fetch failed'))
    const res = await completeUpstreamManualCode('int-1', 'att-1', 'retryable-code', ADMIN_EMAIL)
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.code).toBe('TOKEN_ENDPOINT_TRANSPORT_ERROR')
      expect(res.message).toContain('попробуйте обменять тот же код ещё раз')
    }
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(db.mcpOAuthAttempt.updateMany).toHaveBeenLastCalledWith({
      where: { id: 'att-1' },
      data: { consumedAt: null },
    })

    // На 4xx OAuth ошибку попытка остаётся потреблённой (никакого сброса consumedAt в null)
    db.mcpOAuthAttempt.updateMany.mockClear()
    fetchSpy.mockReset()
    fetchSpy.mockResolvedValueOnce(jsonResponse({ error: 'invalid_grant' }, 400))
    const res2 = await completeUpstreamManualCode('int-1', 'att-1', 'bad-code', ADMIN_EMAIL)
    expect(res2).toMatchObject({ ok: false, code: 'invalid_grant' })
    const nullResets = db.mcpOAuthAttempt.updateMany.mock.calls.filter(
      ([arg]) => arg.data && arg.data.consumedAt === null,
    )
    expect(nullResets.length).toBe(0)
  })

  it('handles oversized token response (>512KB) safely without leaking body', async () => {
    db.mcpOAuthAttempt.findFirst.mockResolvedValue(makeAttempt())
    db.mcpIntegration.findUnique.mockResolvedValue(makeIntegration())
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('x'.repeat(600 * 1024), { status: 200, headers: { 'content-type': 'application/json' } }),
    )
    const res = await completeUpstreamManualCode('int-1', 'att-1', 'big-resp-code', ADMIN_EMAIL)
    expect(res).toMatchObject({ ok: false, code: 'TOKEN_RESPONSE_INVALID' })
    expect(db.mcpIntegration.update).not.toHaveBeenCalled()
  })

  it('works over real loopback HTTP token endpoint (allowInsecureRequests only loopback non-prod)', async () => {
    let serverBody = ''
    let serverMethod = ''
    const server: Server = createServer((req, res) => {
      let chunks = ''
      req.on('data', (c) => {
        chunks += c.toString('utf8')
      })
      req.on('end', () => {
        serverBody = chunks
        serverMethod = req.method || ''
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(tokenJson({ access_token: 'loopback-access-token-123' })))
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const port = (server.address() as AddressInfo).port
    const loopbackTokenUrl = `http://127.0.0.1:${port}/token`
    const loopbackAuthorizeUrl = `http://127.0.0.1:${port}/authorize`

    try {
      const attempt = makeAttempt()
      db.mcpOAuthAttempt.findFirst.mockResolvedValue(attempt)
      db.mcpIntegration.findUnique.mockResolvedValue(
        makeIntegration({
          tokenUrl: loopbackTokenUrl,
          authorizeUrl: loopbackAuthorizeUrl,
        }),
      )

      const realFetch = globalThis.fetch
      const mcp = createMcpMock({})
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = urlOf(input)
        if (url.startsWith(`http://127.0.0.1:${port}`)) {
          return realFetch(input, init)
        }
        const handled = await mcp.handle(input, init)
        if (handled) return handled
        throw new Error(`Unexpected external URL in loopback test: ${url}`)
      })

      const res = await completeUpstreamManualCode('int-1', 'att-1', 'loopback-code', ADMIN_EMAIL)
      expect(res.ok).toBe(true)
      expect(serverMethod).toBe('POST')
      const params = new URLSearchParams(serverBody)
      expect(params.get('grant_type')).toBe('authorization_code')
      expect(params.get('code')).toBe('loopback-code')
      expect(params.get('redirect_uri')).toBe(attempt.redirectUri)
      expect(params.get('code_verifier')).toBe(decryptSecret(attempt.codeVerifierEnc))

      const saved = db.mcpIntegration.update.mock.calls[0][0].data
      expect(decryptSecret(saved.accessTokenEnc)).toBe('loopback-access-token-123')
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('finds latest active verification_code attempt when attemptId omitted; rejects consumed & no-attempt cases', async () => {
    const attempt = makeAttempt({ id: 'latest-att' })
    db.mcpOAuthAttempt.findFirst.mockResolvedValueOnce(attempt)
    db.mcpIntegration.findUnique.mockResolvedValue(makeIntegration())
    installFetchRouter({ mcp: { format: 'sse' } })

    const okRes = await completeUpstreamManualCode('int-1', undefined, 'manual-code-1', ADMIN_EMAIL)
    expect(okRes.ok).toBe(true)
    const findArgs = db.mcpOAuthAttempt.findFirst.mock.calls[0][0]
    expect(findArgs.where).toMatchObject({
      integrationId: 'int-1',
      flowMode: 'verification_code',
      createdByEmail: ADMIN_EMAIL,
      consumedAt: null,
    })
    expect(findArgs.orderBy).toEqual({ createdAt: 'desc' })

    db.mcpOAuthAttempt.findFirst.mockResolvedValueOnce(null)
    const noneRes = await completeUpstreamManualCode('int-1', null, 'code-x', ADMIN_EMAIL)
    expect(noneRes).toMatchObject({ ok: false, code: 'NO_ACTIVE_ATTEMPT' })

    db.mcpOAuthAttempt.findFirst.mockResolvedValueOnce(makeAttempt({ consumedAt: new Date() }))
    const consumedRes = await completeUpstreamManualCode('int-1', 'att-1', 'code-x', ADMIN_EMAIL)
    expect(consumedRes).toMatchObject({ ok: false, code: 'ATTEMPT_CONSUMED' })

    db.mcpOAuthAttempt.findFirst.mockResolvedValueOnce(makeAttempt())
    db.mcpOAuthAttempt.updateMany.mockResolvedValueOnce({ count: 0 })
    const raceRes = await completeUpstreamManualCode('int-1', 'att-1', 'code-x', ADMIN_EMAIL)
    expect(raceRes).toMatchObject({ ok: false, code: 'ATTEMPT_CONSUMED' })
  })

  it('maps invalid_client (no client_secret) to helpful universal client_secret message', async () => {
    db.mcpOAuthAttempt.findFirst.mockResolvedValue(makeAttempt())
    db.mcpIntegration.findUnique.mockResolvedValue(makeIntegration({ oauthClientSecretEnc: null }))
    const { tokenCalls } = installFetchRouter({
      onToken: () => jsonResponse({ error: 'invalid_client' }, 401, { 'WWW-Authenticate': 'Basic' }),
    })
    const res = await completeUpstreamManualCode('int-1', 'att-1', 'code-1', ADMIN_EMAIL)
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.code).toBe('invalid_client')
      expect(res.message).toContain('client_secret')
      expect(res.message).toContain('Вставьте готовый OAuth-токен')
    }
    expect(tokenCalls.length).toBe(1)
  })

  it('rejects an attempt belonging to another user and rejects blank code without HTTP', async () => {
    db.mcpOAuthAttempt.findFirst.mockResolvedValue(makeAttempt({ createdByEmail: 'other@example.com' }))
    const res = await completeUpstreamManualCode('int-1', 'att-1', 'code-x', ADMIN_EMAIL)
    expect(res.ok).toBe(false)
    expect(db.mcpOAuthAttempt.updateMany).not.toHaveBeenCalled()

    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const blank = await completeUpstreamManualCode('int-1', 'att-1', '   ', ADMIN_EMAIL)
    expect(blank).toMatchObject({ ok: false, code: 'MISSING_CODE' })
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})

describe('userInfoUrl optional profile', () => {
  it('calls userInfoUrl with GET, scheme-aware Authorization (Bearer / OAuth) and stores first matching label', async () => {
    // Bearer: { email, sub } -> email (login отсутствует)
    db.mcpIntegration.findUnique.mockResolvedValue(
      makeIntegration({ userInfoUrl: PROFILE_URL, upstreamAuthScheme: 'Bearer' }),
    )
    const r1 = installFetchRouter({
      onProfile: () => jsonResponse({ email: 'user@example.com', sub: '123' }),
    })
    const res1 = await saveManualUpstreamToken('int-1', 'bearer-access-token-123456', ADMIN_EMAIL)
    expect(res1).toEqual({ ok: true, subjectLogin: 'user@example.com' })
    expect(r1.profileCalls.length).toBe(1)
    expect(r1.profileCalls[0].method).toBe('GET')
    expect(r1.profileCalls[0].init?.redirect).toBe('error')
    expect(r1.profileCalls[0].headers.authorization).toBe('Bearer bearer-access-token-123456')
    expect(r1.profileCalls[0].headers.accept).toBe('application/json')
    expect(db.mcpIntegration.update.mock.calls[0][0].data.subjectLogin).toBe('user@example.com')
    r1.spy.mockRestore()
    db.mcpIntegration.update.mockClear()

    // OAuth: login приоритетнее email
    db.mcpIntegration.findUnique.mockResolvedValue(
      makeIntegration({ userInfoUrl: PROFILE_URL, upstreamAuthScheme: 'OAuth' }),
    )
    const r2 = installFetchRouter({
      onProfile: () => jsonResponse({ login: 'oauth_login', email: 'user@example.com' }),
    })
    const res2 = await saveManualUpstreamToken('int-1', 'oauth-access-token-1234567', ADMIN_EMAIL)
    expect(res2).toEqual({ ok: true, subjectLogin: 'oauth_login' })
    expect(r2.profileCalls.length).toBe(1)
    expect(r2.profileCalls[0].headers.authorization).toBe('OAuth oauth-access-token-1234567')
  })

  it('extracts label in exact priority order and converts numeric id, strips control chars and caps length at 200', async () => {
    db.mcpIntegration.findUnique.mockResolvedValue(makeIntegration({ userInfoUrl: PROFILE_URL }))
    let profilePayload: Record<string, unknown> = {}
    installFetchRouter({
      onProfile: () => jsonResponse(profilePayload),
    })

    const cases: Array<{ payload: Record<string, unknown>; expected: string | null }> = [
      {
        payload: {
          login: 'L',
          email: 'E',
          default_email: 'D',
          preferred_username: 'P',
          name: 'N',
          sub: 'S',
          id: 'I',
        },
        expected: 'L',
      },
      {
        payload: { login: '', email: 'E', default_email: 'D', preferred_username: 'P', name: 'N', sub: 'S', id: 'I' },
        expected: 'E',
      },
      { payload: { default_email: 'D', preferred_username: 'P', name: 'N', sub: 'S', id: 'I' }, expected: 'D' },
      { payload: { preferred_username: 'P', name: 'N', sub: 'S', id: 'I' }, expected: 'P' },
      { payload: { name: 'N', sub: 'S', id: 'I' }, expected: 'N' },
      { payload: { sub: 'S', id: 'I' }, expected: 'S' },
      { payload: { id: 987654321 }, expected: '987654321' },
      { payload: { login: '  \u0000user\u001f\nname  ' }, expected: 'username' },
      { payload: { login: '   ' }, expected: null },
      { payload: {}, expected: null },
    ]

    for (const c of cases) {
      profilePayload = c.payload
      db.mcpIntegration.update.mockClear()
      const res = await saveManualUpstreamToken('int-1', 'profile-case-token-123456', ADMIN_EMAIL)
      expect(res).toEqual({ ok: true, subjectLogin: c.expected })
      expect(db.mcpIntegration.update.mock.calls[0][0].data.subjectLogin).toBe(c.expected)
    }

    profilePayload = { login: 'a'.repeat(250) }
    db.mcpIntegration.update.mockClear()
    const longRes = await saveManualUpstreamToken('int-1', 'profile-case-token-123456', ADMIN_EMAIL)
    expect(longRes).toEqual({ ok: true, subjectLogin: 'a'.repeat(200) })
  })

  it('never sends Authorization header to userInfoUrl when upstreamAuthScheme is None', async () => {
    db.mcpIntegration.findUnique.mockResolvedValue(
      makeIntegration({ userInfoUrl: PROFILE_URL, upstreamAuthScheme: 'None' }),
    )
    const { profileCalls } = installFetchRouter({
      onProfile: () => jsonResponse({ name: 'public-user' }),
    })
    const res = await saveManualUpstreamToken('int-1', 'some-access-token-123456', ADMIN_EMAIL, {
      skipToolCheck: true,
    })
    expect(res).toEqual({ ok: true, subjectLogin: 'public-user' })
    expect(profileCalls.length).toBe(1)
    expect(profileCalls[0].headers.authorization).toBeUndefined()
  })

  it('profile HTTP 401, HTTP 500, invalid JSON or oversized body NEVER blocks token saving (subjectLogin = null)', async () => {
    db.mcpIntegration.findUnique.mockResolvedValue(makeIntegration({ userInfoUrl: PROFILE_URL }))
    db.mcpOAuthAttempt.findFirst.mockResolvedValue(makeAttempt())
    let nextProfileResponse: () => Response = () => jsonResponse({ error: 'unauthorized' }, 401)
    installFetchRouter({
      mcp: { format: 'sse', toolNames: ['t1', 't2', 't3'] },
      onProfile: () => nextProfileResponse(),
    })

    const responders: Array<() => Response> = [
      () => jsonResponse({ error: 'unauthorized' }, 401),
      () => jsonResponse({ error: 'server exploded' }, 500),
      () => new Response('this is not json {', { status: 200, headers: { 'content-type': 'application/json' } }),
      () => new Response('x'.repeat(300 * 1024), { status: 200 }),
      () => jsonResponse([1, 2, 3]),
    ]

    for (const responder of responders) {
      nextProfileResponse = responder
      db.mcpIntegration.update.mockClear()
      const res = await completeUpstreamManualCode('int-1', 'att-1', 'code-prof-fail', ADMIN_EMAIL)
      expect(res.ok).toBe(true)
      const data = db.mcpIntegration.update.mock.calls[0][0].data
      expect(data.subjectLogin).toBeNull()
      expect(data.credentialStatus).toBe('active')
      expect(decryptSecret(data.accessTokenEnc)).toBe('at-token-abcdef123456')
    }
  })

  it('blocks userInfoUrl pointing to metadata IP (169.254.169.254) via assertUrlAllowed without calling fetch, still saves token', async () => {
    const metadataProfileUrl = 'http://169.254.169.254/latest/meta-data/iam'
    db.mcpIntegration.findUnique.mockResolvedValue(
      makeIntegration({ userInfoUrl: metadataProfileUrl, subjectLogin: 'old-login' }),
    )
    const { spy } = installFetchRouter({})

    const res = await saveManualUpstreamToken('int-1', 'metadata-ssrf-token-123456', ADMIN_EMAIL, {
      skipToolCheck: true,
    })
    expect(res).toEqual({ ok: true, subjectLogin: null })
    expect(ssrfMock.assertUrlAllowed).toHaveBeenCalledWith(metadataProfileUrl, { allowPrivate: false })
    expect(spy).not.toHaveBeenCalled()
    expect(db.mcpIntegration.update).toHaveBeenCalledTimes(1)
    expect(db.mcpIntegration.update.mock.calls[0][0].data.subjectLogin).toBeNull()
  })

  it('empty userInfoUrl makes zero profile HTTP calls and resets stale subjectLogin to null on full token save', async () => {
    db.mcpIntegration.findUnique.mockResolvedValue(
      makeIntegration({ userInfoUrl: '   ', subjectLogin: 'previous-login' }),
    )
    const { spy, profileCalls } = installFetchRouter({})
    const res = await saveManualUpstreamToken('int-1', 'clean-no-profile-token-123', ADMIN_EMAIL, {
      skipToolCheck: true,
    })
    expect(res).toEqual({ ok: true, subjectLogin: null })
    expect(profileCalls.length).toBe(0)
    expect(spy).not.toHaveBeenCalled()
    expect(db.mcpIntegration.update.mock.calls[0][0].data.subjectLogin).toBeNull()
  })
})

describe('completeUpstreamCallback', () => {
  it('exchanges valid callback code and returns integrationId', async () => {
    const state = 'cb-state-abcdef'
    const attempt = makeAttempt({
      id: 'cb-att',
      flowMode: 'callback',
      redirectUri: CALLBACK_URL,
      stateHash: sha256Hex(state),
    })
    db.mcpOAuthAttempt.findUnique.mockResolvedValue(attempt)
    db.mcpIntegration.findUnique.mockResolvedValue(makeIntegration())

    const { tokenCalls } = installFetchRouter({})
    const res = await completeUpstreamCallback(state, 'callback-code-99', null, ADMIN_EMAIL)
    expect(res).toEqual({ ok: true, integrationId: 'int-1' })
    expect(db.mcpOAuthAttempt.findUnique).toHaveBeenCalledWith({ where: { stateHash: sha256Hex(state) } })
    expect(tokenCalls[0].body.get('redirect_uri')).toBe(CALLBACK_URL)
    expect(tokenCalls[0].body.get('code')).toBe('callback-code-99')
  })

  it('rejects wrong sessionEmail, expired state and unknown state', async () => {
    db.mcpOAuthAttempt.findUnique.mockResolvedValueOnce(makeAttempt({ createdByEmail: 'attacker@example.com' }))
    const wrongUser = await completeUpstreamCallback('plain-state-123', 'code', null, ADMIN_EMAIL)
    expect(wrongUser.ok).toBe(false)
    if (!wrongUser.ok) expect(wrongUser.code).toBe('SESSION_MISMATCH')

    db.mcpOAuthAttempt.findUnique.mockResolvedValueOnce(
      makeAttempt({ expiresAt: new Date(Date.now() - 1000) }),
    )
    const expired = await completeUpstreamCallback('plain-state-123', 'code', null, ADMIN_EMAIL)
    expect(expired.ok).toBe(false)
    if (!expired.ok) expect(expired.code).toBe('ATTEMPT_EXPIRED')

    db.mcpOAuthAttempt.findUnique.mockResolvedValueOnce(null)
    const unknown = await completeUpstreamCallback('wrong-state', 'code', null, ADMIN_EMAIL)
    expect(unknown.ok).toBe(false)
    if (!unknown.ok) expect(unknown.integrationId).toBeUndefined()
  })

  it('handles oauthError gracefully and consumes attempt', async () => {
    const attempt = makeAttempt({ integrationId: 'int-example-2' })
    db.mcpOAuthAttempt.findUnique.mockResolvedValue(attempt)
    const fetchSpy = vi.spyOn(globalThis, 'fetch')

    const res = await completeUpstreamCallback('plain-state-123', null, 'access_denied', ADMIN_EMAIL)
    expect(res).toEqual({
      ok: false,
      code: 'access_denied',
      message: 'Вход в OAuth отклонён или отменён внешним сервисом.',
      integrationId: 'int-example-2',
    })
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('resets consumption on callback network failure before response', async () => {
    db.mcpOAuthAttempt.findUnique.mockResolvedValue(makeAttempt())
    db.mcpIntegration.findUnique.mockResolvedValue(makeIntegration())
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new TypeError('socket hang up'))

    const res = await completeUpstreamCallback('plain-state-123', 'cb-code', null, ADMIN_EMAIL)
    expect(res).toMatchObject({ ok: false, code: 'TOKEN_ENDPOINT_TRANSPORT_ERROR', integrationId: 'int-1' })
    expect(db.mcpOAuthAttempt.updateMany).toHaveBeenLastCalledWith({
      where: { id: 'att-1' },
      data: { consumedAt: null },
    })
  })
})

describe('saveManualUpstreamToken', () => {
  it('strips prefixes, clears old refresh token when refreshToken omitted, saves profile login, probes via SDK', async () => {
    db.mcpIntegration.findUnique.mockResolvedValue(
      makeIntegration({
        refreshTokenEnc: encryptSecret('old-refresh-token-should-be-cleared'),
        tokenExpiresAt: new Date(Date.now() + 999999),
        subjectLogin: 'previous-login',
        userInfoUrl: PROFILE_URL,
      }),
    )
    const rawToken = 'manual_token_abcdefghijklmnop'
    const { mcp, profileCalls } = installFetchRouter({
      onProfile: () => jsonResponse({ login: 'manual_user', id: '9001' }),
    })

    const res = await saveManualUpstreamToken('int-1', `  Authorization: OAuth   ${rawToken}  `, ADMIN_EMAIL)
    expect(res).toEqual({ ok: true, subjectLogin: 'manual_user' })
    expect(mcp.stats.toolsListCalls).toBe(1)
    expect(mcp.toolsAuthHeaders).toEqual([`OAuth ${rawToken}`])
    expect(profileCalls[0].headers.authorization).toBe(`OAuth ${rawToken}`)

    const data = db.mcpIntegration.update.mock.calls[0][0].data
    expect(decryptSecret(data.accessTokenEnc)).toBe(rawToken)
    expect(data.refreshTokenEnc).toBeNull()
    expect(data.tokenExpiresAt).toBeNull()
    expect(data.upstreamMode).toBe('manual_token')
    expect(data.credentialStatus).toBe('active')
    expect(data.subjectLogin).toBe('manual_user')
    expect(data.subjectId).toBeNull()
  })

  it('checks Authorization header on MCP tools/list (scheme-aware)', async () => {
    db.mcpIntegration.findUnique.mockResolvedValue(makeIntegration({ upstreamAuthScheme: 'Bearer' }))
    const token = 'abcdefghijklmnop123456'
    const { mcp } = installFetchRouter({
      mcp: {
        onToolsList: ({ headers }) => {
          expect(headers.authorization).toBe(`Bearer ${token}`)
          return jsonResponse({ jsonrpc: '2.0', id: 1, result: toolsResult(['x']) })
        },
      },
    })
    const res = await saveManualUpstreamToken('int-1', token, ADMIN_EMAIL)
    expect(res.ok).toBe(true)
    expect(mcp.toolsAuthHeaders).toEqual([`Bearer ${token}`])
  })

  it('accepts Bearer prefix and keeps tokenExpiresAt null for manual tokens', async () => {
    db.mcpIntegration.findUnique.mockResolvedValue(makeIntegration())
    installFetchRouter()
    const res = await saveManualUpstreamToken('int-1', 'Bearer abcdefghijklmnop123456', ADMIN_EMAIL)
    expect(res).toEqual({ ok: true, subjectLogin: null })
    const data = db.mcpIntegration.update.mock.calls[0][0].data
    expect(decryptSecret(data.accessTokenEnc)).toBe('abcdefghijklmnop123456')
    expect(data.tokenExpiresAt).toBeNull()
  })

  it('rejects tokens with spaces or invalid length before making any HTTP call', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    for (const bad of ['short', 'abc defghijklmnop12345', '', 'x'.repeat(2049)]) {
      const res = await saveManualUpstreamToken('int-1', bad, ADMIN_EMAIL)
      expect(res).toMatchObject({ ok: false, code: 'INVALID_TOKEN_FORMAT' })
    }
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(db.mcpIntegration.update).not.toHaveBeenCalled()
  })

  it('skipToolCheck skips probe COMPLETELY (even if upstream would return 401/5xx)', async () => {
    db.mcpIntegration.findUnique.mockResolvedValue(
      makeIntegration({ authorizeUrl: 'https://auth.example.com/a', tokenUrl: 'https://auth.example.com/t' }),
    )
    const { spy, mcp } = installFetchRouter({
      mcp: {
        onPostBeforeState: () => jsonResponse({ error: 'unauthorized' }, 401),
      },
    })
    const res = await saveManualUpstreamToken('int-1', 'abcdefghijklmnop123456', ADMIN_EMAIL, {
      skipToolCheck: true,
    })
    expect(res).toEqual({ ok: true, subjectLogin: null })
    expect(mcp.stats.initializeCalls).toBe(0)
    expect(mcp.stats.toolsListCalls).toBe(0)
    expect(spy).not.toHaveBeenCalled()
    expect(db.mcpIntegration.update).toHaveBeenCalledTimes(1)
    expect(db.mcpIntegration.update.mock.calls[0][0].data.refreshTokenEnc).toBeNull()
  })

  it('manual_token without skipToolCheck fails with UPSTREAM_PROBE_FAILED on unreachable probe, saves with skipToolCheck', async () => {
    db.mcpIntegration.findUnique.mockResolvedValue(makeIntegration())
    installFetchRouter({
      mcp: {
        onToolsList: () => jsonResponse({ error: 'down' }, 502),
      },
    })
    const fail = await saveManualUpstreamToken('int-1', 'abcdefghijklmnop123456', ADMIN_EMAIL)
    expect(fail.ok).toBe(false)
    if (!fail.ok) {
      expect(fail.code).toBe('UPSTREAM_PROBE_FAILED')
      expect(fail.message).toContain('Пропустить проверку')
    }
    expect(db.mcpIntegration.update).not.toHaveBeenCalled()

    const ok = await saveManualUpstreamToken('int-1', 'abcdefghijklmnop123456', ADMIN_EMAIL, {
      skipToolCheck: true,
    })
    expect(ok.ok).toBe(true)
    expect(db.mcpIntegration.update).toHaveBeenCalledTimes(1)
  })

  it('manual_token 401 probe rejects with UPSTREAM_UNAUTHORIZED without skip bypass on probe', async () => {
    db.mcpIntegration.findUnique.mockResolvedValue(makeIntegration())
    installFetchRouter({
      mcp: {
        onPostBeforeState: () => jsonResponse({ error: 'unauthorized' }, 401),
      },
    })
    const res = await saveManualUpstreamToken('int-1', 'abcdefghijklmnop123456', ADMIN_EMAIL)
    expect(res).toEqual({
      ok: false,
      code: 'UPSTREAM_UNAUTHORIZED',
      message: 'Внешний сервис не принял токен (401). Проверьте токен и права доступа.',
    })
    expect(db.mcpIntegration.update).not.toHaveBeenCalled()
  })

  it('enforces SSRF assertUrlAllowed before probing (blocks manual token on SSRF failure)', async () => {
    db.mcpIntegration.findUnique.mockResolvedValue(
      makeIntegration({ upstreamUrl: 'http://169.254.169.254/mcp' }),
    )
    const ssrfError = new SsrfBlockedError('Link-local metadata IP blocked')
    ssrfMock.assertUrlAllowed.mockRejectedValueOnce(ssrfError)

    const { spy } = installFetchRouter({})
    const res = await saveManualUpstreamToken('int-1', 'abcdefghijklmnop123456', ADMIN_EMAIL)
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.code).toBe('UPSTREAM_PROBE_FAILED')
    expect(ssrfMock.assertUrlAllowed).toHaveBeenCalledWith('http://169.254.169.254/mcp', { allowPrivate: false })
    expect(spy).not.toHaveBeenCalled()
    expect(db.mcpIntegration.update).not.toHaveBeenCalled()
  })

  it('validates optional refreshToken format before any HTTP or DB write', async () => {
    db.mcpIntegration.findUnique.mockResolvedValue(makeIntegration())
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    for (const badRefresh of ['short', 'has spaces in refresh token', 'x'.repeat(2049)]) {
      const res = await saveManualUpstreamToken('int-1', 'valid-access-token-123456', ADMIN_EMAIL, {
        refreshToken: badRefresh,
      })
      expect(res).toEqual({
        ok: false,
        code: 'INVALID_TOKEN_FORMAT',
        message: 'Refresh token должен быть одной строкой без пробелов (или оставьте поле пустым).',
      })
    }
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(db.mcpIntegration.findUnique).not.toHaveBeenCalled()
    expect(db.mcpIntegration.update).not.toHaveBeenCalled()
  })

  it('saves manual access+refresh pair encrypted, then forceRefresh exchanges refresh_token even with tokenExpiresAt === null', async () => {
    let row = makeIntegration({
      id: 'int-manual-pair',
      upstreamAuthScheme: 'Bearer',
      upstreamMode: 'manual_token',
      subjectLogin: 'pair-owner',
    })

    db.mcpIntegration.findUnique.mockImplementation(async () => ({ ...row }))
    db.mcpIntegration.update.mockImplementation(async ({ data }) => {
      row = {
        ...row,
        accessTokenEnc: (data.accessTokenEnc as string) ?? row.accessTokenEnc,
        refreshTokenEnc: 'refreshTokenEnc' in data ? (data.refreshTokenEnc as string | null) : row.refreshTokenEnc,
        tokenExpiresAt: 'tokenExpiresAt' in data ? (data.tokenExpiresAt as Date | null) : row.tokenExpiresAt,
        tokenScopes: (data.tokenScopes as string) ?? row.tokenScopes,
        upstreamMode: (data.upstreamMode as string) ?? row.upstreamMode,
        subjectLogin: 'subjectLogin' in data ? (data.subjectLogin as string | null) : row.subjectLogin,
        credentialStatus: (data.credentialStatus as string) ?? row.credentialStatus,
        credentialsVersion: row.credentialsVersion + 1,
      }
      return { ...row }
    })
    db.mcpIntegration.updateMany.mockImplementation(async ({ where, data }) => {
      if (where.id !== row.id || where.credentialsVersion !== row.credentialsVersion) return { count: 0 }
      row = {
        ...row,
        accessTokenEnc: (data.accessTokenEnc as string) ?? row.accessTokenEnc,
        refreshTokenEnc: 'refreshTokenEnc' in data ? (data.refreshTokenEnc as string | null) : row.refreshTokenEnc,
        tokenExpiresAt: 'tokenExpiresAt' in data ? (data.tokenExpiresAt as Date | null) : row.tokenExpiresAt,
        credentialStatus: (data.credentialStatus as string) ?? row.credentialStatus,
        credentialsVersion: row.credentialsVersion + 1,
      }
      return { count: 1 }
    })

    const access1 = 'manual-access-token-first-123456'
    const refresh1 = 'manual-refresh-token-first-123456'
    const saveRes = await saveManualUpstreamToken('int-manual-pair', access1, ADMIN_EMAIL, {
      skipToolCheck: true,
      refreshToken: `  ${refresh1}  `,
    })
    expect(saveRes).toEqual({ ok: true, subjectLogin: null })
    expect(row.refreshTokenEnc).toBeTruthy()
    expect(decryptSecret(row.refreshTokenEnc as string)).toBe(refresh1)
    expect(row.tokenExpiresAt).toBeNull()
    expect(row.upstreamMode).toBe('manual_token')

    // Теперь имитируем ответ token endpoint на grant_type=refresh_token
    const refreshCalls: URLSearchParams[] = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      expect(urlOf(input)).toBe(TOKEN_URL)
      const body = init?.body as URLSearchParams
      refreshCalls.push(body)
      return jsonResponse(
        tokenJson({
          access_token: 'manual-access-token-second-654321',
          refresh_token: 'manual-refresh-token-rotated-654321',
          expires_in: 3600,
        }),
      )
    })

    // tokenExpiresAt === null, но forceRefresh: true ОБЯЗАН обновить токен по refreshTokenEnc независимо от upstreamMode!
    row.subjectLogin = 'pair-owner' // уже сохранённая в БД подпись профиля — refresh не должен её трогать
    const tokenRes = await getValidUpstreamToken('int-manual-pair', { forceRefresh: true })
    expect(tokenRes).toEqual({ ok: true, accessToken: 'manual-access-token-second-654321' })
    expect(refreshCalls.length).toBe(1)
    expect(refreshCalls[0].get('grant_type')).toBe('refresh_token')
    expect(refreshCalls[0].get('refresh_token')).toBe(refresh1)
    expect(decryptSecret(row.accessTokenEnc as string)).toBe('manual-access-token-second-654321')
    expect(decryptSecret(row.refreshTokenEnc as string)).toBe('manual-refresh-token-rotated-654321')
    expect(row.subjectLogin).toBe('pair-owner')
  })

  it('manual_token WITH refreshTokenEnc auto-refreshes on approaching expiry (without forceRefresh)', async () => {
    const id = 'int-manual-autoref'
    db.mcpIntegration.findUnique.mockResolvedValue(
      makeIntegration({
        id,
        upstreamMode: 'manual_token',
        accessTokenEnc: encryptSecret('expiring-manual-access'),
        refreshTokenEnc: encryptSecret('manual-auto-refresh-token'),
        tokenExpiresAt: new Date(Date.now() + 60_000),
        subjectLogin: 'preserved-profile',
      }),
    )
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(jsonResponse(tokenJson({ access_token: 'auto-refreshed-manual-access' })))

    const res = await getValidUpstreamToken(id)
    expect(res).toEqual({ ok: true, accessToken: 'auto-refreshed-manual-access' })
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    const body = fetchSpy.mock.calls[0][1]?.body as URLSearchParams
    expect(body.get('grant_type')).toBe('refresh_token')
    expect(body.get('refresh_token')).toBe('manual-auto-refresh-token')
    // При авто-refresh subjectLogin не перезаписывается
    expect('subjectLogin' in db.mcpIntegration.updateMany.mock.calls[0][0].data).toBe(false)
  })

  it('saving manual token WITHOUT refreshToken (or blank) wipes old refreshTokenEnc so later forceRefresh does not refresh', async () => {
    const id = 'int-manual-wipe-rt'
    let currentRefresh: string | null = encryptSecret('previous-stored-refresh')
    db.mcpIntegration.findUnique.mockImplementation(async () =>
      makeIntegration({
        id,
        upstreamMode: 'manual_token',
        accessTokenEnc: encryptSecret('current-manual-access'),
        refreshTokenEnc: currentRefresh,
        tokenExpiresAt: null,
      }),
    )
    db.mcpIntegration.update.mockImplementation(async ({ data }) => {
      if ('refreshTokenEnc' in data) currentRefresh = data.refreshTokenEnc as string | null
      return {}
    })

    const saveBlank = await saveManualUpstreamToken(id, 'new-clean-access-token-12345', ADMIN_EMAIL, {
      skipToolCheck: true,
      refreshToken: '   ',
    })
    expect(saveBlank.ok).toBe(true)
    expect(currentRefresh).toBeNull()
    expect(db.mcpIntegration.update.mock.calls[0][0].data.refreshTokenEnc).toBeNull()

    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const forced = await getValidUpstreamToken(id, { forceRefresh: true })
    expect(forced).toEqual({ ok: true, accessToken: 'current-manual-access' })
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})

describe('real stateful SSE MCP server probe (SDK Client end-to-end, no SSE EOF wait)', () => {
  it('probe runs initialize -> notifications/initialized -> tools/list over SSE and closes cleanly', async () => {
    const sessionStates = new Map<string, boolean>()
    let sessionCounter = 0
    const methodsSeen: string[] = []
    let unauthorizedToolsWithoutSession = 0
    const openResponses = new Set<ServerResponse>()
    const sockets = new Set<Socket>()
    let sseToolsSent = 0

    const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
      openResponses.add(res)
      res.on('close', () => openResponses.delete(res))
      res.on('finish', () => openResponses.delete(res))

      if (req.method === 'GET') {
        res.writeHead(405)
        res.end()
        return
      }
      if (req.method !== 'POST') {
        res.writeHead(405)
        res.end()
        return
      }

      let raw = ''
      req.on('data', (chunk) => {
        raw += chunk.toString('utf8')
      })
      req.on('end', () => {
        const msg = JSON.parse(raw || '{}') as { method?: string; id?: number | string; params?: { protocolVersion?: string } }
        methodsSeen.push(String(msg.method))

        if (msg.method === 'initialize') {
          const sid = `real-sess-${++sessionCounter}`
          sessionStates.set(sid, false)
          res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': sid })
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: msg.params?.protocolVersion || '2025-06-18',
                capabilities: { tools: {} },
                serverInfo: { name: 'real-stateful-sse', version: '1.0.0' },
              },
            }),
          )
          return
        }

        const sidHeader = String(req.headers['mcp-session-id'] || '')
        if (msg.method === 'notifications/initialized') {
          if (sessionStates.has(sidHeader)) sessionStates.set(sidHeader, true)
          res.writeHead(202)
          res.end()
          return
        }

        if (msg.method === 'tools/list') {
          if (!sessionStates.get(sidHeader)) {
            unauthorizedToolsWithoutSession += 1
            res.writeHead(400, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Server not initialized' } }))
            return
          }
          sseToolsSent += 1
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
          res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'docs.list_folders', inputSchema: { type: 'object' } }, { name: 'docs.read_item', inputSchema: { type: 'object' } }] } })}\n\n`)
          // Намеренно НЕ закрываем SSE поток (нет EOF)! Проба должна получить ответ и закрыть клиента, не дожидаясь 15 с.
          const keepalive = setInterval(() => {
            try {
              res.write(': keepalive\n\n')
            } catch {
              clearInterval(keepalive)
            }
          }, 50)
          res.on('close', () => clearInterval(keepalive))
          return
        }

        res.writeHead(202)
        res.end()
      })
    })

    server.on('connection', (socket) => {
      sockets.add(socket)
      socket.on('close', () => sockets.delete(socket))
    })

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const port = (server.address() as AddressInfo).port
    const upstreamUrl = `http://127.0.0.1:${port}/mcp`

    try {
      db.mcpIntegration.findUnique.mockResolvedValue(
        makeIntegration({
          upstreamUrl,
          allowPrivateUpstream: false,
          upstreamAuthScheme: 'OAuth',
        }),
      )

      const realFetch = globalThis.fetch
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = urlOf(input)
        if (url.startsWith(`http://127.0.0.1:${port}`)) return realFetch(input, init)
        throw new Error(`Forbidden external request in stateful probe test: ${url}`)
      })

      const token = 'stateful-sse-token-abcdefghijkl'
      const startMs = Date.now()
      const res = await saveManualUpstreamToken('int-1', token, ADMIN_EMAIL)
      const elapsedMs = Date.now() - startMs

      expect(res).toEqual({ ok: true, subjectLogin: null })
      expect(elapsedMs).toBeLessThan(5000) // не ждали 15-секундный EOF SSE!
      expect(methodsSeen).toEqual(['initialize', 'notifications/initialized', 'tools/list'])
      expect(unauthorizedToolsWithoutSession).toBe(0)
      expect(sseToolsSent).toBe(1)
      expect(ssrfMock.realAssertUrlAllowed).toBeTruthy()
      // Реальный assertUrlAllowed вызывался через наш дефолтный делегат для loopback:
      expect(ssrfMock.assertUrlAllowed).toHaveBeenCalledWith(upstreamUrl, { allowPrivate: false })
      expect(db.mcpIntegration.update).toHaveBeenCalledTimes(1)
      expect(decryptSecret(db.mcpIntegration.update.mock.calls[0][0].data.accessTokenEnc)).toBe(token)
    } finally {
      for (const res of openResponses) res.destroy()
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})

describe('getValidUpstreamToken & refresh', () => {
  it('returns disconnected when no accessTokenEnc (or empty string for scheme None)', async () => {
    db.mcpIntegration.findUnique.mockResolvedValueOnce(makeIntegration({ accessTokenEnc: null }))
    const res = await getValidUpstreamToken('int-1')
    expect(res).toMatchObject({ ok: false, status: 'disconnected', code: 'UPSTREAM_DISCONNECTED' })

    db.mcpIntegration.findUnique.mockResolvedValueOnce(
      makeIntegration({ accessTokenEnc: null, upstreamAuthScheme: 'None' }),
    )
    const noneRes = await getValidUpstreamToken('int-none')
    expect(noneRes).toEqual({ ok: true, accessToken: '' })
  })

  it('marks reauth_required on SecretDecryptError via conditional updateMany (version-guarded)', async () => {
    db.mcpIntegration.findUnique.mockResolvedValue(
      makeIntegration({
        id: 'int-decrypt',
        accessTokenEnc: encryptSecret('some-secret-token-value'),
        credentialsVersion: 12,
      }),
    )
    // Меняем NEXTAUTH_SECRET (MCP_SECRETS_KEY не задан) — ключ вывода меняется, расшифровка падает.
    process.env.NEXTAUTH_SECRET = 'different-nextauth-secret-value-for-decrypt-test-32'

    const res = await getValidUpstreamToken('int-decrypt')
    expect(res).toMatchObject({ ok: false, status: 'reauth_required', code: 'SECRET_DECRYPT_FAILED' })
    expect(db.mcpIntegration.update).not.toHaveBeenCalled()
    expect(db.mcpIntegration.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'int-decrypt', credentialsVersion: 12 },
        data: expect.objectContaining({ credentialStatus: 'reauth_required' }),
      }),
    )
  })

  it('returns token as-is when not near expiry and refresh not forced (no fast-path caching)', async () => {
    db.mcpIntegration.findUnique.mockResolvedValue(
      makeIntegration({
        accessTokenEnc: encryptSecret('valid-access-token-123'),
        refreshTokenEnc: encryptSecret('refresh-token-123'),
        tokenExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
      }),
    )
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const res = await getValidUpstreamToken('int-fresh')
    expect(res).toEqual({ ok: true, accessToken: 'valid-access-token-123' })
    expect(fetchSpy).not.toHaveBeenCalled()

    // Быстрый путь не закэширован в inFlightRefreshes: последующий forceRefresh реально запускает refresh.
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(tokenJson({ access_token: 'forced-fresh-token' })))
    const forced = await getValidUpstreamToken('int-fresh', { forceRefresh: true })
    expect(forced).toEqual({ ok: true, accessToken: 'forced-fresh-token' })
  })

  it('auto-refreshes within 5 min, keeps old refresh_token when omitted, saves unchanged access_token', async () => {
    const oldRefreshEnc = encryptSecret('old-refresh-token-123')
    db.mcpIntegration.findUnique.mockResolvedValue(
      makeIntegration({
        id: 'int-autoref',
        accessTokenEnc: encryptSecret('same-access-token'),
        refreshTokenEnc: oldRefreshEnc,
        tokenExpiresAt: new Date(Date.now() + 2 * 60 * 1000),
        credentialsVersion: 4,
        tokenScopes: 'items:read',
      }),
    )

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse({
        access_token: 'same-access-token',
        token_type: 'bearer',
        expires_in: 3600,
      }),
    )

    const res = await getValidUpstreamToken('int-autoref', { forceRefresh: false })
    expect(res).toEqual({ ok: true, accessToken: 'same-access-token' })

    expect(fetchSpy).toHaveBeenCalledTimes(1)
    const body = fetchSpy.mock.calls[0][1]?.body as URLSearchParams
    expect(body.get('grant_type')).toBe('refresh_token')
    expect(body.get('refresh_token')).toBe('old-refresh-token-123')

    expect(db.mcpIntegration.updateMany).toHaveBeenCalledTimes(1)
    const updateArgs = db.mcpIntegration.updateMany.mock.calls[0][0]
    expect(updateArgs.where).toEqual({ id: 'int-autoref', credentialsVersion: 4 })
    expect(updateArgs.data.refreshTokenEnc).toBe(oldRefreshEnc)
    expect(updateArgs.data.credentialsVersion).toEqual({ increment: 1 })
  })

  it('id_token in refresh response does NOT break processRefreshTokenResponse', async () => {
    db.mcpIntegration.findUnique.mockResolvedValue(
      makeIntegration({
        id: 'int-ref-idtoken',
        accessTokenEnc: encryptSecret('old-at'),
        refreshTokenEnc: encryptSecret('refresh-token-rt'),
        tokenExpiresAt: new Date(Date.now() + 60 * 1000),
        credentialsVersion: 2,
      }),
    )
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse(
        tokenJson({
          access_token: 'refreshed-at-with-oidc',
          refresh_token: 'rotated-rt-123',
          id_token: 'eyJhbGciOiJFUzI1NiJ9.not-a-valid-jwt.at-all',
        }),
      ),
    )
    const res = await getValidUpstreamToken('int-ref-idtoken')
    expect(res).toEqual({ ok: true, accessToken: 'refreshed-at-with-oidc' })
    const data = db.mcpIntegration.updateMany.mock.calls[0][0].data
    expect(decryptSecret(data.accessTokenEnc)).toBe('refreshed-at-with-oidc')
    expect(decryptSecret(data.refreshTokenEnc)).toBe('rotated-rt-123')
  })

  it('re-reads fresh token from DB when conditional updateMany returns count=0', async () => {
    const snapshot = makeIntegration({
      id: 'int-race',
      accessTokenEnc: encryptSecret('old-access-token'),
      refreshTokenEnc: encryptSecret('refresh-token'),
      tokenExpiresAt: new Date(Date.now() + 60 * 1000),
      credentialsVersion: 3,
    })
    const fresh = makeIntegration({
      id: 'int-race',
      accessTokenEnc: encryptSecret('winner-process-access-token'),
      credentialsVersion: 4,
    })
    db.mcpIntegration.findUnique.mockResolvedValueOnce(snapshot).mockResolvedValueOnce(fresh)
    db.mcpIntegration.updateMany.mockResolvedValue({ count: 0 })
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse(tokenJson({ access_token: 'loser-process-access-token' })),
    )

    const res = await getValidUpstreamToken('int-race')
    expect(res).toEqual({ ok: true, accessToken: 'winner-process-access-token' })
  })

  it('invalid_grant uses conditional updateMany on reauth_required (never plain update)', async () => {
    const snapshot = makeIntegration({
      id: 'int-igr',
      accessTokenEnc: encryptSecret('old-access-token'),
      refreshTokenEnc: encryptSecret('revoked-refresh-token'),
      tokenExpiresAt: new Date(Date.now() + 60 * 1000),
      credentialsVersion: 7,
    })
    db.mcpIntegration.findUnique.mockResolvedValue(snapshot)
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse({ error: 'invalid_grant', error_description: 'refresh token revoked' }, 400),
    )

    const res = await getValidUpstreamToken('int-igr')
    expect(res).toMatchObject({ ok: false, status: 'reauth_required', code: 'UPSTREAM_REAUTH_REQUIRED' })
    expect(db.mcpIntegration.update).not.toHaveBeenCalled()
    expect(db.mcpIntegration.updateMany).toHaveBeenCalledWith({
      where: { id: 'int-igr', credentialsVersion: 7 },
      data: expect.objectContaining({
        credentialStatus: 'reauth_required',
        lastErrorCode: 'upstream_invalid_grant',
      }),
    })
  })

  it('losing refresh write with stale credentialsVersion cannot overwrite newer active row', async () => {
    const currentRow = makeIntegration({
      id: 'int-clobber-guard',
      accessTokenEnc: encryptSecret('initial-access-token'),
      refreshTokenEnc: encryptSecret('refresh-token-1'),
      tokenExpiresAt: new Date(Date.now() + 60 * 1000),
      credentialsVersion: 10,
      credentialStatus: 'active',
      lastErrorCode: null,
    })
    const snapshotCopy = { ...currentRow }

    db.mcpIntegration.findUnique
      .mockImplementationOnce(async () => ({ ...currentRow })) // snapshot читается в начале
      .mockImplementationOnce(async () => ({ ...snapshotCopy })) // проигравший читает из stale replica (та же версия 10)

    // Симулируем реальную БД: updateMany срабатывает ТОЛЬКО если версия совпадает.
    db.mcpIntegration.updateMany.mockImplementation(async ({ where, data }) => {
      if (where.credentialsVersion !== currentRow.credentialsVersion) return { count: 0 }
      if (data.credentialStatus) currentRow.credentialStatus = data.credentialStatus
      if (typeof data.lastErrorCode === 'string' || data.lastErrorCode === null) {
        currentRow.lastErrorCode = data.lastErrorCode
      }
      return { count: 1 }
    })

    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      // Пока наш refresh шёл в сеть, другой процесс уже успешно обновил токены и поднял версию до 11.
      currentRow.credentialsVersion = 11
      currentRow.credentialStatus = 'active'
      currentRow.accessTokenEnc = encryptSecret('winner-committed-access-token')
      return jsonResponse({ error: 'invalid_grant' }, 400)
    })

    const res = await getValidUpstreamToken('int-clobber-guard')
    expect(res.ok).toBe(false)
    expect(db.mcpIntegration.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'int-clobber-guard', credentialsVersion: 10 } }),
    )
    // Условие where.credentialsVersion защитило строку победителя от затирания reauth_required!
    expect(currentRow.credentialStatus).toBe('active')
    expect(currentRow.lastErrorCode).toBeNull()
    expect(currentRow.credentialsVersion).toBe(11)
    expect(db.mcpIntegration.update).not.toHaveBeenCalled()
  })

  it('uses fresh DB token on invalid_grant when another process already rotated credentialsVersion', async () => {
    const snapshot = makeIntegration({
      id: 'int-igr-race',
      accessTokenEnc: encryptSecret('old-access-token'),
      refreshTokenEnc: encryptSecret('used-refresh-token'),
      tokenExpiresAt: new Date(Date.now() + 60 * 1000),
      credentialsVersion: 7,
    })
    const fresh = makeIntegration({
      id: 'int-igr-race',
      accessTokenEnc: encryptSecret('rotated-by-other-node-token'),
      credentialsVersion: 8,
    })
    db.mcpIntegration.findUnique.mockResolvedValueOnce(snapshot).mockResolvedValueOnce(fresh)
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({ error: 'invalid_grant' }, 400))

    const res = await getValidUpstreamToken('int-igr-race')
    expect(res).toEqual({ ok: true, accessToken: 'rotated-by-other-node-token' })
    expect(db.mcpIntegration.updateMany).not.toHaveBeenCalled()
  })

  it('serializes concurrent auto and forceRefresh through ONE mutex (1 HTTP call total)', async () => {
    db.mcpIntegration.findUnique.mockImplementation(async () =>
      makeIntegration({
        id: 'int-shared-mutex',
        accessTokenEnc: encryptSecret('expiring-access-token'),
        refreshTokenEnc: encryptSecret('single-use-refresh-token'),
        tokenExpiresAt: new Date(Date.now() + 30_000), // близкий срок -> auto тоже хочет refresh
      }),
    )
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      await gate
      return jsonResponse(tokenJson({ access_token: 'mutex-refreshed-access-token' }))
    })

    const auto1 = getValidUpstreamToken('int-shared-mutex') // auto
    const force1 = getValidUpstreamToken('int-shared-mutex', { forceRefresh: true }) // force
    const auto2 = getValidUpstreamToken('int-shared-mutex') // ещё один auto
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    release()

    const results = await Promise.all([auto1, force1, auto2])
    for (const r of results) {
      expect(r).toEqual({ ok: true, accessToken: 'mutex-refreshed-access-token' })
    }
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(db.mcpIntegration.updateMany).toHaveBeenCalledTimes(1)
  })

  it('also shares mutex when forceRefresh starts first and auto joins mid-flight', async () => {
    db.mcpIntegration.findUnique.mockImplementation(async () =>
      makeIntegration({
        id: 'int-force-first',
        accessTokenEnc: encryptSecret('expiring-token'),
        refreshTokenEnc: encryptSecret('refresh-token'),
        tokenExpiresAt: new Date(Date.now() + 2 * 60_000),
      }),
    )
    let tokenHttpCalls = 0
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      tokenHttpCalls += 1
      await gate
      return jsonResponse(tokenJson({ access_token: 'single-flight-token' }))
    })

    const forceP = getValidUpstreamToken('int-force-first', { forceRefresh: true })
    const autoP = getValidUpstreamToken('int-force-first')
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
    release()
    await Promise.all([forceP, autoP])
    expect(tokenHttpCalls).toBe(1)
  })

  it('never refreshes manual token without refresh_token (even forced); rejects explicitly expired without refresh', async () => {
    db.mcpIntegration.findUnique.mockResolvedValueOnce(
      makeIntegration({
        accessTokenEnc: encryptSecret('manual-token-12345'),
        refreshTokenEnc: null,
        tokenExpiresAt: null,
      }),
    )
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const manualRes = await getValidUpstreamToken('int-manual', { forceRefresh: true })
    expect(manualRes).toEqual({ ok: true, accessToken: 'manual-token-12345' })
    expect(fetchSpy).not.toHaveBeenCalled()

    db.mcpIntegration.findUnique.mockResolvedValueOnce(
      makeIntegration({
        accessTokenEnc: encryptSecret('expired-manual-token-123'),
        refreshTokenEnc: null,
        tokenExpiresAt: new Date(Date.now() - 10_000),
        credentialsVersion: 5,
      }),
    )
    const expiredRes = await getValidUpstreamToken('int-manual-expired')
    expect(expiredRes).toMatchObject({ ok: false, status: 'reauth_required' })
    expect(db.mcpIntegration.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'int-manual-expired', credentialsVersion: 5 } }),
    )
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('falls back to unexpired old access token on network error (non-forced), returns refresh_failed when forced', async () => {
    db.mcpIntegration.findUnique.mockImplementation(async (args: { where: { id: string } }) =>
      makeIntegration({
        id: args.where.id,
        accessTokenEnc: encryptSecret('still-alive-token'),
        refreshTokenEnc: encryptSecret('refresh-token'),
        tokenExpiresAt: new Date(Date.now() + 60_000),
        credentialsVersion: 2,
      }),
    )
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('fetch failed'))

    const fallback = await getValidUpstreamToken('int-net1')
    expect(fallback).toEqual({ ok: true, accessToken: 'still-alive-token' })
    expect(db.mcpIntegration.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { id: 'int-net1', credentialsVersion: 2 } }),
    )

    const forced = await getValidUpstreamToken('int-net2', { forceRefresh: true })
    expect(forced).toMatchObject({
      ok: false,
      status: 'refresh_failed',
      code: 'UPSTREAM_REFRESH_UNAVAILABLE',
    })
  })

  it('refresh falls back to ClientSecretBasic on invalid_client and retries only once', async () => {
    db.mcpIntegration.findUnique.mockImplementation(async () =>
      makeIntegration({
        id: 'int-refresh-basic',
        accessTokenEnc: encryptSecret('old-access-token'),
        refreshTokenEnc: encryptSecret('refresh-tok-xyz'),
        tokenExpiresAt: new Date(Date.now() + 60 * 1000),
        credentialsVersion: 3,
        oauthClientSecretEnc: encryptSecret('cs-secret-777'),
      }),
    )
    const { tokenCalls } = installFetchRouter({
      onToken: (_url, _init, _body, headers) => {
        if (!headers.authorization) {
          return jsonResponse({ error: 'invalid_client' }, 400)
        }
        if (headers.authorization.startsWith('Basic ')) {
          const decoded = Buffer.from(headers.authorization.slice('Basic '.length), 'base64').toString('utf8')
          const sep = decoded.indexOf(':')
          expect(decodeURIComponent(decoded.slice(0, sep))).toBe('client-123')
          expect(decodeURIComponent(decoded.slice(sep + 1))).toBe('cs-secret-777')
          return jsonResponse(tokenJson({ access_token: 'refreshed-via-basic-ok' }))
        }
        return jsonResponse({ error: 'invalid_client' }, 400)
      },
    })
    // Для refresh проба tools/list не вызывается вообще — только запросы к token endpoint.

    const res = await getValidUpstreamToken('int-refresh-basic')
    expect(res).toEqual({ ok: true, accessToken: 'refreshed-via-basic-ok' })
    expect(tokenCalls.length).toBe(2)
    expect(tokenCalls[0].body.get('grant_type')).toBe('refresh_token')
    expect(tokenCalls[1].headers.authorization?.startsWith('Basic ')).toBe(true)
  })

  it('refresh invalid_grant never triggers Basic retry when client_secret configured', async () => {
    db.mcpIntegration.findUnique.mockImplementation(async () =>
      makeIntegration({
        id: 'int-ref-ig-noretry',
        accessTokenEnc: encryptSecret('old-access-token'),
        refreshTokenEnc: encryptSecret('bad-refresh-tok'),
        tokenExpiresAt: new Date(Date.now() + 60 * 1000),
        credentialsVersion: 1,
        oauthClientSecretEnc: encryptSecret('cs-secret-123'),
      }),
    )
    const { tokenCalls } = installFetchRouter({
      onToken: () => jsonResponse({ error: 'invalid_grant' }, 400),
    })
    const res = await getValidUpstreamToken('int-ref-ig-noretry')
    expect(res).toMatchObject({ ok: false, status: 'reauth_required', code: 'UPSTREAM_REAUTH_REQUIRED' })
    expect(tokenCalls.length).toBe(1)
  })

  it('integration with empty tokenUrl in refresh returns MISSING_OAUTH_ENDPOINTS without HTTP call', async () => {
    db.mcpIntegration.findUnique.mockResolvedValue(
      makeIntegration({
        id: 'int-no-tokenurl',
        tokenUrl: '   ',
        authorizeUrl: 'https://auth.example.com/authorize',
        accessTokenEnc: encryptSecret('access-token'),
        refreshTokenEnc: encryptSecret('refresh-token'),
        tokenExpiresAt: new Date(Date.now() + 10 * 1000),
      }),
    )
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const res = await getValidUpstreamToken('int-no-tokenurl')
    expect(res).toMatchObject({ ok: false, status: 'refresh_failed', code: 'MISSING_OAUTH_ENDPOINTS' })
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('refresh works even when authorizeUrl is empty as long as tokenUrl and refreshTokenEnc are configured', async () => {
    db.mcpIntegration.findUnique.mockResolvedValue(
      makeIntegration({
        id: 'int-refresh-no-authurl',
        upstreamMode: 'manual_token',
        authorizeUrl: '',
        tokenUrl: TOKEN_URL,
        accessTokenEnc: encryptSecret('old-manual-at'),
        refreshTokenEnc: encryptSecret('manual-refresh-tok'),
        tokenExpiresAt: null,
      }),
    )
    const { tokenCalls } = installFetchRouter({
      onToken: () => jsonResponse(tokenJson({ access_token: 'refreshed-without-authorize-url' })),
    })
    const res = await getValidUpstreamToken('int-refresh-no-authurl', { forceRefresh: true })
    expect(res).toEqual({ ok: true, accessToken: 'refreshed-without-authorize-url' })
    expect(tokenCalls.length).toBe(1)
    expect(tokenCalls[0].body.get('grant_type')).toBe('refresh_token')
  })
})
