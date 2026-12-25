import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { UpstreamRedirectBlockedError } from '@/lib/mcp/ssrf'
import { mcpPrivateJson } from '@/lib/mcp/adminAuth'
import type { ToolTestCallResult } from '@/lib/mcp/types'
import type {
  CompleteUpstreamManualCodeFn,
  SaveManualUpstreamTokenFn,
  StartUpstreamOAuthAttemptFn,
  SyncIntegrationToolsFn,
} from './deps'
import type { GetUpstreamTokenFn } from '@/lib/mcp/types'

vi.mock('@/lib/prisma', async () => {
  const mod = await import('./inMemoryPrismaMock')
  return { prisma: mod.getPrismaHarness().prismaMock }
})

import { getPrismaHarness } from './inMemoryPrismaMock'
import { discoverUpstreamOAuth } from './discover'
import { runMcpOAuthSelfCheck } from './selfCheck'
import {
  checkUpstream,
  completeUpstreamCode,
  refreshUpstreamToken,
  saveUpstreamToken,
  startUpstreamOAuth,
} from './upstream'
import { syncToolsForIntegration } from './tools'
import { getMcpAdminOverview } from './overview'
import { updateMcpSettings } from './settings'
import { readJsonBody, routeErrorResponse } from './http'
import { AdminServiceError } from './errors'

const harness = getPrismaHarness()
const NEXTAUTH_SECRET_TEST = 'admin-unit-test-nextauth-secret-32-chars'
const savedEnv = {
  MCP_SECRETS_KEY: process.env.MCP_SECRETS_KEY,
  NEXTAUTH_SECRET: process.env.NEXTAUTH_SECRET,
  MCP_OAUTH_ISSUER: process.env.MCP_OAUTH_ISSUER,
  NEXT_PUBLIC_SITE_URL: process.env.NEXT_PUBLIC_SITE_URL,
  NEXTAUTH_URL: process.env.NEXTAUTH_URL,
}

beforeEach(() => {
  harness.reset()
  delete process.env.MCP_SECRETS_KEY
  process.env.NEXTAUTH_SECRET = NEXTAUTH_SECRET_TEST
  process.env.MCP_OAUTH_ISSUER = 'https://selickiy.space'
  delete process.env.NEXT_PUBLIC_SITE_URL
  delete process.env.NEXTAUTH_URL
})

afterEach(() => {
  delete process.env.MCP_SECRETS_KEY
  vi.restoreAllMocks()
})

afterAll(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

function fakeFetchTextResponse(url: string, status: number, body: unknown) {
  return {
    status,
    headers: new Headers({ 'content-type': 'application/json' }),
    text: typeof body === 'string' ? body : JSON.stringify(body),
    finalUrl: new URL(url),
  }
}

describe('discoverUpstreamOAuth', () => {
  it('returns { found: false, message } on missing metadata (404/HTML), redirects or network errors', async () => {
    // Real assertUrlAllowed on a public IP literal (no DNS lookup performed)
    const upstreamUrl = 'https://93.184.216.34/mcp'

    const htmlFetch = vi.fn(async (url: string) =>
      fakeFetchTextResponse(url, 404, '<html><body>404 Not Found</body></html>'),
    )
    const r1 = await discoverUpstreamOAuth(
      { upstreamUrl },
      { fetchSafeText: htmlFetch },
    )
    expect(r1.found).toBe(false)
    expect(typeof r1.message).toBe('string')
    expect(r1.message.length).toBeGreaterThan(10)

    const redirectFetch = vi.fn(async () => {
      throw new UpstreamRedirectBlockedError()
    })
    const r2 = await discoverUpstreamOAuth({ upstreamUrl }, { fetchSafeText: redirectFetch })
    expect(r2.found).toBe(false)
    expect(r2.message).toContain('перенаправление')

    const networkFetch = vi.fn(async () => {
      throw new Error('ECONNRESET')
    })
    const r3 = await discoverUpstreamOAuth({ upstreamUrl }, { fetchSafeText: networkFetch })
    expect(r3.found).toBe(false)

    // Non-JSON 200 responses are also handled gracefully
    const weirdJsonFetch = vi.fn(async (url: string) =>
      fakeFetchTextResponse(url, 200, 'not-json'),
    )
    const r4 = await discoverUpstreamOAuth({ upstreamUrl }, { fetchSafeText: weirdJsonFetch })
    expect(r4.found).toBe(false)

    // SSRF URL is rejected with 400 before calling fetchSafeText
    const ssrfFetch = vi.fn(async (url: string) => fakeFetchTextResponse(url, 200, {}))
    await expect(
      discoverUpstreamOAuth(
        { upstreamUrl: 'http://169.254.169.254/latest/meta-data' },
        { fetchSafeText: ssrfFetch },
      ),
    ).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' })
    expect(ssrfFetch).not.toHaveBeenCalled()
  })

  it('discovers PRM then RFC 8414 AS metadata, with OIDC fallback and scopes', async () => {
    const upstreamUrl = 'https://93.184.216.34/v1/mcp'
    const fetchSafeText = vi.fn(async (url: string, init?: RequestInit, opts?: Record<string, unknown>) => {
      expect(init?.redirect).toBe('manual')
      expect(opts).toMatchObject({ timeoutMs: 6000 })
      if (url === 'https://93.184.216.34/.well-known/oauth-protected-resource/v1/mcp') {
        return fakeFetchTextResponse(url, 200, {
          resource: 'https://93.184.216.34/v1/mcp',
          authorization_servers: ['https://93.184.216.34'],
        })
      }
      if (url === 'https://93.184.216.34/.well-known/oauth-authorization-server') {
        return fakeFetchTextResponse(url, 404, '')
      }
      if (url === 'https://93.184.216.34/.well-known/openid-configuration') {
        return fakeFetchTextResponse(url, 200, {
          issuer: 'https://93.184.216.34',
          authorization_endpoint: 'https://93.184.216.34/auth',
          token_endpoint: 'https://93.184.216.34/token',
          registration_endpoint: 'https://93.184.216.34/register',
          scopes_supported: ['openid', 'mcp:read'],
        })
      }
      return fakeFetchTextResponse(url, 404, '')
    })

    const result = await discoverUpstreamOAuth({ upstreamUrl }, { fetchSafeText })
    expect(result.found).toBe(true)
    expect(result.authorizeUrl).toBe('https://93.184.216.34/auth')
    expect(result.tokenUrl).toBe('https://93.184.216.34/token')
    expect(result.registrationUrl).toBe('https://93.184.216.34/register')
    expect(result.scopes).toEqual(['mcp:read'])
    expect('userInfoUrl' in result).toBe(false)
    expect(fetchSafeText.mock.calls.length).toBeGreaterThan(0)
  })

  it('returns userInfoUrl from https userinfo_endpoint and filters OIDC scopes out of scopes_supported', async () => {
    const upstreamUrl = 'https://93.184.216.34/mcp'
    const fetchSafeText = vi.fn(async (url: string) => {
      if (url === 'https://93.184.216.34/.well-known/oauth-authorization-server') {
        return fakeFetchTextResponse(url, 200, {
          issuer: 'https://auth.example.com',
          authorization_endpoint: 'https://auth.example.com/authorize',
          token_endpoint: 'https://auth.example.com/token',
          userinfo_endpoint: 'https://auth.example.com/userinfo',
          scopes_supported: [
            'openid',
            'profile',
            'email',
            'docs:read',
            'docs:write',
            'offline_access',
          ],
        })
      }
      return fakeFetchTextResponse(url, 404, '')
    })

    const result = await discoverUpstreamOAuth({ upstreamUrl }, { fetchSafeText })
    expect(result.found).toBe(true)
    expect(result.authorizeUrl).toBe('https://auth.example.com/authorize')
    expect(result.tokenUrl).toBe('https://auth.example.com/token')
    expect(result.userInfoUrl).toBe('https://auth.example.com/userinfo')
    expect(result.scopes).toEqual(['docs:read', 'docs:write'])
  })

  it('returns scopes: [] when only OIDC scopes are advertised or scopes_supported is absent, omits unsafe userInfoUrl', async () => {
    const upstreamUrl = 'https://93.184.216.34/mcp'

    for (const scopesSupported of [['openid', 'profile'], ['openid', 'profile', 'email', 'offline_access'], undefined, []]) {
      const fetchSafeText = vi.fn(async (url: string) => {
        if (url === 'https://93.184.216.34/.well-known/openid-configuration') {
          return fakeFetchTextResponse(url, 200, {
            authorization_endpoint: 'https://93.184.216.34/auth',
            token_endpoint: 'https://93.184.216.34/token',
            userinfo_endpoint: 'http://93.184.216.34/userinfo', // non-https userinfo ignored
            ...(scopesSupported !== undefined ? { scopes_supported: scopesSupported } : {}),
          })
        }
        return fakeFetchTextResponse(url, 404, '<html>404</html>')
      })
      const result = await discoverUpstreamOAuth({ upstreamUrl }, { fetchSafeText })
      expect(result.found).toBe(true)
      expect(result.scopes).toEqual([])
      expect('userInfoUrl' in result).toBe(false)
    }
  })

  it('tries oauthBaseUrl first, supports path-inserted well-known URLs, and rejects SSRF oauthBaseUrl with 400', async () => {
    const upstreamUrl = 'https://93.184.216.34/mcp'
    const oauthBaseUrl = 'https://93.184.216.35/tenant'
    const requested: string[] = []
    const fetchSafeText = vi.fn(async (url: string) => {
      requested.push(url)
      if (url === 'https://93.184.216.35/.well-known/oauth-authorization-server/tenant') {
        return fakeFetchTextResponse(url, 200, {
          issuer: 'https://93.184.216.35/tenant',
          authorization_endpoint: 'https://93.184.216.35/tenant/auth',
          token_endpoint: 'https://93.184.216.35/tenant/token',
          scopes_supported: ['profile', 'tasks:read'],
        })
      }
      return fakeFetchTextResponse(url, 404, '')
    })

    const result = await discoverUpstreamOAuth(
      { upstreamUrl, oauthBaseUrl },
      { fetchSafeText },
    )
    expect(result.found).toBe(true)
    expect(result.authorizeUrl).toBe('https://93.184.216.35/tenant/auth')
    expect(result.tokenUrl).toBe('https://93.184.216.35/tenant/token')
    expect(result.scopes).toEqual(['tasks:read'])
    expect(requested.some((u) => u.includes('93.184.216.34'))).toBe(false)

    // Falls back to upstreamUrl chain when oauthBaseUrl has no discovery metadata
    const fallbackFetch = vi.fn(async (url: string) => {
      if (url === 'https://93.184.216.34/.well-known/oauth-authorization-server') {
        return fakeFetchTextResponse(url, 200, {
          authorization_endpoint: 'https://93.184.216.34/auth',
          token_endpoint: 'https://93.184.216.34/token',
        })
      }
      return fakeFetchTextResponse(url, 404, '')
    })
    const fallback = await discoverUpstreamOAuth(
      { upstreamUrl, oauthBaseUrl },
      { fetchSafeText: fallbackFetch },
    )
    expect(fallback.found).toBe(true)
    expect(fallback.authorizeUrl).toBe('https://93.184.216.34/auth')

    // Blocked oauthBaseUrl fails with 400 VALIDATION_ERROR before any network fetch
    const ssrfFetch = vi.fn(async (url: string) => fakeFetchTextResponse(url, 200, {}))
    await expect(
      discoverUpstreamOAuth(
        { upstreamUrl, oauthBaseUrl: 'http://169.254.169.254/latest' },
        { fetchSafeText: ssrfFetch },
      ),
    ).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' })
    expect(ssrfFetch).not.toHaveBeenCalled()
  })
})

describe('runMcpOAuthSelfCheck', () => {
  it('runs 3 checks against canonical issuer with manual redirect and no auth header on MCP POST', async () => {
    harness.seed('mcpIntegration', { id: 'int-1', slug: 'yandex-mail', name: 'Yandex' })
    const issuer = 'https://selickiy.space'
    const calls: Array<{ url: string; init?: RequestInit }> = []

    const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      calls.push({ url, init })
      if (url === `${issuer}/.well-known/oauth-authorization-server`) {
        return new Response(
          JSON.stringify({ issuer, code_challenge_methods_supported: ['S256'] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url === `${issuer}/.well-known/oauth-protected-resource/mcp/yandex-mail`) {
        return new Response(
          JSON.stringify({
            resource: `${issuer}/mcp/yandex-mail`,
            authorization_servers: [issuer],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url === `${issuer}/mcp/yandex-mail` && init?.method === 'POST') {
        return new Response('{"error":"invalid_token"}', {
          status: 401,
          headers: {
            'WWW-Authenticate': `Bearer resource_metadata="${issuer}/.well-known/oauth-protected-resource/mcp/yandex-mail"`,
          },
        })
      }
      return new Response('unexpected', { status: 500 })
    }) as unknown as typeof fetch

    const result = await runMcpOAuthSelfCheck({ integrationId: 'int-1' }, { fetchImpl: fakeFetch })
    expect(result.ok).toBe(true)
    expect(result.checks).toHaveLength(3)
    expect(result.checks.every((c) => c.ok)).toBe(true)
    for (const call of calls) {
      expect(call.init?.redirect).toBe('manual')
      expect(call.init?.signal).toBeDefined()
      const headers = new Headers(call.init?.headers)
      expect(headers.get('authorization')).toBeNull()
    }
  })

  it('handles network failures and wrong metadata without throwing or returning 500', async () => {
    harness.seed('mcpIntegration', { id: 'int-1', slug: 'yandex-mail', name: 'Yandex' })
    const failingFetch = (async () => {
      throw new Error('getaddrinfo ENOTFOUND')
    }) as unknown as typeof fetch

    const result = await runMcpOAuthSelfCheck({}, { fetchImpl: failingFetch })
    expect(result.ok).toBe(false)
    expect(result.checks.every((c) => !c.ok)).toBe(true)
    expect(result.checks[0].detail).toContain(
      'Не удалось выполнить HTTPS-запрос из контейнера к внешнему адресу',
    )

    delete process.env.MCP_OAUTH_ISSUER
    const cfg = await runMcpOAuthSelfCheck({}, { fetchImpl: failingFetch })
    expect(cfg.ok).toBe(false)
  })
})

describe('upstream DI services', () => {
  const tokenOk: GetUpstreamTokenFn = async () => ({ ok: true, accessToken: 'tok' })

  it('startUpstreamOAuth uses callback default and maps B1 failures to 400', async () => {
    const startFn = vi.fn<StartUpstreamOAuthAttemptFn>(async () => ({
      ok: true,
      authorizeUrl: 'https://oauth.yandex.ru/authorize?client_id=x',
      attemptId: 'attempt-1',
      redirectUri: 'https://selickiy.space/api/admin/mcp/oauth-callback',
      expiresAt: '2026-12-25T13:00:00.000Z',
    }))
    const r = await startUpstreamOAuth('int-1', 'admin@example.com', {}, {
      startUpstreamOAuthAttempt: startFn,
    })
    expect(r.ok).toBe(true)
    expect(startFn).toHaveBeenCalledWith('int-1', 'admin@example.com', { flowMode: 'callback' })

    await startUpstreamOAuth(
      'int-1',
      'admin@example.com',
      { flowMode: 'verification_code' },
      { startUpstreamOAuthAttempt: startFn },
    )
    expect(startFn).toHaveBeenLastCalledWith('int-1', 'admin@example.com', {
      flowMode: 'verification_code',
    })

    const failing: StartUpstreamOAuthAttemptFn = async () => ({
      ok: false,
      code: 'CLIENT_ID_MISSING',
      message: 'Заполните client_id внешнего сервиса',
    })
    await expect(
      startUpstreamOAuth('int-1', 'admin@example.com', {}, { startUpstreamOAuthAttempt: failing }),
    ).rejects.toMatchObject({ status: 400, code: 'CLIENT_ID_MISSING' })
  })

  it('completeUpstreamCode works without attemptId and returns integration on success', async () => {
    harness.seed('mcpIntegration', { id: 'int-1', slug: 'mail', name: 'Mail', subjectLogin: 'owner' })
    const completeFn = vi.fn<CompleteUpstreamManualCodeFn>(async () => ({ ok: true }))
    const r = await completeUpstreamCode(
      'int-1',
      'admin@example.com',
      { code: '  manual-code-123  ' },
      { completeUpstreamManualCode: completeFn },
    )
    expect(r.ok).toBe(true)
    expect(r.subjectLogin).toBe('owner')
    expect(r.integration.id).toBe('int-1')
    expect(completeFn).toHaveBeenCalledWith(
      'int-1',
      undefined,
      'manual-code-123',
      'admin@example.com',
    )

    const failFn: CompleteUpstreamManualCodeFn = async () => ({
      ok: false,
      code: 'INVALID_GRANT',
      message: 'Код истёк',
    })
    await expect(
      completeUpstreamCode('int-1', 'admin@example.com', { code: 'x' }, {
        completeUpstreamManualCode: failFn,
      }),
    ).rejects.toMatchObject({ status: 400, code: 'INVALID_GRANT', message: 'Код истёк' })
  })

  it('saveUpstreamToken, refreshUpstreamToken and checkUpstream never leak upstream access tokens', async () => {
    harness.seed('mcpIntegration', { id: 'int-1', slug: 'mail', name: 'Mail' })
    const secretToken = 'secret-upstream-access-token-value'
    const saveFn = vi.fn<SaveManualUpstreamTokenFn>(async () => ({ ok: true, subjectLogin: 'u' }))
    const saved = await saveUpstreamToken(
      'int-1',
      'admin@example.com',
      { accessToken: secretToken, skipToolCheck: true },
      { saveManualUpstreamToken: saveFn },
    )
    expect(saved.ok).toBe(true)
    expect(saved.integration).toBeDefined()
    expect(JSON.stringify(saved)).not.toContain(secretToken)
    expect(saveFn).toHaveBeenLastCalledWith('int-1', secretToken, 'admin@example.com', {
      skipToolCheck: true,
      refreshToken: undefined,
    })

    // Optional refreshToken is trimmed and forwarded; blank/absent becomes undefined
    await saveUpstreamToken(
      'int-1',
      'admin@example.com',
      { accessToken: secretToken, refreshToken: '  refresh-token-value-123  ', skipToolCheck: false },
      { saveManualUpstreamToken: saveFn },
    )
    expect(saveFn).toHaveBeenLastCalledWith('int-1', secretToken, 'admin@example.com', {
      skipToolCheck: false,
      refreshToken: 'refresh-token-value-123',
    })
    expect(JSON.stringify(saved)).not.toContain('refresh-token-value-123')

    await saveUpstreamToken(
      'int-1',
      'admin@example.com',
      { accessToken: secretToken, refreshToken: '    ' },
      { saveManualUpstreamToken: saveFn },
    )
    expect(saveFn).toHaveBeenLastCalledWith('int-1', secretToken, 'admin@example.com', {
      skipToolCheck: undefined,
      refreshToken: undefined,
    })

    const getToken: GetUpstreamTokenFn = async () => ({ ok: true, accessToken: secretToken })
    const refreshed = await refreshUpstreamToken('int-1', { getValidUpstreamToken: getToken })
    expect(refreshed.ok).toBe(true)
    expect(JSON.stringify(refreshed)).not.toContain(secretToken)

    const refreshFail = await refreshUpstreamToken('int-1', {
      getValidUpstreamToken: async () => ({
        ok: false,
        status: 'reauth_required',
        code: 'UPSTREAM_REAUTH_REQUIRED',
        message: 'Переподключите токен',
      }),
    }).catch((e: unknown) => e)
    expect(refreshFail).toMatchObject({ status: 400, code: 'UPSTREAM_REAUTH_REQUIRED' })

    const checkOk = await checkUpstream('int-1', {
      getValidUpstreamToken: getToken,
      syncIntegrationTools: async () => ({ ok: true, total: 13, enabled: 7 }),
    })
    expect(checkOk.sync).toEqual({ ok: true, total: 13, enabled: 7 })
    expect(JSON.stringify(checkOk)).not.toContain(secretToken)

    const checkBad = await checkUpstream('int-1', {
      getValidUpstreamToken: async () => ({
        ok: false,
        status: 'disconnected',
        code: 'UPSTREAM_DISCONNECTED',
        message: 'Токен не подключён',
      }),
      syncIntegrationTools: async () => ({ ok: true, total: 0, enabled: 0 }),
    })
    expect(checkBad.sync).toEqual({ ok: false, message: 'Токен не подключён' })
  })

  it('syncToolsForIntegration maps errors to 400 and returns full tool list on success', async () => {
    harness.seed('mcpIntegration', { id: 'int-1', slug: 'mail', name: 'Mail' })
    harness.seed('mcpTool', { id: 't1', integrationId: 'int-1', name: 'tool_a', enabled: true })
    const tokenOkFn: GetUpstreamTokenFn = tokenOk

    const syncFail: SyncIntegrationToolsFn = async () => ({
      ok: false,
      code: 'UPSTREAM_401',
      message: 'Upstream rejected token',
    })
    await expect(
      syncToolsForIntegration('int-1', {
        getValidUpstreamToken: tokenOkFn,
        syncIntegrationTools: syncFail,
      }),
    ).rejects.toMatchObject({ status: 400, code: 'UPSTREAM_401', message: 'Upstream rejected token' })

    const syncOk: SyncIntegrationToolsFn = async () => ({ ok: true, total: 1, enabled: 1 })
    const ok = await syncToolsForIntegration('int-1', {
      getValidUpstreamToken: tokenOkFn,
      syncIntegrationTools: syncOk,
    })
    expect(ok.total).toBe(1)
    expect(ok.enabled).toBe(1)
    expect(ok.tools).toHaveLength(1)
    expect(ok.tools[0].name).toBe('tool_a')
  })
})

describe('overview, settings and HTTP helpers', () => {
  it('overview returns full contract with no secret material', async () => {
    harness.seed('mcpIntegration', {
      id: 'int-1',
      slug: 'yandex-mail',
      name: 'Почта',
      oauthClientSecretEnc: 'overview-secret-enc-marker',
      accessTokenEnc: 'overview-access-enc-marker',
    })
    harness.seed('mcpTool', { id: 't1', integrationId: 'int-1', name: 'r1', enabled: true })
    harness.seed('mcpTool', { id: 't2', integrationId: 'int-1', name: 'w1', enabled: false })
    harness.seed('mcpOAuthClient', { id: 'c1', clientId: 'pub-1', clientName: 'C', kind: 'preregistered' })
    harness.seed('mcpOAuthGrant', { id: 'g1', clientRefId: 'c1', integrationId: 'int-1' })
    harness.seed('mcpAuditEvent', { eventType: 'client_registered', outcome: 'ok', clientId: 'pub-1' })

    const overview = await getMcpAdminOverview()
    expect(Object.keys(overview).sort()).toEqual(
      [
        'audit',
        'clients',
        'configStatus',
        'grants',
        'integrations',
        'oauthConfig',
        'settings',
      ].sort(),
    )
    expect(overview.configStatus.ok).toBe(true)
    expect(overview.oauthConfig.issuer).toBe('https://selickiy.space')
    expect(overview.integrations[0]).toMatchObject({
      toolsCount: 2,
      enabledToolsCount: 1,
      hasClientSecret: true,
      hasAccessToken: true,
    })
    expect(overview.clients[0].activeGrantsCount).toBe(1)
    expect(overview.grants[0].integrationName).toBe('Почта')
    expect(overview.audit[0]).toMatchObject({ eventType: 'client_registered', clientId: 'pub-1' })
    expect(JSON.stringify(overview)).not.toContain('overview-secret-enc-marker')
    expect(JSON.stringify(overview)).not.toContain('overview-access-enc-marker')
  })

  it('settings parses partial patch, validates ranges and persists merged settings', async () => {
    const res = await updateMcpSettings({ accessTokenTtlSeconds: 1800, dcrEnabled: false })
    expect(res.settings.accessTokenTtlSeconds).toBe(1800)
    expect(res.settings.dcrEnabled).toBe(false)
    expect(res.settings.refreshTokenTtlDays).toBe(30)
    expect(harness.tables.siteSetting).toHaveLength(1)

    const again = await updateMcpSettings({ codeTtlSeconds: 120 })
    expect(again.settings.accessTokenTtlSeconds).toBe(1800)
    expect(again.settings.codeTtlSeconds).toBe(120)

    await expect(updateMcpSettings({ accessTokenTtlSeconds: 10 })).rejects.toMatchObject({
      issues: expect.any(Array),
    })
  })

  it('HTTP helpers enforce 256KB test-call body limit, 200 on failed tool test, safe 500 JSON', async () => {
    const bigBody = JSON.stringify({ toolName: 'x', arguments: { data: 'a'.repeat(300 * 1024) } })
    const bigReq = new Request('https://selickiy.space/api/admin/mcp/integrations/x/tools/test-call', {
      method: 'POST',
      body: bigBody,
    })
    const bigErr = await readJsonBody(bigReq, 256 * 1024).catch((e: unknown) => e)
    expect(bigErr).toMatchObject({ status: 413, code: 'PAYLOAD_TOO_LARGE' })
    const bigRes = routeErrorResponse(bigErr)
    expect(bigRes.status).toBe(413)

    const emptyReq = new Request('https://selickiy.space/x', { method: 'POST' })
    expect(await readJsonBody(emptyReq)).toEqual({})

    const failedToolResult: ToolTestCallResult = {
      ok: false,
      error: 'Tool failed',
      durationMs: 5,
      kind: 'network',
    }
    const toolResponse = mcpPrivateJson(failedToolResult)
    expect(toolResponse.status).toBe(200)
    expect(toolResponse.headers.get('cache-control')).toContain('no-store')
    expect(await toolResponse.json()).toEqual(failedToolResult)

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const internalRes = routeErrorResponse(new Error('boom-secret-details'))
    expect(internalRes.status).toBe(500)
    expect(await internalRes.json()).toEqual({
      error: { code: 'INTERNAL_ERROR', message: 'Не удалось выполнить операцию' },
    })
    expect(errorSpy).toHaveBeenCalledWith(
      'mcp.admin.error',
      expect.objectContaining({ name: 'Error' }),
    )

    const serviceErr = routeErrorResponse(new AdminServiceError(400, 'OAUTH_CUSTOM', 'Bad', { f: 'm' }))
    expect(serviceErr.status).toBe(400)
    expect(await serviceErr.json()).toEqual({
      error: { code: 'OAUTH_CUSTOM', message: 'Bad', fields: { f: 'm' } },
    })
  })
})
