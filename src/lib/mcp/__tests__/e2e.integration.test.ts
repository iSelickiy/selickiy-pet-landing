import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import pg from 'pg'
import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from '@/generated/prisma/client'
import { OAuthMetadataSchema, OAuthProtectedResourceMetadataSchema } from '@modelcontextprotocol/sdk/shared/auth.js'
import { prisma } from '@/lib/prisma'
import { decryptSecret } from '@/lib/mcp/crypto'
import type { McpIntegrationDto } from '@/lib/mcp/types'
import { startAppBridge } from '@/test-utils/appRouter'
import { cleanMcpTables } from '@/test-utils/cleanup'
import {
  MOCK_CUSTOM_TOOLS,
  MOCK_MESSAGE_MARKER,
  startMockUpstream,
  type MockUpstreamHandle,
} from '@/test-utils/mockUpstream'
import {
  connectWithBearerToken,
  TestOAuthProvider,
  withMcpClient,
} from '@/test-utils/testClientProvider'
import {
  apiRequest,
  extractContentText,
  mcpPost,
  readJson,
  readMcpEnvelope,
  resultText,
  rpcCallToolRequest,
  rpcListToolsRequest,
  toolNames,
} from '@/test-utils/testHttp'
import {
  connectUpstreamViaCallback,
  createGenericIntegration,
  createTestIntegration,
  createYandexIntegration,
  expectOkJson,
  findTool,
  getIntegrationDetail,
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

describe('MCP OAuth Proxy — E2E integration (real PostgreSQL + node:http bridge)', () => {
  let appBridge: { url: string; close: () => Promise<void> }
  let mocks: MockUpstreamHandle[]

  async function newMock(opts?: Parameters<typeof startMockUpstream>[0]): Promise<MockUpstreamHandle> {
    const mock = await startMockUpstream(opts)
    mocks.push(mock)
    return mock
  }

  beforeEach(async () => {
    await cleanMcpTables()
    authMock.getServerSession.mockReset()
    authMock.getServerSession.mockResolvedValue(ADMIN_SESSION)
    process.env.ADMIN_EMAILS = 'admin@example.com'
    process.env.MCP_OAUTH_ADMIN_EMAILS = ''
    mocks = []
    appBridge = await startAppBridge()
  })

  afterEach(async () => {
    for (const mock of mocks.splice(0)) {
      await mock.close().catch(() => {})
    }
    await appBridge?.close().catch(() => {})
    authMock.getServerSession.mockReset()
    authMock.getServerSession.mockResolvedValue(ADMIN_SESSION)
    await cleanMcpTables()
  })

  describe('Harness & Discovery / 401', () => {
    it('harness works: PostgreSQL is portfolio_test, mockUpstream OAuth + MCP and offline fetch guard intercept Yandex hosts', async () => {
      expect(process.env.DATABASE_URL).toContain('/portfolio_test')
      expect(new URL(process.env.DATABASE_URL!).pathname.replace(/^\//, '')).toMatch(/_test$/)
      expect(process.env.MCP_SECRETS_KEY).toBeUndefined()
      expect(process.env.MCP_OAUTH_ISSUER).toBeUndefined()
      expect(process.env.NEXTAUTH_URL).toBe(appBridge.url)

      const mock = await newMock()
      mock.control.validTokens.add('manual-token-abcdef123456')

      // Direct MCP Streamable HTTP against mockUpstream (SDK transport compatibility, plain JSON response)
      const initRes = await fetch(mock.mcpUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } },
        }),
      })
      expect(initRes.status).toBe(200)
      const initBody = await readMcpEnvelope(initRes)
      expect(initBody.result?.serverInfo).toBeDefined()

      const listOk = await fetch(mock.mcpUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: 'OAuth manual-token-abcdef123456',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      })
      expect(listOk.status).toBe(200)
      const listBody = await readMcpEnvelope(listOk)
      expect(toolNames(listBody)).toContain('mail.list_folders')

      // Invalid token on tools/list -> 401 JSON-RPC error WITHOUT WWW-Authenticate (like Yandex)
      const listBad = await fetch(mock.mcpUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: 'OAuth totally-wrong-token',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }),
      })
      expect(listBad.status).toBe(401)
      expect(listBad.headers.get('www-authenticate')).toBeNull()
      const badBody = await readMcpEnvelope(listBad)
      expect(badBody.error?.code).toBe(-32001)

      // login.yandex.ru is transparently redirected to local mockUpstream (zero real network calls)
      const profile = await fetch('https://login.yandex.ru/info?format=json', {
        headers: { Authorization: 'OAuth manual-token-abcdef123456' },
      })
      expect(profile.status).toBe(200)
      const profileJson = await readJson<{ login: string }>(profile)
      expect(profileJson.login).toBe('igor-test')
      expect(mock.calls.loginInfoCalls).toBe(1)

      // Arbitrary non-loopback external URL is blocked by offline guard
      await expect(fetch('https://example.com/some-external-resource')).rejects.toThrow(/Offline guard blocked/)
    })

    it('GET /.well-known/oauth-authorization-server returns valid RFC 8414 metadata with issuer, S256, iss and no openid', async () => {
      const res = await fetch(`${appBridge.url}/.well-known/oauth-authorization-server`, { redirect: 'manual' })
      expect(res.status).toBe(200)
      expect(res.headers.get('cache-control')).toContain('no-store')
      const body = await readJson<Record<string, unknown>>(res)

      const parsed = OAuthMetadataSchema.safeParse(body)
      expect(parsed.success).toBe(true)

      expect(body.issuer).toBe(appBridge.url)
      expect(String(body.issuer).endsWith('/')).toBe(false)
      expect(body.code_challenge_methods_supported).toEqual(expect.arrayContaining(['S256']))
      expect(body.authorization_response_iss_parameter_supported).toBe(true)
      expect(body.registration_endpoint).toBe(`${appBridge.url}/oauth/register`)
      expect(body.authorization_endpoint).toBe(`${appBridge.url}/oauth/authorize`)
      expect(body.token_endpoint).toBe(`${appBridge.url}/oauth/token`)
      expect(body.revocation_endpoint).toBe(`${appBridge.url}/oauth/revoke`)
      expect(body.response_types_supported).toEqual(['code'])
      expect(body.grant_types_supported).toEqual(expect.arrayContaining(['authorization_code', 'refresh_token']))
      expect(body.token_endpoint_auth_methods_supported).toEqual(
        expect.arrayContaining(['none', 'client_secret_basic', 'client_secret_post']),
      )
      const scopes = body.scopes_supported as string[]
      expect(scopes).toEqual(expect.arrayContaining(['mcp:read', 'mcp:write']))
      expect(scopes.some((s) => s.startsWith('openid'))).toBe(false)
      expect(body.client_id_metadata_document_supported).not.toBe(true)
    })

    it('PRM root and path-inserted PRM are valid RFC 9728; unknown slug returns 404', async () => {
      // Root PRM works even before any integration exists (default fallback resource)
      const rootRes = await fetch(`${appBridge.url}/.well-known/oauth-protected-resource`)
      expect(rootRes.status).toBe(200)
      const rootBody = await rootRes.json()
      expect(OAuthProtectedResourceMetadataSchema.safeParse(rootBody).success).toBe(true)

      const { integration } = await createYandexIntegration(appBridge.url, await newMock())
      const prmPath = `/.well-known/oauth-protected-resource/mcp/${integration.slug}`
      const res = await fetch(`${appBridge.url}${prmPath}`)
      expect(res.status).toBe(200)
      expect(res.headers.get('cache-control')).toContain('no-store')
      const body = await readJson<Record<string, unknown>>(res)
      expect(OAuthProtectedResourceMetadataSchema.safeParse(body).success).toBe(true)
      expect(body.resource).toBe(`${appBridge.url}/mcp/${integration.slug}`)
      expect(body.authorization_servers).toContain(appBridge.url)
      expect(body.scopes_supported).toEqual(expect.arrayContaining(['mcp:read', 'mcp:write']))
      expect(body.bearer_methods_supported).toContain('header')

      const missing = await fetch(`${appBridge.url}/.well-known/oauth-protected-resource/mcp/does-not-exist-slug`)
      expect(missing.status).toBe(404)
    })

    it('MCP /mcp/<slug> without token returns 401 + WWW-Authenticate + CORS; OPTIONS preflight 204; unknown slug 404', async () => {
      const { integration } = await createYandexIntegration(appBridge.url, await newMock())

      const res = await mcpPost(appBridge.url, integration.slug, null, rpcListToolsRequest(1))
      expect(res.status).toBe(401)
      const wwwAuth = res.headers.get('www-authenticate') || ''
      const expectedPrm = `${appBridge.url}/.well-known/oauth-protected-resource/mcp/${integration.slug}`
      expect(wwwAuth).toContain(`resource_metadata="${expectedPrm}"`)
      expect(wwwAuth).not.toContain('scope=')
      expect(wwwAuth).not.toContain('mcp:write')
      expect(res.headers.get('access-control-allow-origin')).toBe('*')
      expect(res.headers.get('cache-control')).toContain('no-store')
      expect(res.headers.get('content-type')).toContain('application/json')

      const preflight = await fetch(`${appBridge.url}/mcp/${integration.slug}`, {
        method: 'OPTIONS',
        headers: { Origin: 'https://chatgpt.com', 'Access-Control-Request-Method': 'POST' },
      })
      expect(preflight.status).toBe(204)
      expect(preflight.headers.get('access-control-allow-origin')).toBe('*')
      expect(preflight.headers.get('access-control-allow-methods')).toContain('POST')
      expect(preflight.headers.get('access-control-allow-headers')).toContain('Authorization')

      const unknown = await mcpPost(appBridge.url, 'no-such-slug-xyz', null, rpcListToolsRequest(1))
      expect(unknown.status).toBe(404)
    })
  })

  describe('OAuth E2E with official MCP SDK (universal integrations)', () => {
    it('OAuth-scheme integration: DCR + PKCE S256 + read-only consent via official SDK -> filtered tools & OAuth upstream auth header', async () => {
      const mock = await newMock()
      const { integration, upstreamToken } = await createYandexIntegration(appBridge.url, mock)
      expect(integration.upstreamAuthScheme).toBe('OAuth')
      expect('preset' in integration).toBe(false)
      expect(process.env.MCP_SECRETS_KEY).toBeUndefined()

      const mcpUrl = `${appBridge.url}/mcp/${integration.slug}`
      const provider = new TestOAuthProvider({ consentScopes: ['mcp:read'] })

      await withMcpClient(mcpUrl, provider, async (client) => {
        const listed = await client.listTools()
        const names = listed.tools.map((t) => t.name)
        expect(names).toHaveLength(7) // 7 read tools enabled by default out of 13 upstream tools
        expect(names).toContain('mail.list_folders')
        expect(names).toContain('mail.read_message')
        expect(names).not.toContain('mail.create_draft')
        expect(names).not.toContain('mail.delete_message')

        for (const tool of listed.tools) {
          expect(tool.inputSchema.type).toBe('object')
          const schemes = (tool._meta as Record<string, unknown> | undefined)?.securitySchemes as
            | Array<{ type: string; scopes: string[] }>
            | undefined
          expect(schemes).toBeDefined()
          expect(Array.isArray(schemes)).toBe(true)
          expect(schemes!.some((s) => s.type === 'oauth2' && s.scopes.includes('mcp:read'))).toBe(true)
        }

        const callResult = await client.callTool({ name: 'mail.list_folders', arguments: {} })
        expect(callResult.isError).not.toBe(true)
        expect(extractContentText(callResult.content)).toContain(MOCK_MESSAGE_MARKER)

        const lastUpstreamCall = mock.calls.receivedToolCalls.filter((c) => c.name === 'mail.list_folders').pop()
        expect(lastUpstreamCall).toBeDefined()
        expect(lastUpstreamCall!.authHeader).toBe(`OAuth ${upstreamToken}`)
        expect(lastUpstreamCall!.authHeader).not.toContain(provider.tokens()!.access_token)
      })

      const tokens = provider.tokens()
      expect(tokens).toBeDefined()
      expect(tokens!.access_token).toBeTruthy()
      expect(tokens!.refresh_token).toBeTruthy()
      expect(tokens!.scope).toContain('mcp:read')
      expect(tokens!.scope).not.toContain('mcp:write')
      expect(provider.lastIss).toBe(appBridge.url)
      expect(String(provider.lastIss).endsWith('/')).toBe(false)
      expect(provider.clientInformation()?.client_id).toBeTruthy()
    })

    it('Generic upstream: annotations classification (readOnlyHint, fail-closed plain tool), Bearer scheme and tools sync', async () => {
      const mock = await newMock({ expectedScheme: 'Bearer' })
      mock.setTools([MOCK_CUSTOM_TOOLS.customReadTool, MOCK_CUSTOM_TOOLS.customWriteTool, MOCK_CUSTOM_TOOLS.plainTool])

      const { integration, tools, upstreamToken } = await createGenericIntegration(appBridge.url, mock, {
        slug: 'generic-bearer',
        scheme: 'Bearer',
      })

      const readTool = findTool(tools, 'custom_read_tool')
      const writeTool = findTool(tools, 'custom_write_tool')
      const plainTool = findTool(tools, 'plain_tool')

      expect(readTool.isReadOnly).toBe(true)
      expect(readTool.enabled).toBe(true)
      expect(writeTool.isReadOnly).toBe(false)
      expect(writeTool.enabled).toBe(false)
      expect(plainTool.isReadOnly).toBe(false)
      expect(plainTool.enabled).toBe(false)

      await patchTools(appBridge.url, integration.id, [{ id: writeTool.id, enabled: true }])
      await patchIntegration(appBridge.url, integration.id, { defaultScopes: 'mcp:read mcp:write' })

      const provider = new TestOAuthProvider({ consentScopes: ['mcp:read', 'mcp:write'] })
      await withMcpClient(`${appBridge.url}/mcp/${integration.slug}`, provider, async (client) => {
        const listed = await client.listTools()
        const names = listed.tools.map((t) => t.name)
        expect(names).toEqual(expect.arrayContaining(['custom_read_tool', 'custom_write_tool']))
        expect(names).not.toContain('plain_tool')

        const writeResult = await client.callTool({ name: 'custom_write_tool', arguments: { value: 'x' } })
        expect(writeResult.isError).not.toBe(true)

        const lastCall = mock.calls.receivedToolCalls.find((c) => c.name === 'custom_write_tool')
        expect(lastCall).toBeDefined()
        expect(lastCall!.authHeader).toBe(`Bearer ${upstreamToken}`)
      })
    })

    it('Enable/disable toggles via Admin API PATCH tools control visibility for read and write scopes independently', async () => {
      const mock = await newMock()
      const { integration, tools } = await createYandexIntegration(appBridge.url, mock, {
        defaultScopes: 'mcp:read mcp:write',
      })

      const createDraft = findTool(tools, 'mail.create_draft')
      const listFolders = findTool(tools, 'mail.list_folders')
      const deleteMessage = findTool(tools, 'mail.delete_message')
      expect(createDraft.enabled).toBe(false) // write disabled by default (readOnlyHint=false)
      expect(listFolders.enabled).toBe(true)

      const updated = await patchTools(appBridge.url, integration.id, [
        { id: createDraft.id, enabled: true },
        { id: listFolders.id, enabled: true },
      ])
      expect(updated.find((t) => t.id === createDraft.id)?.customized).toBe(true)

      // Read-only token cannot see enabled write tool even though enabled=true
      const readOnlyProvider = new TestOAuthProvider({ consentScopes: ['mcp:read'] })
      await withMcpClient(`${appBridge.url}/mcp/${integration.slug}`, readOnlyProvider, async (client) => {
        const names = (await client.listTools()).tools.map((t) => t.name)
        expect(names).toContain('mail.list_folders')
        expect(names).not.toContain('mail.create_draft')
      })

      // Read+write token sees both enabled tools, still not disabled mail.delete_message
      const rwProvider = new TestOAuthProvider({ consentScopes: ['mcp:read', 'mcp:write'] })
      await withMcpClient(`${appBridge.url}/mcp/${integration.slug}`, rwProvider, async (client) => {
        const namesBefore = (await client.listTools()).tools.map((t) => t.name)
        expect(namesBefore).toEqual(expect.arrayContaining(['mail.list_folders', 'mail.create_draft']))
        expect(namesBefore).not.toContain('mail.delete_message')

        const okWrite = await client.callTool({ name: 'mail.create_draft', arguments: { subject: 'Draft 1' } })
        expect(okWrite.isError).not.toBe(true)

        // Owner disables mail.list_folders -> disappears immediately even with mcp:read+mcp:write
        await patchTools(appBridge.url, integration.id, [{ id: listFolders.id, enabled: false }])
        const namesAfter = (await client.listTools()).tools.map((t) => t.name)
        expect(namesAfter).not.toContain('mail.list_folders')
        expect(namesAfter).toContain('mail.create_draft')
      })

      // PATCH tools rejects a tool id belonging to a DIFFERENT integration
      const { integration: other } = await createGenericIntegration(
        appBridge.url,
        await newMock({ expectedScheme: 'Bearer' }),
        { slug: 'other-tools' },
      )
      const otherDetail = await getIntegrationDetail(appBridge.url, other.id)
      const foreignToolId = otherDetail.tools[0].id
      const crossRes = await apiRequest(appBridge.url, `/api/admin/mcp/integrations/${integration.id}/tools`, {
        method: 'PATCH',
        body: { updates: [{ id: foreignToolId, enabled: false }] },
      })
      expect([400, 404]).toContain(crossRes.status)
      expect(deleteMessage.id).toBeTruthy()
    })

    it('Admin test-call can invoke a disabled tool, while MCP clients get isError without calling upstream', async () => {
      const mock = await newMock()
      const { integration } = await createYandexIntegration(appBridge.url, mock, {
        defaultScopes: 'mcp:read mcp:write',
      })

      const testCallRes = await apiRequest(
        appBridge.url,
        `/api/admin/mcp/integrations/${integration.id}/tools/test-call`,
        { method: 'POST', body: { toolName: 'mail.delete_message', arguments: { message_id: 'msg-42' } } },
      )
      expect(testCallRes.status).toBe(200)
      const testBody = await readJson<{ ok: boolean; result?: unknown; kind?: string }>(testCallRes)
      expect(testBody.ok).toBe(true)
      expect(JSON.stringify(testBody.result)).toContain(MOCK_MESSAGE_MARKER)
      expect(mock.calls.toolCallCounts['mail.delete_message']).toBe(1)

      // Client token has BOTH scopes, but tool is still enabled=false
      const { accessToken } = await completeOAuthCodeFlow(appBridge.url, {
        slug: integration.slug,
        scope: 'mcp:read mcp:write',
        consentScopes: ['mcp:read', 'mcp:write'],
      })

      const mcpRes = await mcpPost(
        appBridge.url,
        integration.slug,
        accessToken,
        rpcCallToolRequest('mail.delete_message', { message_id: 'msg-43' }, 77),
      )
      expect(mcpRes.status).toBe(200)
      expect(mcpRes.headers.get('www-authenticate')).toBeNull()
      const envelope = await readMcpEnvelope(mcpRes)
      expect(envelope.result?.isError).toBe(true)
      expect(resultText(envelope)).toMatch(/отключ/i)
      expect(envelope.result?._meta?.['mcp/www_authenticate']).toBeUndefined()
      // Upstream received ZERO additional calls for disabled tool
      expect(mock.calls.toolCallCounts['mail.delete_message']).toBe(1)
    })

    it('Scope challenge insufficient_scope: http403 mode (403 + WWW-Authenticate) and tool_meta mode (200 + _meta)', async () => {
      const mock = await newMock()
      const { integration, tools } = await createYandexIntegration(appBridge.url, mock)
      await patchTools(appBridge.url, integration.id, [{ id: findTool(tools, 'mail.create_draft').id, enabled: true }])

      const { accessToken } = await completeOAuthCodeFlow(appBridge.url, {
        slug: integration.slug,
        scope: 'mcp:read',
        consentScopes: ['mcp:read'],
      })

      const http403Res = await mcpPost(
        appBridge.url,
        integration.slug,
        accessToken,
        rpcCallToolRequest('mail.create_draft', { subject: 's' }, 101),
      )
      expect(http403Res.status).toBe(403)
      const wwwAuth = http403Res.headers.get('www-authenticate') || ''
      expect(wwwAuth).toContain('error="insufficient_scope"')
      const scopeMatch = /scope="([^"]+)"/.exec(wwwAuth)
      expect(scopeMatch).toBeTruthy()
      const challengedScopes = scopeMatch![1].split(/\s+/)
      expect(challengedScopes).toEqual(expect.arrayContaining(['mcp:read', 'mcp:write']))
      expect(wwwAuth).toContain(`resource_metadata="${appBridge.url}/.well-known/oauth-protected-resource/mcp/${integration.slug}"`)
      const errBody = await readJson<{ error: string }>(http403Res)
      expect(errBody.error).toBe('insufficient_scope')
      expect(mock.calls.toolCallCounts['mail.create_draft'] ?? 0).toBe(0)

      // Switch to tool_meta via settings API
      const settingsRes = await apiRequest(appBridge.url, '/api/admin/mcp/settings', {
        method: 'POST',
        body: { scopeChallengeMode: 'tool_meta' },
      })
      expect(settingsRes.status).toBe(200)

      const toolMetaRes = await mcpPost(
        appBridge.url,
        integration.slug,
        accessToken,
        rpcCallToolRequest('mail.create_draft', { subject: 's' }, 102),
      )
      expect(toolMetaRes.status).toBe(200)
      expect(toolMetaRes.headers.get('www-authenticate')).toBeNull()
      const metaEnvelope = await readMcpEnvelope(toolMetaRes)
      expect(metaEnvelope.id).toBe(102)
      expect(metaEnvelope.result?.isError).toBe(true)
      const metaHeader = metaEnvelope.result?._meta?.['mcp/www_authenticate'] as string[] | undefined
      expect(metaHeader).toBeDefined()
      const metaString = Array.isArray(metaHeader) ? metaHeader.join(' ') : String(metaHeader)
      expect(metaString).toContain('error="insufficient_scope"')
      expect(metaString).toContain('resource_metadata=')
      expect(metaString).toContain('mcp:write')
      expect(metaString).not.toMatch(/^'/)
      expect(mock.calls.toolCallCounts['mail.create_draft'] ?? 0).toBe(0)

      // Same token still calls read tool fine
      const readCall = await mcpPost(appBridge.url, integration.slug, accessToken, rpcCallToolRequest('mail.list_folders', {}, 103))
      expect(readCall.status).toBe(200)
      const readEnvelope = await readMcpEnvelope(readCall)
      expect(readEnvelope.result?.isError).not.toBe(true)
      expect(resultText(readEnvelope)).toContain(MOCK_MESSAGE_MARKER)
    })
  })

  describe('Upstream OAuth connection, refresh and failure semantics', () => {
    it('Admin OAuth upstream connect via HTTP callback (PKCE verified) and manual verification_code flow without attemptId', async () => {
      const mock = await newMock()
      const createRes = await apiRequest(appBridge.url, '/api/admin/mcp/integrations', {
        method: 'POST',
        body: {
          name: 'Callback PKCE Service',
          upstreamUrl: mock.mcpUrl,
          allowPrivateUpstream: true,
          upstreamAuthScheme: 'OAuth',
          oauthClientId: 'e2e-callback-client',
          authorizeUrl: mock.authorizeUrl,
          tokenUrl: mock.tokenUrl,
          preset: 'yandex-mail', // legacy/unknown JSON key must be ignored and stripped from DTO/DB
        },
      })
      expect(createRes.status).toBe(201)
      const { integration } = await expectOkJson<{ integration: McpIntegrationDto }>(createRes, 'Create universal integration')
      expect('preset' in integration).toBe(false)
      expect(integration.slug).not.toBe('yandex-mail')
      expect(integration.oauthClientId).toBe('e2e-callback-client')
      await patchIntegration(appBridge.url, integration.id, { enabled: true })

      // 1) flowMode: 'callback'
      const { authorizeUrl, code, state } = await connectUpstreamViaCallback(
        appBridge.url,
        integration.id,
        mock,
        'callback',
      )
      const authUrlObj = new URL(authorizeUrl)
      expect(authUrlObj.searchParams.get('code_challenge_method')).toBe('S256')
      expect(authUrlObj.searchParams.get('redirect_uri')).toBe(`${appBridge.url}/api/admin/mcp/oauth-callback`)

      const rowAfterCallback = await prisma.mcpIntegration.findUniqueOrThrow({ where: { id: integration.id } })
      expect(rowAfterCallback.accessTokenEnc).toBeTruthy()
      expect(rowAfterCallback.refreshTokenEnc).toBeTruthy()
      const plainAccess = decryptSecret(rowAfterCallback.accessTokenEnc!)
      expect(mock.control.validTokens.has(plainAccess)).toBe(true)
      expect(rowAfterCallback.accessTokenEnc).not.toContain(plainAccess)
      expect(rowAfterCallback.refreshTokenEnc).not.toContain('mock_up_rt_')
      expect(rowAfterCallback.credentialStatus).toBe('active')
      expect(mock.calls.successfulCodeExchanges).toBe(1)

      // Replay same callback state+code -> redirect with upstreamError, NO second token exchange
      const replayRes = await apiRequest(
        appBridge.url,
        `/api/admin/mcp/oauth-callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`,
      )
      expect(replayRes.status).toBe(302)
      const replayLocation = replayRes.headers.get('location') || ''
      expect(replayLocation).toContain('upstreamError=')
      expect(replayLocation).not.toContain('upstream=connected')
      expect(mock.calls.codeExchanges).toBe(1)
      expect(mock.calls.successfulCodeExchanges).toBe(1)

      // 2) flowMode: 'verification_code' -> POST complete-code WITHOUT attemptId
      await connectUpstreamViaCallback(appBridge.url, integration.id, mock, 'verification_code')
      expect(mock.calls.successfulCodeExchanges).toBe(2)
      await syncTools(appBridge.url, integration.id)

      // Upstream access token obtained via OAuth is actually used for MCP tools/list
      const { accessToken } = await completeOAuthCodeFlow(appBridge.url, {
        slug: integration.slug,
        scope: 'mcp:read',
      })
      const listRes = await mcpPost(appBridge.url, integration.slug, accessToken, rpcListToolsRequest(5))
      expect(listRes.status).toBe(200)
      expect(toolNames(await readMcpEnvelope(listRes))).toContain('mail.list_folders')
    })

    it('Invalid manual upstream token is rejected with 400 and old working token stays intact and functional', async () => {
      const mock = await newMock()
      const { integration, upstreamToken } = await createYandexIntegration(appBridge.url, mock)

      const before = await prisma.mcpIntegration.findUniqueOrThrow({ where: { id: integration.id } })
      const badRes = await apiRequest(appBridge.url, `/api/admin/mcp/integrations/${integration.id}/upstream/token`, {
        method: 'POST',
        body: { accessToken: 'totally-invalid-upstream-token-000000' },
      })
      expect(badRes.status).toBe(400)
      const badBody = await readJson<{ error?: { code: string } }>(badRes)
      expect(badBody.error).toBeDefined()

      const after = await prisma.mcpIntegration.findUniqueOrThrow({ where: { id: integration.id } })
      expect(after.accessTokenEnc).toBe(before.accessTokenEnc)
      expect(decryptSecret(after.accessTokenEnc!)).toBe(upstreamToken)
      expect(after.upstreamMode).toBe(before.upstreamMode)

      // Old token still works end-to-end
      const { accessToken } = await completeOAuthCodeFlow(appBridge.url, { slug: integration.slug })
      const { client } = await connectWithBearerToken(`${appBridge.url}/mcp/${integration.slug}`, accessToken)
      try {
        const listed = await client.listTools()
        expect(listed.tools.map((t) => t.name)).toContain('mail.list_folders')
      } finally {
        await client.close().catch(() => {})
      }
    })

    it('Upstream token auto-refresh near expiry rotates encrypted upstream tokens and increments tokenExpiresAt', async () => {
      const mock = await newMock()
      const { integration } = await createTestIntegration(appBridge.url, mock, {
        name: 'Auto Refresh OAuth Service',
        scheme: 'OAuth',
        sync: false,
        upstreamToken: null,
        overrides: { oauthClientId: 'e2e-refresh-client' },
      })
      await connectUpstreamViaCallback(appBridge.url, integration.id, mock, 'callback')
      await syncTools(appBridge.url, integration.id)

      const oldRow = await prisma.mcpIntegration.findUniqueOrThrow({ where: { id: integration.id } })
      const oldPlainAccess = decryptSecret(oldRow.accessTokenEnc!)
      // Force tokenExpiresAt within the 5-minute refresh window (now + 60s)
      await prisma.mcpIntegration.update({
        where: { id: integration.id },
        data: { tokenExpiresAt: new Date(Date.now() + 60_000) },
      })
      const refreshesBefore = mock.calls.successfulRefreshes

      const { accessToken } = await completeOAuthCodeFlow(appBridge.url, {
        slug: integration.slug,
        scope: 'mcp:read',
      })
      const callRes = await mcpPost(
        appBridge.url,
        integration.slug,
        accessToken,
        rpcCallToolRequest('mail.list_folders', {}, 11),
      )
      expect(callRes.status).toBe(200)
      const envelope = await readMcpEnvelope(callRes)
      expect(envelope.result?.isError).not.toBe(true)
      expect(resultText(envelope)).toContain(MOCK_MESSAGE_MARKER)

      expect(mock.calls.successfulRefreshes).toBe(refreshesBefore + 1)
      const newRow = await prisma.mcpIntegration.findUniqueOrThrow({ where: { id: integration.id } })
      expect(newRow.tokenExpiresAt!.getTime()).toBeGreaterThan(Date.now() + 20 * 60_000)
      const newPlainAccess = decryptSecret(newRow.accessTokenEnc!)
      expect(newPlainAccess).not.toBe(oldPlainAccess)
      expect(newRow.accessTokenEnc).not.toContain(newPlainAccess)
      expect(newRow.accessTokenEnc).not.toContain(oldPlainAccess)
      const lastCall = mock.calls.receivedToolCalls.filter((c) => c.name === 'mail.list_folders').pop()
      expect(lastCall?.authHeader).toBe(`OAuth ${newPlainAccess}`)
    })

    it('Upstream 401 (even after failed refresh) never returns client 401 or WWW-Authenticate and sets reauth_required', async () => {
      const mock = await newMock()
      const { integration } = await createTestIntegration(appBridge.url, mock, {
        name: 'Upstream 401 Service',
        scheme: 'OAuth',
        sync: false,
        upstreamToken: null,
        overrides: { oauthClientId: 'e2e-401-client' },
      })
      await connectUpstreamViaCallback(appBridge.url, integration.id, mock, 'callback')
      await syncTools(appBridge.url, integration.id)

      const { accessToken } = await completeOAuthCodeFlow(appBridge.url, {
        slug: integration.slug,
        scope: 'mcp:read',
      })

      // Upstream rejects both existing access tokens and all refresh tokens
      mock.revokeAllTokens()

      const mcpRes = await mcpPost(
        appBridge.url,
        integration.slug,
        accessToken,
        rpcCallToolRequest('mail.list_folders', {}, 88),
      )
      expect(mcpRes.status).not.toBe(401)
      expect(mcpRes.status).toBe(200)
      expect(mcpRes.headers.get('www-authenticate')).toBeNull()
      const envelope = await readMcpEnvelope(mcpRes)
      expect(envelope.result?.isError).toBe(true)
      expect(resultText(envelope)).toContain('Доступ внешнего сервиса')

      const row = await prisma.mcpIntegration.findUniqueOrThrow({ where: { id: integration.id } })
      expect(row.credentialStatus).toBe('reauth_required')
      // Proxy client token itself must STILL be valid (it is not revoked by upstream auth failure)
      const listRes = await mcpPost(appBridge.url, integration.slug, accessToken, rpcListToolsRequest(89))
      expect(listRes.status).toBe(200)
    })

    it('Network failure (socket reset) on write tool returns isError without retrying the write', async () => {
      const mock = await newMock()
      const { integration, tools } = await createYandexIntegration(appBridge.url, mock)
      await patchTools(appBridge.url, integration.id, [{ id: findTool(tools, 'mail.create_draft').id, enabled: true }])

      const { accessToken } = await completeOAuthCodeFlow(appBridge.url, {
        slug: integration.slug,
        scope: 'mcp:read mcp:write',
        consentScopes: ['mcp:read', 'mcp:write'],
      })

      mock.control.failCallWith = 'timeout' // destroys upstream socket after 50ms on tools/call

      const res = await mcpPost(
        appBridge.url,
        integration.slug,
        accessToken,
        rpcCallToolRequest('mail.create_draft', { to: 'a@b.ru', subject: 'Important' }, 91),
      )
      expect(res.status).toBe(200)
      expect(res.headers.get('www-authenticate')).toBeNull()
      const envelope = await readMcpEnvelope(res)
      expect(envelope.result?.isError).toBe(true)
      expect(mock.calls.toolCallCounts['mail.create_draft']).toBe(1) // NO automatic retry of write!
    })
  })

  describe('Temporary tokens, persistence and audit hygiene', () => {
    it('Temporary admin test-token grants scoped access, cannot run /oauth/authorize, expires via grant expiry', async () => {
      const mock = await newMock()
      const { integration } = await createYandexIntegration(appBridge.url, mock)

      const tempRes = await apiRequest(appBridge.url, '/api/admin/mcp/test-token', {
        method: 'POST',
        body: { integrationId: integration.id, scopes: ['mcp:read'], ttlSeconds: 900 },
      })
      expect(tempRes.status).toBe(200)
      const temp = await expectOkJson<{ accessToken: string; grantId: string; tokenId: string; expiresAt: string }>(tempRes)
      expect(temp.accessToken).toBeTruthy()
      expect(temp.grantId).toBeTruthy()

      // Temporary token has only access token, NO refresh token
      expect(await prisma.mcpToken.count({ where: { grantId: temp.grantId, kind: 'refresh' } })).toBe(0)

      const listRes = await mcpPost(appBridge.url, integration.slug, temp.accessToken, rpcListToolsRequest(1))
      expect(listRes.status).toBe(200)
      expect(toolNames(await readMcpEnvelope(listRes))).toContain('mail.list_folders')

      // internal-temp-token client cannot authorize via /oauth/authorize
      const pkceUrl = `${appBridge.url}/oauth/authorize?client_id=internal-temp-token&redirect_uri=${encodeURIComponent('http://127.0.0.1:18923/cb')}&response_type=code&code_challenge=${'A'.repeat(43)}&code_challenge_method=S256`
      const authRes = await fetch(pkceUrl, { redirect: 'manual' })
      expect(authRes.status).toBe(400)
      expect(authRes.headers.get('location')).toBeNull()

      // Expire grant in DB -> token immediately rejected with 401
      await prisma.mcpOAuthGrant.update({
        where: { id: temp.grantId },
        data: { expiresAt: new Date(Date.now() - 10_000) },
      })
      const expiredRes = await mcpPost(appBridge.url, integration.slug, temp.accessToken, rpcListToolsRequest(2))
      expect(expiredRes.status).toBe(401)
      expect(expiredRes.headers.get('www-authenticate')).toContain('invalid_token')
    })

    it('Tokens and upstream secrets survive prisma disconnect (persisted in PostgreSQL, encrypted at rest)', async () => {
      const mock = await newMock()
      const { integration, upstreamToken } = await createYandexIntegration(appBridge.url, mock)
      const oauth = await completeOAuthCodeFlow(appBridge.url, {
        slug: integration.slug,
        scope: 'mcp:read',
      })

      // Independent PrismaClient instance verifies persistence in PostgreSQL directly
      const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL })
      const adapter = new PrismaPg(pool)
      const freshClient = new PrismaClient({ adapter })
      try {
        const storedAccess = await freshClient.mcpToken.findMany({ where: { kind: 'access' } })
        expect(storedAccess.length).toBeGreaterThan(0)
        for (const row of storedAccess) {
          expect(row.tokenHash).not.toContain(oauth.accessToken)
        }
        const integRow = await freshClient.mcpIntegration.findUniqueOrThrow({ where: { id: integration.id } })
        expect(decryptSecret(integRow.accessTokenEnc!)).toBe(upstreamToken)
      } finally {
        await freshClient.$disconnect().catch(() => {})
        await pool.end().catch(() => {})
      }

      // Disconnect shared Prisma client and perform refresh + MCP call (Prisma must reconnect from DB alone)
      await prisma.$disconnect()

      const refreshed = await fetch(`${appBridge.url}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: oauth.refreshToken,
          client_id: oauth.clientId,
        }).toString(),
      }).then((r) => r.json() as Promise<Record<string, string>>)
      expect(refreshed.access_token).toBeTruthy()
      expect(refreshed.refresh_token).toBeTruthy()

      const mcpRes = await mcpPost(appBridge.url, integration.slug, refreshed.access_token, rpcListToolsRequest(3))
      expect(mcpRes.status).toBe(200)
      expect(toolNames(await readMcpEnvelope(mcpRes))).toContain('mail.list_folders')
    })

    it('Audit events never contain proxy/upstream tokens, codes or letter body markers', async () => {
      const mock = await newMock()
      const { integration, upstreamToken } = await createYandexIntegration(appBridge.url, mock, {
        defaultScopes: 'mcp:read mcp:write',
      })

      let sdkAuthCode: string | undefined
      const provider = new TestOAuthProvider({
        consentScopes: ['mcp:read', 'mcp:write'],
        onCode: (c) => {
          sdkAuthCode = c
        },
      })

      await withMcpClient(`${appBridge.url}/mcp/${integration.slug}`, provider, async (client) => {
        await client.listTools()
        await client.callTool({ name: 'mail.list_folders', arguments: { query: 'secret-query' } })
      })

      const { accessToken, refreshToken, code } = await completeOAuthCodeFlow(appBridge.url, {
        slug: integration.slug,
        scope: 'mcp:read',
      })
      void code

      const events = await prisma.mcpAuditEvent.findMany()
      expect(events.length).toBeGreaterThan(0)
      const dump = JSON.stringify(events)

      const forbidden = [
        provider.tokens()?.access_token,
        provider.tokens()?.refresh_token,
        accessToken,
        refreshToken,
        upstreamToken,
        sdkAuthCode,
        MOCK_MESSAGE_MARKER,
      ].filter(Boolean) as string[]

      for (const secret of forbidden) {
        expect(dump.includes(secret)).toBe(false)
      }
    })
  })
})
