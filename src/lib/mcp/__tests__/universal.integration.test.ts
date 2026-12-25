import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { prisma } from '@/lib/prisma'
import { decryptSecret } from '@/lib/mcp/crypto'
import { discoverUpstreamOAuth } from '@/lib/mcp/admin/discover'
import { applyExtraAuthParams } from '@/lib/mcp/upstream/oauthClient'
import type { McpIntegrationDto, McpToolDto } from '@/lib/mcp/types'
import { startAppBridge } from '@/test-utils/appRouter'
import { cleanMcpTables } from '@/test-utils/cleanup'
import {
  MOCK_MESSAGE_MARKER,
  startMockUpstream,
  type MockToolDefinition,
  type MockUpstreamHandle,
} from '@/test-utils/mockUpstream'
import { TestOAuthProvider, withMcpClient } from '@/test-utils/testClientProvider'
import {
  apiRequest,
  extractContentText,
  mcpPost,
  readJson,
  readMcpEnvelope,
  rpcCallToolRequest,
  rpcListToolsRequest,
  toolNames,
} from '@/test-utils/testHttp'
import {
  connectUpstreamViaCallback,
  expectOkJson,
  findTool,
  patchIntegration,
  patchTools,
  syncTools,
} from '@/test-utils/testProvisioning'
import { completeOAuthCodeFlow } from '@/test-utils/oauthFlow'

const authMock = vi.hoisted(() => ({ getServerSession: vi.fn() }))
vi.mock('next-auth', () => ({ getServerSession: authMock.getServerSession }))
vi.mock('next-auth/providers/google', () => ({
  default: () => ({ id: 'google', name: 'Google', type: 'oauth' }),
}))

const ADMIN_SESSION = { user: { email: 'admin@example.com' } }
const MANUAL_REDIRECT_URI = 'https://127.0.0.1/manual-code'

const ALPHA_TOOLS: MockToolDefinition[] = [
  // No annotations -> classified by universal verb prefix after last dot/slash.
  { name: 'alpha.list_items', title: 'List items', inputSchema: { type: 'object', properties: {} } },
  {
    name: 'alpha.search_records',
    title: 'Search records',
    inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
  },
  { name: 'alpha.get_record', title: 'Get record', inputSchema: { type: 'object', properties: {} } },
  { name: 'alpha.read_entry', title: 'Read entry', inputSchema: { type: 'object', properties: {} } },
  { name: 'alpha.find_owner', title: 'Find owner', inputSchema: { type: 'object', properties: {} } },
  {
    name: 'alpha.create_record',
    title: 'Create record',
    inputSchema: { type: 'object', properties: { title: { type: 'string' } } },
  },
  // Explicit boolean readOnlyHint always wins over verb heuristic:
  {
    name: 'alpha.list_but_write_hint',
    title: 'List verb but write hint',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: false },
  },
  {
    name: 'alpha.delete_everything',
    title: 'Delete verb but read hint',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  },
]

const BETA_TOOLS: MockToolDefinition[] = [
  { name: 'beta.list_tasks', title: 'List tasks', inputSchema: { type: 'object', properties: {} } },
  {
    name: 'tasks.find_item',
    title: 'Find item (dotted verb)',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
  },
  {
    name: 'beta.complete_task',
    title: 'Complete task',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
  },
]

async function postUniversalIntegration(
  baseUrl: string,
  body: Record<string, unknown>,
): Promise<McpIntegrationDto> {
  const res = await apiRequest(baseUrl, '/api/admin/mcp/integrations', {
    method: 'POST',
    body,
  })
  expect(res.status).toBe(201)
  const parsed = await expectOkJson<{ integration: McpIntegrationDto }>(res, 'POST universal integration')
  return parsed.integration
}

describe('MCP Universal OAuth Constructor — integration (real PostgreSQL + HTTP bridge)', () => {
  let appBridge: { url: string; close: () => Promise<void> }
  let mocks: MockUpstreamHandle[]

  async function newMock(opts?: Parameters<typeof startMockUpstream>[0]): Promise<MockUpstreamHandle> {
    const mock = await startMockUpstream(opts)
    mocks.push(mock)
    return mock
  }

  async function createAlpha(mockA: MockUpstreamHandle, overrides: Record<string, unknown> = {}) {
    mockA.control.expectedScheme = 'OAuth'
    return postUniversalIntegration(appBridge.url, {
      name: 'Сервис Альфа',
      slug: 'alpha-service',
      upstreamUrl: mockA.mcpUrl,
      upstreamAuthScheme: 'OAuth',
      oauthClientId: 'alpha-client',
      authorizeUrl: mockA.authorizeUrl,
      tokenUrl: mockA.tokenUrl,
      userInfoUrl: mockA.userInfoUrl,
      extraAuthParams: 'access_type=offline\nprompt=consent',
      upstreamRedirectUri: MANUAL_REDIRECT_URI,
      providerAccessUrl: 'https://127.0.0.1/access-settings',
      allowPrivateUpstream: true,
      enabled: true,
      ...overrides,
    })
  }

  async function createBeta(mockB: MockUpstreamHandle, overrides: Record<string, unknown> = {}) {
    mockB.control.expectedScheme = 'Bearer'
    return postUniversalIntegration(appBridge.url, {
      name: 'Сервис Бета',
      slug: 'beta-service',
      upstreamUrl: mockB.mcpUrl,
      upstreamAuthScheme: 'Bearer',
      oauthClientId: 'beta-client',
      authorizeUrl: mockB.authorizeUrl,
      tokenUrl: mockB.tokenUrl,
      allowPrivateUpstream: true,
      enabled: true,
      ...overrides,
    })
  }

  beforeEach(async () => {
    await cleanMcpTables()
    authMock.getServerSession.mockReset()
    authMock.getServerSession.mockResolvedValue(ADMIN_SESSION)
    process.env.ADMIN_EMAILS = 'admin@example.com'
    process.env.MCP_OAUTH_ADMIN_EMAILS = ''
    delete process.env.MCP_SECRETS_KEY
    delete process.env.MCP_OAUTH_ISSUER
    mocks = []
    appBridge = await startAppBridge()
    expect(process.env.NEXTAUTH_URL).toBe(appBridge.url)
  })

  afterEach(async () => {
    for (const mock of mocks.splice(0)) {
      await mock.close().catch(() => {})
    }
    await appBridge?.close().catch(() => {})
    authMock.getServerSession.mockReset()
    authMock.getServerSession.mockResolvedValue(ADMIN_SESSION)
    process.env.NEXTAUTH_URL = 'http://127.0.0.1:3000'
    await cleanMcpTables()
  })

  afterAll(async () => {
    await prisma.$disconnect().catch(() => {})
  })

  it('1. Creates two different tools (Alpha OAuth / Beta Bearer) via one universal path without preset or MCP_SECRETS_KEY', async () => {
    expect(process.env.MCP_SECRETS_KEY).toBeUndefined()
    const mockA = await newMock({ expectedScheme: 'OAuth' })
    const mockB = await newMock({ expectedScheme: 'Bearer' })

    // Even a stray legacy `preset` key in JSON is ignored and never persisted or returned.
    const alpha = await createAlpha(mockA, { preset: 'yandex-mail', enabled: true })
    const beta = await createBeta(mockB, { enabled: true })

    expect('preset' in alpha).toBe(false)
    expect('preset' in beta).toBe(false)
    expect(alpha.slug).toBe('alpha-service')
    expect(beta.slug).toBe('beta-service')
    expect(alpha.upstreamAuthScheme).toBe('OAuth')
    expect(beta.upstreamAuthScheme).toBe('Bearer')
    expect(alpha.oauthClientId).toBe('alpha-client')
    expect(beta.oauthClientId).toBe('beta-client')
    expect(alpha.userInfoUrl).toBe(mockA.userInfoUrl)
    expect(alpha.upstreamRedirectUri).toBe(MANUAL_REDIRECT_URI)
    expect(alpha.extraAuthParams).toBe('access_type=offline\nprompt=consent')
    expect(alpha.providerAccessUrl).toBe('https://127.0.0.1/access-settings')
    expect(alpha.upstreamCallbackUrl).toBe(`${appBridge.url}/api/admin/mcp/oauth-callback`)
    // Beta has NO userInfoUrl, NO upstreamRedirectUri — nothing service-specific is auto-filled.
    expect(beta.userInfoUrl).toBe('')
    expect(beta.upstreamRedirectUri).toBe('')
    expect(beta.extraAuthParams).toBe('')
    expect(beta.providerAccessUrl).toBe('')
    expect(beta.defaultScopes).toBe('mcp:read')
    expect(process.env.NEXTAUTH_URL).toBe(appBridge.url)

    // DB row itself has no preset column and stores plain universal fields.
    const alphaRow = await prisma.mcpIntegration.findUniqueOrThrow({ where: { id: alpha.id } })
    expect('preset' in alphaRow).toBe(false)
    expect(alphaRow.upstreamAuthScheme).toBe('OAuth')
    expect(alphaRow.userInfoUrl).toBe(mockA.userInfoUrl)

    // start with flowMode='callback' ALWAYS uses server callback (ignores upstreamRedirectUri)
    // and includes extraAuthParams.
    const startCbRes = await apiRequest(appBridge.url, `/api/admin/mcp/integrations/${alpha.id}/upstream/start`, {
      method: 'POST',
      body: { flowMode: 'callback' },
    })
    const startCb = await expectOkJson<{ authorizeUrl: string; redirectUri: string }>(startCbRes, 'start callback')
    const cbUrl = new URL(startCb.authorizeUrl)
    expect(cbUrl.searchParams.get('redirect_uri')).toBe(`${appBridge.url}/api/admin/mcp/oauth-callback`)
    expect(startCb.redirectUri).toBe(`${appBridge.url}/api/admin/mcp/oauth-callback`)
    expect(cbUrl.searchParams.get('access_type')).toBe('offline')
    expect(cbUrl.searchParams.get('prompt')).toBe('consent')
    expect(cbUrl.searchParams.get('client_id')).toBe('alpha-client')

    // start with flowMode='verification_code' uses upstreamRedirectUri when set...
    const startManualRes = await apiRequest(appBridge.url, `/api/admin/mcp/integrations/${alpha.id}/upstream/start`, {
      method: 'POST',
      body: { flowMode: 'verification_code' },
    })
    const startManual = await expectOkJson<{ authorizeUrl: string; redirectUri: string }>(
      startManualRes,
      'start verification_code',
    )
    expect(new URL(startManual.authorizeUrl).searchParams.get('redirect_uri')).toBe(MANUAL_REDIRECT_URI)
    expect(startManual.redirectUri).toBe(MANUAL_REDIRECT_URI)

    // ...and falls back to server callback when upstreamRedirectUri is reset to '' via PATCH.
    const patchedAlpha = await patchIntegration(appBridge.url, alpha.id, {
      upstreamRedirectUri: '',
      providerAccessUrl: '',
      userInfoUrl: '',
    })
    expect(patchedAlpha.upstreamRedirectUri).toBe('')
    expect(patchedAlpha.providerAccessUrl).toBe('')
    expect(patchedAlpha.userInfoUrl).toBe('')

    const startManualFallbackRes = await apiRequest(
      appBridge.url,
      `/api/admin/mcp/integrations/${alpha.id}/upstream/start`,
      { method: 'POST', body: { flowMode: 'verification_code' } },
    )
    const startManualFallback = await expectOkJson<{ redirectUri: string }>(
      startManualFallbackRes,
      'start verification_code fallback',
    )
    expect(startManualFallback.redirectUri).toBe(`${appBridge.url}/api/admin/mcp/oauth-callback`)

    // Protected OAuth keys cannot be injected through extraAuthParams:
    // API rejects reserved keys with 400 VALIDATION_ERROR, and URL builder skips them defensively.
    const badExtraRes = await apiRequest(appBridge.url, `/api/admin/mcp/integrations/${alpha.id}`, {
      method: 'PATCH',
      body: { extraAuthParams: 'redirect_uri=https://evil.example/steal' },
    })
    expect(badExtraRes.status).toBe(400)
    const badExtraBody = await readJson<{ error: { code: string } }>(badExtraRes)
    expect(badExtraBody.error.code).toBe('VALIDATION_ERROR')

    const pureUrl = new URL('https://provider.example/authorize?redirect_uri=https%3A%2F%2Foriginal.example%2Fcb')
    applyExtraAuthParams(pureUrl, 'redirect_uri=https://evil.example&state=evil\naccess_type=offline')
    expect(pureUrl.searchParams.get('redirect_uri')).toBe('https://original.example/cb')
    expect(pureUrl.searchParams.get('state')).toBeNull()
    expect(pureUrl.searchParams.get('access_type')).toBe('offline')

    // Empty authorizeUrl or tokenUrl -> start fails with MISSING_OAUTH_ENDPOINTS (HTTP 400).
    const noEndpoints = await postUniversalIntegration(appBridge.url, {
      name: 'Без OAuth эндпоинтов',
      upstreamUrl: mockB.mcpUrl,
      oauthClientId: 'no-endpoints-client',
      allowPrivateUpstream: true,
    })
    expect(noEndpoints.upstreamAuthScheme).toBe('Bearer') // schema default is Bearer

    const missingStart = await apiRequest(
      appBridge.url,
      `/api/admin/mcp/integrations/${noEndpoints.id}/upstream/start`,
      { method: 'POST', body: { flowMode: 'callback' } },
    )
    expect(missingStart.status).toBe(400)
    const missingBody = await readJson<{ error: { code: string } }>(missingStart)
    expect(missingBody.error.code).toBe('MISSING_OAUTH_ENDPOINTS')
  })

  it('2. Auto-discovery finds OAuth endpoints, honours oauthBaseUrl and strips OIDC scopes', async () => {
    const mockA = await newMock({ expectedScheme: 'OAuth' })
    const mockB = await newMock({ expectedScheme: 'Bearer' })

    // 1) Discovery by upstreamUrl over real HTTP route + real local mock well-known endpoints.
    const disc1Res = await apiRequest(appBridge.url, '/api/admin/mcp/discover', {
      method: 'POST',
      body: { upstreamUrl: mockA.mcpUrl, allowPrivate: true },
    })
    expect(disc1Res.status).toBe(200)
    const disc1 = await readJson<{
      found: boolean
      authorizeUrl?: string
      tokenUrl?: string
      userInfoUrl?: string
      scopes?: string[]
      message: string
    }>(disc1Res)

    expect(disc1.found).toBe(true)
    expect(disc1.authorizeUrl).toBe(mockA.authorizeUrl)
    expect(disc1.authorizeUrl).toContain(mockA.baseUrl)
    expect(disc1.tokenUrl).toBe(mockA.tokenUrl)
    expect(disc1.tokenUrl).toContain('/token')
    expect(Array.isArray(disc1.scopes)).toBe(true)
    expect(disc1.scopes).toEqual(expect.arrayContaining(['svc:read', 'svc:write']))
    for (const oidcScope of ['openid', 'profile', 'email', 'offline_access']) {
      expect(disc1.scopes).not.toContain(oidcScope)
    }
    // Per contract, discover returns userInfoUrl only for https: userinfo_endpoint;
    // our local loopback mock serves http://127.0.0.1 so userInfoUrl is intentionally omitted here
    // (https userinfo_endpoint discovery is verified with injected transport right below).
    expect(disc1.userInfoUrl).toBeUndefined()

    // 2) Explicit oauthBaseUrl pointing to a DIFFERENT server than upstreamUrl takes priority.
    const disc2Res = await apiRequest(appBridge.url, '/api/admin/mcp/discover', {
      method: 'POST',
      body: { upstreamUrl: mockB.mcpUrl, oauthBaseUrl: mockA.baseUrl, allowPrivate: true },
    })
    expect(disc2Res.status).toBe(200)
    const disc2 = await readJson<{ found: boolean; authorizeUrl?: string; tokenUrl?: string; scopes?: string[] }>(
      disc2Res,
    )
    expect(disc2.found).toBe(true)
    expect(disc2.authorizeUrl).toBe(mockA.authorizeUrl)
    expect(disc2.tokenUrl).toBe(mockA.tokenUrl)
    expect(disc2.scopes).not.toContain('openid')
    expect(disc2.scopes).not.toContain('offline_access')

    // 3) Same discover service with injected transport proves https userinfo_endpoint IS picked up.
    const httpsDiscovered = await discoverUpstreamOAuth(
      { upstreamUrl: 'https://mcp-alpha.example.test/mcp' },
      {
        assertUrlAllowed: async (raw) => new URL(raw),
        fetchSafeText: async (url) => {
          if (url === 'https://mcp-alpha.example.test/.well-known/oauth-protected-resource/mcp') {
            return {
              status: 200,
              headers: new Headers({ 'content-type': 'application/json' }),
              text: JSON.stringify({
                resource: 'https://mcp-alpha.example.test/mcp',
                authorization_servers: ['https://auth-alpha.example.test'],
              }),
              finalUrl: new URL(url),
            }
          }
          if (url === 'https://auth-alpha.example.test/.well-known/oauth-authorization-server') {
            return {
              status: 200,
              headers: new Headers({ 'content-type': 'application/json' }),
              text: JSON.stringify({
                issuer: 'https://auth-alpha.example.test',
                authorization_endpoint: 'https://auth-alpha.example.test/authorize',
                token_endpoint: 'https://auth-alpha.example.test/token',
                userinfo_endpoint: 'https://auth-alpha.example.test/userinfo',
                scopes_supported: ['openid', 'profile', 'email', 'offline_access', 'svc:read', 'svc:write'],
              }),
              finalUrl: new URL(url),
            }
          }
          return {
            status: 404,
            headers: new Headers({ 'content-type': 'application/json' }),
            text: '{}',
            finalUrl: new URL(url),
          }
        },
      },
    )
    expect(httpsDiscovered.found).toBe(true)
    expect(httpsDiscovered.authorizeUrl).toBe('https://auth-alpha.example.test/authorize')
    expect(httpsDiscovered.tokenUrl).toBe('https://auth-alpha.example.test/token')
    expect(httpsDiscovered.userInfoUrl).toBe('https://auth-alpha.example.test/userinfo')
    expect(httpsDiscovered.scopes).toEqual(['svc:read', 'svc:write'])
  })

  it('3. Alpha connects via standard OAuth callback + extraAuthParams + generic userInfoUrl, syncs tools and serves ChatGPT OAuth', async () => {
    expect(process.env.MCP_SECRETS_KEY).toBeUndefined()
    const mockA = await newMock({ expectedScheme: 'OAuth' })
    const mockB = await newMock({ expectedScheme: 'Bearer' })
    mockA.setTools(ALPHA_TOOLS)

    const alpha = await createAlpha(mockA)
    // Also create Beta (no userInfoUrl) to prove Alpha's flow never touches another upstream's profile.
    await createBeta(mockB)

    // Step 1: start standard callback flow.
    const startRes = await apiRequest(appBridge.url, `/api/admin/mcp/integrations/${alpha.id}/upstream/start`, {
      method: 'POST',
      body: { flowMode: 'callback' },
    })
    expect(startRes.status).toBe(200)
    const started = await expectOkJson<{ authorizeUrl: string; redirectUri: string }>(startRes, 'Start Alpha OAuth')

    const authorizeUrl = new URL(started.authorizeUrl)
    expect(authorizeUrl.searchParams.get('access_type')).toBe('offline')
    expect(authorizeUrl.searchParams.get('prompt')).toBe('consent')
    expect(authorizeUrl.searchParams.get('client_id')).toBe('alpha-client')
    expect(authorizeUrl.searchParams.get('code_challenge_method')).toBe('S256')
    const callbackUri = `${appBridge.url}/api/admin/mcp/oauth-callback`
    expect(authorizeUrl.searchParams.get('redirect_uri')).toBe(callbackUri)
    expect(authorizeUrl.searchParams.get('redirect_uri')).not.toBe(MANUAL_REDIRECT_URI)
    expect(authorizeUrl.origin + authorizeUrl.pathname).toBe(mockA.authorizeUrl)

    // Step 2: provider issues authorization code for our PKCE challenge and redirect_uri.
    const state = authorizeUrl.searchParams.get('state')
    const codeChallenge = authorizeUrl.searchParams.get('code_challenge')
    expect(state).toBeTruthy()
    expect(codeChallenge).toBeTruthy()
    const code = mockA.issueCode({ codeChallenge: codeChallenge!, redirectUri: callbackUri })

    // Step 3: hit our public server callback over HTTP with admin session -> 302 to integration page.
    authMock.getServerSession.mockResolvedValue(ADMIN_SESSION)
    const cbRes = await fetch(
      `${appBridge.url}/api/admin/mcp/oauth-callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state!)}`,
      { method: 'GET', redirect: 'manual' },
    )
    expect(cbRes.status).toBe(302)
    const location = cbRes.headers.get('location') || ''
    expect(location).toBe(`${appBridge.url}/admin/mcp/${alpha.id}?upstream=connected`)
    expect(location).toContain('upstream=connected')

    // Tokens exchanged on Alpha's tokenUrl with PKCE verifier.
    expect(mockA.calls.successfulCodeExchanges).toBe(1)
    const codeTokenReq = mockA.calls.tokenRequests.find((r) => r.grantType === 'authorization_code')
    expect(codeTokenReq?.clientId).toBe('alpha-client')

    // Step 4: integration DTO has tokens + profile login fetched ONLY from generic userInfoUrl.
    const detailRes = await apiRequest(appBridge.url, `/api/admin/mcp/integrations/${alpha.id}`)
    const detail = await expectOkJson<{ integration: McpIntegrationDto; tools: McpToolDto[] }>(
      detailRes,
      'GET Alpha detail',
    )
    expect(detail.integration.hasAccessToken).toBe(true)
    expect(detail.integration.hasRefreshToken).toBe(true)
    expect(detail.integration.subjectLogin).toBe('mock-user-login')
    expect(detail.integration.credentialStatus).toBe('active')

    // userInfoUrl called on Alpha with `OAuth <token>` scheme; zero legacy hardcoded login-info or Beta calls.
    expect(mockA.calls.userInfoCallCount).toBeGreaterThanOrEqual(1)
    expect(mockA.calls.loginInfoCalls).toBe(0)
    expect(mockB.calls.userInfoCallCount).toBe(0)
    expect(mockB.calls.loginInfoCalls).toBe(0)

    // Step 5: secrets are encrypted at rest (v1.*) via NEXTAUTH_SECRET HKDF — no MCP_SECRETS_KEY.
    const alphaDb = await prisma.mcpIntegration.findUniqueOrThrow({ where: { id: alpha.id } })
    expect(alphaDb.accessTokenEnc).toBeTruthy()
    expect(alphaDb.refreshTokenEnc).toBeTruthy()
    expect(alphaDb.accessTokenEnc!.startsWith('v1.')).toBe(true)
    expect(alphaDb.refreshTokenEnc!.startsWith('v1.')).toBe(true)
    const plainAccess = decryptSecret(alphaDb.accessTokenEnc!)
    const plainRefresh = decryptSecret(alphaDb.refreshTokenEnc!)
    expect(plainAccess.length).toBeGreaterThan(16)
    expect(plainRefresh.length).toBeGreaterThan(16)
    expect(alphaDb.accessTokenEnc!).not.toContain(plainAccess)
    expect(alphaDb.refreshTokenEnc!).not.toContain(plainRefresh)
    expect(mockA.control.validTokens.has(plainAccess)).toBe(true)
    expect(mockA.calls.receivedUserInfoAuths[0]).toBe(`OAuth ${plainAccess}`)
    expect(mockA.calls.receivedUserInfoAuths[mockA.calls.receivedUserInfoAuths.length - 1]).toBe(
      `OAuth ${plainAccess}`,
    )

    // Step 6: sync tools -> universal verb-after-dot + readOnlyHint classification.
    const synced = await syncTools(appBridge.url, alpha.id)
    expect(synced.tools).toHaveLength(ALPHA_TOOLS.length)
    for (const name of [
      'alpha.list_items',
      'alpha.search_records',
      'alpha.get_record',
      'alpha.read_entry',
      'alpha.find_owner',
      'alpha.delete_everything', // readOnlyHint: true overrides non-verb name
    ]) {
      const t = findTool(synced.tools, name)
      expect(t.isReadOnly).toBe(true)
      expect(t.enabled).toBe(true)
    }
    for (const name of [
      'alpha.create_record', // no annotation + non-read verb -> write
      'alpha.list_but_write_hint', // readOnlyHint: false overrides list_ verb
    ]) {
      const t = findTool(synced.tools, name)
      expect(t.isReadOnly).toBe(false)
      expect(t.enabled).toBe(false)
    }

    // Enable alpha.create_record so we can prove mcp:read scope still hides it.
    await patchTools(appBridge.url, alpha.id, [
      { id: findTool(synced.tools, 'alpha.create_record').id, enabled: true },
    ])

    // Step 7: full ChatGPT-style OAuth 2.1 flow via official MCP SDK with mcp:read scope.
    const provider = new TestOAuthProvider({ consentScopes: ['mcp:read'] })
    const alphaMcpUrl = `${appBridge.url}/mcp/alpha-service`
    await withMcpClient(alphaMcpUrl, provider, async (client) => {
      const listed = await client.listTools()
      const names = listed.tools.map((t) => t.name)
      expect(names).toHaveLength(6)
      expect(names).toEqual(
        expect.arrayContaining([
          'alpha.list_items',
          'alpha.search_records',
          'alpha.get_record',
          'alpha.read_entry',
          'alpha.find_owner',
          'alpha.delete_everything',
        ]),
      )
      expect(names).not.toContain('alpha.create_record')
      expect(names).not.toContain('alpha.list_but_write_hint')

      for (const tool of listed.tools) {
        const schemes = (tool._meta as Record<string, unknown> | undefined)?.securitySchemes as
          | Array<{ type: string; scopes: string[] }>
          | undefined
        expect(Array.isArray(schemes)).toBe(true)
        expect(schemes!.some((s) => s.type === 'oauth2' && s.scopes.includes('mcp:read'))).toBe(true)
      }

      const callResult = await client.callTool({ name: 'alpha.list_items', arguments: { limit: 5 } })
      expect(callResult.isError).not.toBe(true)
      expect(extractContentText(callResult.content)).toContain(MOCK_MESSAGE_MARKER)

      const upstreamCall = mockA.calls.receivedToolCalls.filter((c) => c.name === 'alpha.list_items').pop()
      expect(upstreamCall).toBeDefined()
      expect(upstreamCall!.authHeader).toBe(`OAuth ${plainAccess}`)
      expect(upstreamCall!.authHeader!.startsWith('Bearer ')).toBe(false)
      expect(upstreamCall!.authHeader).not.toContain(provider.tokens()!.access_token)
      // Beta upstream received ZERO tool calls from Alpha's client session.
      expect(mockB.calls.toolCallCount).toBe(0)
    })

    expect(provider.tokens()?.scope).toBe('mcp:read')
    expect(provider.lastIss).toBe(appBridge.url)
  })

  it('4. Beta saves manual access+refresh pair without profile calls and auto-refreshes it before tool call', async () => {
    expect(process.env.MCP_SECRETS_KEY).toBeUndefined()
    const mockB = await newMock({ expectedScheme: 'Bearer' })
    mockB.setTools(BETA_TOOLS)
    const beta = await createBeta(mockB)

    const pair = mockB.issueTokenPair()
    const tokenRes = await apiRequest(appBridge.url, `/api/admin/mcp/integrations/${beta.id}/upstream/token`, {
      method: 'POST',
      body: { accessToken: pair.accessToken, refreshToken: pair.refreshToken },
    })
    expect(tokenRes.status).toBe(200)
    const tokenBody = await readJson<{
      ok: boolean
      integration: McpIntegrationDto
      subjectLogin: string | null
    }>(tokenRes)

    // Key new behavior: manual refreshToken enables auto-refresh (hasRefreshToken === true).
    expect(tokenBody.ok).toBe(true)
    expect(tokenBody.integration.hasAccessToken).toBe(true)
    expect(tokenBody.integration.hasRefreshToken).toBe(true)
    expect(tokenBody.integration.subjectLogin).toBeNull()
    expect(tokenBody.subjectLogin).toBeNull()
    expect(tokenBody.integration.userInfoUrl).toBe('')

    // No profile requests at all because userInfoUrl is empty.
    expect(mockB.calls.userInfoCallCount).toBe(0)
    expect(mockB.calls.loginInfoCalls).toBe(0)

    const savedRow = await prisma.mcpIntegration.findUniqueOrThrow({ where: { id: beta.id } })
    expect(savedRow.accessTokenEnc!.startsWith('v1.')).toBe(true)
    expect(savedRow.refreshTokenEnc!.startsWith('v1.')).toBe(true)
    expect(decryptSecret(savedRow.accessTokenEnc!)).toBe(pair.accessToken)
    expect(decryptSecret(savedRow.refreshTokenEnc!)).toBe(pair.refreshToken)
    expect(savedRow.accessTokenEnc).not.toContain(pair.accessToken)
    expect(savedRow.refreshTokenEnc).not.toContain(pair.refreshToken)

    // Sync Beta tools -> Bearer scheme is used against mockB (sync succeeds only with Bearer header).
    const synced = await syncTools(appBridge.url, beta.id)
    expect(findTool(synced.tools, 'beta.list_tasks').isReadOnly).toBe(true)
    expect(findTool(synced.tools, 'beta.list_tasks').enabled).toBe(true)
    expect(findTool(synced.tools, 'tasks.find_item').isReadOnly).toBe(true)
    expect(findTool(synced.tools, 'tasks.find_item').enabled).toBe(true)
    expect(findTool(synced.tools, 'beta.complete_task').isReadOnly).toBe(false)
    expect(findTool(synced.tools, 'beta.complete_task').enabled).toBe(false)
    expect(mockB.calls.toolsListCount).toBeGreaterThanOrEqual(1)
    expect(mockB.calls.successfulRefreshes).toBe(0) // tokenExpiresAt is null -> no refresh yet
    expect(mockB.calls.userInfoCallCount).toBe(0)

    // Force tokenExpiresAt inside the 5-minute refresh window -> getValidUpstreamToken auto-refreshes.
    await prisma.mcpIntegration.update({
      where: { id: beta.id },
      data: { tokenExpiresAt: new Date(Date.now() + 60_000) },
    })

    const testCallRes = await apiRequest(
      appBridge.url,
      `/api/admin/mcp/integrations/${beta.id}/tools/test-call`,
      { method: 'POST', body: { toolName: 'beta.list_tasks', arguments: { limit: 3 } } },
    )
    expect(testCallRes.status).toBe(200)
    const testCallData = await readJson<{ ok: boolean; result?: unknown }>(testCallRes)
    expect(testCallData.ok).toBe(true)
    expect(JSON.stringify(testCallData.result)).toContain(MOCK_MESSAGE_MARKER)

    // Refresh grant happened at mockB /token with client_id='beta-client' and grant_type=refresh_token.
    expect(mockB.calls.successfulRefreshes).toBe(1)
    const refreshReq = mockB.calls.tokenRequests.find((r) => r.grantType === 'refresh_token')
    expect(refreshReq).toBeDefined()
    expect(refreshReq!.clientId).toBe('beta-client')

    // Rotated tokens persisted encrypted, accessTokenEnc changed and new token used on upstream tools/call.
    const afterRow = await prisma.mcpIntegration.findUniqueOrThrow({ where: { id: beta.id } })
    expect(afterRow.accessTokenEnc).not.toBe(savedRow.accessTokenEnc)
    const newAccess = decryptSecret(afterRow.accessTokenEnc!)
    const newRefresh = decryptSecret(afterRow.refreshTokenEnc!)
    expect(newAccess).not.toBe(pair.accessToken)
    expect(newRefresh).not.toBe(pair.refreshToken)
    expect(mockB.control.validTokens.has(newAccess)).toBe(true)
    expect(afterRow.tokenExpiresAt!.getTime()).toBeGreaterThan(Date.now() + 20 * 60_000)

    const lastTaskCall = mockB.calls.receivedToolCalls.filter((c) => c.name === 'beta.list_tasks').pop()
    expect(lastTaskCall).toBeDefined()
    expect(lastTaskCall!.authHeader).toBe(`Bearer ${newAccess}`)
    // Manual token with no userInfoUrl still never triggered profile fetch after refresh/test-call.
    expect(mockB.calls.userInfoCallCount).toBe(0)

    // Re-saving manual token WITHOUT refreshToken clears stored refresh token (hasRefreshToken -> false).
    const secondPair = mockB.issueTokenPair()
    const reSaveRes = await apiRequest(appBridge.url, `/api/admin/mcp/integrations/${beta.id}/upstream/token`, {
      method: 'POST',
      body: { accessToken: secondPair.accessToken },
    })
    expect(reSaveRes.status).toBe(200)
    const reSaved = await readJson<{ integration: McpIntegrationDto }>(reSaveRes)
    expect(reSaved.integration.hasAccessToken).toBe(true)
    expect(reSaved.integration.hasRefreshToken).toBe(false)
    const afterClearRow = await prisma.mcpIntegration.findUniqueOrThrow({ where: { id: beta.id } })
    expect(afterClearRow.refreshTokenEnc).toBeNull()
    expect(decryptSecret(afterClearRow.accessTokenEnc!)).toBe(secondPair.accessToken)
    expect(mockB.calls.userInfoCallCount).toBe(0)
  })

  it('5. Cross-isolation: Alpha and Beta never share tools or client tokens, scope & enabled filters apply independently', async () => {
    const mockA = await newMock({ expectedScheme: 'OAuth' })
    const mockB = await newMock({ expectedScheme: 'Bearer' })

    // Overlapping tool name `shared.list_common` on both upstreams returns distinguishable text.
    mockA.setTools([
      { name: 'alpha.list_items', inputSchema: { type: 'object', properties: {} } },
      { name: 'alpha.create_item', inputSchema: { type: 'object', properties: {} } },
      { name: 'shared.list_common', inputSchema: { type: 'object', properties: {} } },
    ])
    mockB.setTools([
      { name: 'beta.list_tasks', inputSchema: { type: 'object', properties: {} } },
      { name: 'beta.complete_task', inputSchema: { type: 'object', properties: {} } },
      { name: 'shared.list_common', inputSchema: { type: 'object', properties: {} } },
    ])
    mockA.control.responseTextPrefix = 'ALPHA_ONLY_MARKER '
    mockB.control.responseTextPrefix = 'BETA_ONLY_MARKER '

    const alpha = await createAlpha(mockA)
    const beta = await createBeta(mockB)

    // Connect Alpha via OAuth callback, Beta via manual pair — both end up as plain rows with own tools.
    await connectUpstreamViaCallback(appBridge.url, alpha.id, mockA, 'callback')
    await syncTools(appBridge.url, alpha.id)

    const betaPair = mockB.issueTokenPair()
    await apiRequest(appBridge.url, `/api/admin/mcp/integrations/${beta.id}/upstream/token`, {
      method: 'POST',
      body: { accessToken: betaPair.accessToken, refreshToken: betaPair.refreshToken },
    }).then((r) => expectOkJson(r, 'Beta manual pair'))
    await syncTools(appBridge.url, beta.id)

    // Enable one write tool on Alpha ONLY.
    const alphaDetailBefore = await apiRequest(appBridge.url, `/api/admin/mcp/integrations/${alpha.id}`).then((r) =>
      expectOkJson<{ tools: McpToolDto[] }>(r, 'Alpha tools'),
    )
    await patchTools(appBridge.url, alpha.id, [
      { id: findTool(alphaDetailBefore.tools, 'alpha.create_item').id, enabled: true },
    ])

    // Beta's tools remain untouched by Alpha's patch (beta.complete_task stays disabled).
    const betaDetailAfter = await apiRequest(appBridge.url, `/api/admin/mcp/integrations/${beta.id}`).then((r) =>
      expectOkJson<{ tools: McpToolDto[] }>(r, 'Beta tools'),
    )
    expect(findTool(betaDetailAfter.tools, 'beta.complete_task').enabled).toBe(false)
    expect(findTool(betaDetailAfter.tools, 'beta.complete_task').customized).toBe(false)

    // Alpha read+write client token: sees only Alpha's enabled tools (incl. alpha.create_item, not beta.*).
    const alphaRw = await completeOAuthCodeFlow(appBridge.url, {
      slug: 'alpha-service',
      scope: 'mcp:read mcp:write',
      consentScopes: ['mcp:read', 'mcp:write'],
    })
    const alphaListRes = await mcpPost(
      appBridge.url,
      'alpha-service',
      alphaRw.accessToken,
      rpcListToolsRequest(1),
    )
    expect(alphaListRes.status).toBe(200)
    const alphaNames = toolNames(await readMcpEnvelope(alphaListRes))
    expect(alphaNames).toEqual(
      expect.arrayContaining(['alpha.list_items', 'alpha.create_item', 'shared.list_common']),
    )
    expect(alphaNames).not.toContain('beta.list_tasks')
    expect(alphaNames).not.toContain('beta.complete_task')

    // Calling shared.list_common on Alpha hits ONLY mockA.
    const sharedCallA = await mcpPost(
      appBridge.url,
      'alpha-service',
      alphaRw.accessToken,
      rpcCallToolRequest('shared.list_common', {}, 2),
    )
    const sharedEnvA = await readMcpEnvelope(sharedCallA)
    const sharedTextA = (sharedEnvA.result?.content ?? []).map((c) => c.text || '').join('')
    expect(sharedTextA).toContain('ALPHA_ONLY_MARKER')
    expect(sharedTextA).not.toContain('BETA_ONLY_MARKER')
    expect(mockA.calls.toolCallCounts['shared.list_common']).toBe(1)
    expect(mockB.calls.toolCallCounts['shared.list_common'] ?? 0).toBe(0)
    expect(mockA.calls.receivedToolCalls.at(-1)?.authHeader?.startsWith('OAuth ')).toBe(true)

    // Audience isolation: Alpha's token gets 401 on Beta's MCP endpoint (and vice versa).
    const crossAB = await mcpPost(appBridge.url, 'beta-service', alphaRw.accessToken, rpcListToolsRequest(3))
    expect(crossAB.status).toBe(401)
    expect(crossAB.headers.get('www-authenticate')).toContain('invalid_token')
    expect(mockB.calls.toolCallCount).toBe(0) // never reached upstream

    const betaToken = await completeOAuthCodeFlow(appBridge.url, {
      slug: 'beta-service',
      scope: 'mcp:read',
      consentScopes: ['mcp:read'],
    })
    const crossBA = await mcpPost(appBridge.url, 'alpha-service', betaToken.accessToken, rpcListToolsRequest(4))
    expect(crossBA.status).toBe(401)

    // Beta's own read token sees only Beta's enabled read tools and calls mockB with Bearer.
    const betaListRes = await mcpPost(appBridge.url, 'beta-service', betaToken.accessToken, rpcListToolsRequest(5))
    expect(betaListRes.status).toBe(200)
    const betaNames = toolNames(await readMcpEnvelope(betaListRes))
    expect(betaNames).toEqual(expect.arrayContaining(['beta.list_tasks', 'shared.list_common']))
    expect(betaNames).not.toContain('beta.complete_task')
    expect(betaNames).not.toContain('alpha.list_items')
    expect(betaNames).not.toContain('alpha.create_item')

    const sharedCallB = await mcpPost(
      appBridge.url,
      'beta-service',
      betaToken.accessToken,
      rpcCallToolRequest('shared.list_common', {}, 6),
    )
    const sharedEnvB = await readMcpEnvelope(sharedCallB)
    const sharedTextB = (sharedEnvB.result?.content ?? []).map((c) => c.text || '').join('')
    expect(sharedTextB).toContain('BETA_ONLY_MARKER')
    expect(mockB.calls.toolCallCounts['shared.list_common']).toBe(1)
    expect(mockA.calls.toolCallCounts['shared.list_common']).toBe(1) // unchanged
    expect(mockB.calls.receivedToolCalls.at(-1)?.authHeader).toBe(`Bearer ${betaPair.accessToken}`)
    // Beta still never fetched a profile (userInfoUrl is empty).
    expect(mockB.calls.userInfoCallCount).toBe(0)
  })

  it('6. Identical template-like names/fields do not make integrations special (universal heuristic on mail.* tools & manual code)', async () => {
    const mockB = await newMock({ expectedScheme: 'Bearer' })
    const mockC = await newMock({ expectedScheme: 'Bearer' })

    // Both records use the exact display name of a built-in form template, with Bearer scheme.
    // Backend must treat them as two ordinary integrations (no preset factories, no OAuth scheme override).
    const commonFields = {
      name: 'Яндекс Почта',
      upstreamAuthScheme: 'Bearer',
      oauthClientId: '',
      allowPrivateUpstream: true,
      enabled: true,
    }
    const m1 = await postUniversalIntegration(appBridge.url, {
      ...commonFields,
      upstreamUrl: mockB.mcpUrl,
    })
    const m2 = await postUniversalIntegration(appBridge.url, {
      ...commonFields,
      upstreamUrl: mockC.mcpUrl,
    })

    expect(m1.id).not.toBe(m2.id)
    expect(m1.slug).not.toBe(m2.slug)
    for (const dto of [m1, m2]) {
      expect('preset' in dto).toBe(false)
      expect(dto.name).toBe('Яндекс Почта')
      expect(dto.upstreamAuthScheme).toBe('Bearer')
      expect(dto.userInfoUrl).toBe('')
      expect(dto.upstreamRedirectUri).toBe('')
    }

    // Connect m1 via universal manual code flow (flowMode='verification_code') using custom upstreamRedirectUri.
    await patchIntegration(appBridge.url, m1.id, {
      upstreamRedirectUri: MANUAL_REDIRECT_URI,
      authorizeUrl: mockB.authorizeUrl,
      tokenUrl: mockB.tokenUrl,
      oauthClientId: 'manual-code-client',
    })
    const { authorizeUrl: manualAuthUrl } = await connectUpstreamViaCallback(
      appBridge.url,
      m1.id,
      mockB,
      'verification_code',
    )
    expect(new URL(manualAuthUrl).searchParams.get('redirect_uri')).toBe(MANUAL_REDIRECT_URI)
    const m1Detail = await apiRequest(appBridge.url, `/api/admin/mcp/integrations/${m1.id}`).then((r) =>
      expectOkJson<{ integration: McpIntegrationDto }>(r, 'm1 after manual code'),
    )
    expect(m1Detail.integration.hasAccessToken).toBe(true)
    expect(m1Detail.integration.hasRefreshToken).toBe(true)
    // userInfoUrl is empty -> subjectLogin stays null even after code exchange, zero profile calls.
    expect(m1Detail.integration.subjectLogin).toBeNull()
    expect(mockB.calls.userInfoCallCount).toBe(0)
    expect(mockB.calls.loginInfoCalls).toBe(0)

    // Connect m2 with plain manual access token -> also universal Bearer path.
    const m2Token = mockC.issueAccessToken()
    const m2TokenRes = await apiRequest(appBridge.url, `/api/admin/mcp/integrations/${m2.id}/upstream/token`, {
      method: 'POST',
      body: { accessToken: m2Token },
    })
    expect(m2TokenRes.status).toBe(200)
    const m2Saved = await readJson<{ integration: McpIntegrationDto }>(m2TokenRes)
    expect(m2Saved.integration.hasAccessToken).toBe(true)
    expect(m2Saved.integration.hasRefreshToken).toBe(false)
    expect(m2Saved.integration.subjectLogin).toBeNull()

    // Default 13-tool fixture (7 read + 6 write): identical universal verb heuristic on BOTH records.
    const s1 = await syncTools(appBridge.url, m1.id)
    const s2 = await syncTools(appBridge.url, m2.id)
    for (const tools of [s1.tools, s2.tools]) {
      const readTools = tools.filter((t) => t.isReadOnly)
      const writeTools = tools.filter((t) => !t.isReadOnly)
      expect(readTools).toHaveLength(7)
      expect(writeTools).toHaveLength(6)
      expect(readTools.every((t) => t.enabled)).toBe(true)
      expect(writeTools.every((t) => !t.enabled)).toBe(true)
    }

    // And plain_tool (no annotations, non-read verb prefix) is fail-closed to write/disabled by verb heuristic.
    expect(mockB.calls.userInfoCallCount).toBe(0)
    expect(mockC.calls.userInfoCallCount).toBe(0)
    expect(mockB.calls.loginInfoCalls).toBe(0)
    expect(mockC.calls.loginInfoCalls).toBe(0)
  })
})
