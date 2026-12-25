import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { McpIntegration } from '@/generated/prisma/client'
import type { GetUpstreamTokenFn, ProxyTokenContext } from '@/lib/mcp/types'
import { syncIntegrationTools } from './syncTools'
import { handleMcpProxyRequest, testCallTool } from './handler'
import {
  auditCalls,
  defaultYandexUpstreamTools,
  makeProxyTokenContext,
  rateLimitCalls,
  rateLimitState,
  resetSharedDoubles,
  settingsState,
  sharedMemoryDb,
  startMockUpstream,
  startProxyHttpServer,
  type MockUpstreamOptions,
  type MockUpstreamServer,
} from './testDoubles'

vi.mock('@/lib/prisma', async () => {
  const { sharedMemoryDb } = await import('./testDoubles')
  return { prisma: sharedMemoryDb.prisma }
})

vi.mock('@/lib/mcp/audit', async () => {
  const { auditCalls } = await import('./testDoubles')
  return {
    recordAuditEvent: async (input: Record<string, unknown>) => {
      auditCalls.push(input)
    },
  }
})

vi.mock('@/lib/mcp/rateLimit', async () => {
  const { rateLimitCalls, rateLimitState } = await import('./testDoubles')
  return {
    checkRateLimit: async (key: string, limit: number, windowSeconds: number) => {
      rateLimitCalls.push({ key, limit, windowSeconds })
      return { ok: rateLimitState.ok, remaining: rateLimitState.ok ? limit - 1 : 0, retryAfterSec: rateLimitState.retryAfterSec }
    },
  }
})

vi.mock('@/lib/mcp/config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/mcp/config')>()
  return {
    ...actual,
    getMcpOAuthSettings: async () => ({
      ...actual.getDefaultMcpOAuthSettings(),
      scopeChallengeMode: settingsState.scopeChallengeMode,
      upstreamTimeoutMs: settingsState.upstreamTimeoutMs,
    }),
  }
})

const EXPECTED_PRM_URL = 'https://selickiy.space/.well-known/oauth-protected-resource/mcp/yandex-mail'
const CLIENT_READ_BEARER = 'client-downstream-read-bearer-000111'
const CLIENT_FULL_BEARER = 'client-downstream-full-bearer-222333'

type ProxyServerHandle = Awaited<ReturnType<typeof startProxyHttpServer>>

describe('MCP proxy handler and admin testCallTool', () => {
  let upstream: MockUpstreamServer | null = null
  let proxyHttp: ProxyServerHandle | null = null
  let integrationRow: McpIntegration
  let currentGetUpstreamToken: GetUpstreamTokenFn
  const openClients: Client[] = []

  beforeEach(() => {
    resetSharedDoubles()
    process.env.MCP_OAUTH_ISSUER = 'https://selickiy.space'
    process.env.NEXT_PUBLIC_SITE_URL = 'https://selickiy.space'
  })

  afterEach(async () => {
    for (const client of openClients.splice(0)) {
      await client.close().catch(() => undefined)
    }
    if (proxyHttp) await proxyHttp.close()
    proxyHttp = null
    if (upstream) await upstream.close()
    upstream = null
    delete process.env.MCP_OAUTH_ISSUER
    delete process.env.NEXT_PUBLIC_SITE_URL
  })

  async function setupProxy(options?: {
    upstreamOptions?: MockUpstreamOptions
    integrationOverrides?: Partial<McpIntegration>
    sync?: boolean
  }): Promise<void> {
    upstream = await startMockUpstream(options?.upstreamOptions)
    const created = await sharedMemoryDb.prisma.mcpIntegration.create({
      data: {
        id: 'int_1',
        slug: 'yandex-mail',
        name: 'Яндекс Почта',
        upstreamUrl: upstream.url,
        upstreamAuthScheme: 'OAuth',
        allowPrivateUpstream: true,
        enabled: true,
        credentialStatus: 'active',
        lastSyncedAt: new Date(),
        ...(options?.integrationOverrides ?? {}),
      },
    })
    integrationRow = created

    currentGetUpstreamToken = vi.fn(async () => ({ ok: true as const, accessToken: 'test-yandex-token' }))

    if (options?.sync !== false) {
      const syncRes = await syncIntegrationTools('int_1', currentGetUpstreamToken)
      expect(syncRes.ok).toBe(true)
      integrationRow = (await sharedMemoryDb.prisma.mcpIntegration.findUnique({ where: { id: 'int_1' } }))!
    }

    const authByBearerToken: Record<string, ProxyTokenContext> = {
      [CLIENT_READ_BEARER]: makeProxyTokenContext(['mcp:read']),
      [CLIENT_FULL_BEARER]: makeProxyTokenContext(['mcp:read', 'mcp:write']),
      'client-write-only-bearer': makeProxyTokenContext(['mcp:write']),
      'client-weird-scopes-bearer': makeProxyTokenContext(['mcp:read', 'openid', 'admin:super']),
    }

    proxyHttp = await startProxyHttpServer({
      integration: () => integrationRow,
      authByBearerToken,
      getUpstreamToken: (integrationId, tokenOptions) =>
        tokenOptions === undefined
          ? currentGetUpstreamToken(integrationId)
          : currentGetUpstreamToken(integrationId, tokenOptions),
      handleRequest: handleMcpProxyRequest,
    })
  }

  async function connectSdkClient(bearerToken: string): Promise<Client> {
    const client = new Client({ name: 'proxy-e2e-client', version: '1.0.0' }, { capabilities: {} })
    const transport = new StreamableHTTPClientTransport(new URL(proxyHttp!.url), {
      requestInit: { headers: { Authorization: `Bearer ${bearerToken}` } },
    })
    await client.connect(transport)
    openClients.push(client)
    return client
  }

  async function callHandlerDirect(params: {
    scopes: string[]
    body: Record<string, unknown>
  }): Promise<Response> {
    const auth = makeProxyTokenContext(params.scopes)
    const url = 'https://selickiy.space/mcp/yandex-mail'
    const request = new Request(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${CLIENT_FULL_BEARER}`,
        'MCP-Protocol-Version': '2025-06-18',
      },
      body: JSON.stringify(params.body),
    })
    return handleMcpProxyRequest({
      integration: integrationRow,
      auth,
      request,
      parsedBody: params.body,
      getUpstreamToken: (integrationId, opts) =>
        opts === undefined ? currentGetUpstreamToken(integrationId) : currentGetUpstreamToken(integrationId, opts),
    })
  }

  describe('SDK Client <-> handleMcpProxyRequest over node:http', () => {
    it('tools/list with mcp:read returns only 7 enabled read tools with readOnlyHint, securitySchemes and inputSchema', async () => {
      await setupProxy()
      const client = await connectSdkClient(CLIENT_READ_BEARER)

      const { tools } = await client.listTools()
      expect(tools).toHaveLength(7)
      expect(tools.map((t) => t.name)).not.toContain('mail.create_draft')
      expect(tools.map((t) => t.name)).not.toContain('mail.delete_message')

      const expectedReadNames = [
        'mail.list_folders',
        'mail.list_labels',
        'mail.search_messages',
        'mail.list_messages_in_folder',
        'mail.list_messages_by_label',
        'mail.get_message',
        'mail.read_message',
      ].sort()
      expect(tools.map((t) => t.name).sort()).toEqual(expectedReadNames)

      for (const tool of tools) {
        expect(tool.annotations?.readOnlyHint).toBe(true)
        expect(tool._meta?.securitySchemes).toEqual([{ type: 'oauth2', scopes: ['mcp:read'] }])
        expect(tool.inputSchema.type).toBe('object')
        expect(tool.inputSchema.properties).toHaveProperty('subject')
        expect((tool.description ?? '').length).toBeGreaterThan(0)
      }

      // Lazy sync is NOT triggered since lastSyncedAt is set, so upstream only got tools/list from setup sync.
      expect(upstream!.stats.toolCallCount).toBe(0)
    }, 20_000)

    it('tools/list exposes enabled write tools only with mcp:write scope and never exposes disabled tools', async () => {
      await setupProxy()
      // Owner enables mail.create_draft and disables a read tool mail.list_labels
      await sharedMemoryDb.prisma.mcpTool.updateMany({
        where: { integrationId: 'int_1', name: 'mail.create_draft' },
        data: { enabled: true, customized: true },
      })
      await sharedMemoryDb.prisma.mcpTool.updateMany({
        where: { integrationId: 'int_1', name: 'mail.list_labels' },
        data: { enabled: false, customized: true },
      })

      const fullClient = await connectSdkClient(CLIENT_FULL_BEARER)
      const fullTools = await fullClient.listTools()
      expect(fullTools.tools).toHaveLength(7) // 6 remaining read + 1 enabled write
      const names = fullTools.tools.map((t) => t.name)
      expect(names).toContain('mail.create_draft')
      expect(names).not.toContain('mail.list_labels') // disabled hidden even with full scopes
      expect(names).not.toContain('mail.delete_message') // still disabled write

      const draft = fullTools.tools.find((t) => t.name === 'mail.create_draft')!
      expect(draft.annotations?.readOnlyHint).toBe(false)
      expect(draft._meta?.securitySchemes).toEqual([{ type: 'oauth2', scopes: ['mcp:write'] }])

      const writeOnlyClient = await connectSdkClient('client-write-only-bearer')
      const writeOnlyTools = await writeOnlyClient.listTools()
      expect(writeOnlyTools.tools.map((t) => t.name)).toEqual(['mail.create_draft'])
    }, 20_000)

    it('tools/list lazily syncs from upstream when integration.lastSyncedAt is null', async () => {
      await setupProxy({ sync: false, integrationOverrides: { lastSyncedAt: null } })
      expect(await sharedMemoryDb.prisma.mcpTool.findMany({ where: { integrationId: 'int_1' } })).toHaveLength(0)

      const client = await connectSdkClient(CLIENT_READ_BEARER)
      const { tools } = await client.listTools()
      expect(tools).toHaveLength(7)
      expect(upstream!.stats.toolListCount).toBe(1)

      const dbIntegration = (await sharedMemoryDb.prisma.mcpIntegration.findUnique({ where: { id: 'int_1' } }))!
      expect(dbIntegration.lastSyncedAt).toBeInstanceOf(Date)
    }, 20_000)

    it('P2: tools/list lazy sync failure returns JSON-RPC error (-32603) with reason, HTTP 200 and NO www-authenticate (not tools: [])', async () => {
      await setupProxy({ sync: false, integrationOverrides: { lastSyncedAt: null } })
      currentGetUpstreamToken = vi.fn(async () => ({
        ok: false as const,
        status: 'disconnected' as const,
        code: 'UPSTREAM_DISCONNECTED',
        message: 'Токен внешнего сервиса не настроен в админке.',
      }))

      // Direct handler call to assert exact HTTP status and headers
      const res = await callHandlerDirect({
        scopes: ['mcp:read'],
        body: { jsonrpc: '2.0', id: 901, method: 'tools/list', params: {} },
      })
      expect(res.status).toBe(200)
      expect(res.headers.get('www-authenticate')).toBeNull()
      expect(res.headers.get('cache-control')).toBe('no-store')
      const body = await res.json()
      expect(body.result).toBeUndefined()
      expect(body.error).toBeDefined()
      expect(body.error.code).toBe(-32603)
      expect(body.error.message).toContain('Инструменты ещё не синхронизированы владельцем сервера')
      expect(body.error.message).toContain('Токен внешнего сервиса не настроен')
      expect(body.error.message).not.toContain('\n')

      // SDK Client sees McpError with code -32603 instead of empty tools list
      const client = await connectSdkClient(CLIENT_READ_BEARER)
      let caught: unknown
      try {
        await client.listTools()
      } catch (err) {
        caught = err
      }
      expect(caught).toBeDefined()
      expect((caught as { code?: number }).code).toBe(-32603)
      expect((caught as Error).message).toContain('Инструменты ещё не синхронизированы владельцем сервера')
      expect(upstream!.stats.toolListCount).toBe(0)
      expect(upstream!.stats.toolCallCount).toBe(0)
    }, 20_000)

    it('P2: returns honest { tools: [] } when catalog HAS rows in DB but token scopes filter all of them out', async () => {
      await setupProxy({ sync: false })
      await sharedMemoryDb.prisma.mcpIntegration.updateMany({
        where: { id: 'int_1' },
        data: { lastSyncedAt: new Date() },
      })
      integrationRow = (await sharedMemoryDb.prisma.mcpIntegration.findUnique({ where: { id: 'int_1' } }))!
      // Only an enabled WRITE tool exists in catalog; token has only mcp:read -> honest empty filtered list.
      await sharedMemoryDb.prisma.mcpTool.create({
        data: {
          integrationId: 'int_1',
          name: 'mail.create_draft',
          isReadOnly: false,
          enabled: true,
          customized: true,
          inputSchemaJson: JSON.stringify({ type: 'object', properties: {} }),
          definitionJson: JSON.stringify({ name: 'mail.create_draft', inputSchema: { type: 'object', properties: {} } }),
        },
      })

      const client = await connectSdkClient(CLIENT_READ_BEARER)
      const { tools } = await client.listTools()
      expect(tools).toEqual([])
      expect(upstream!.stats.toolListCount).toBe(0)
    }, 15_000)

    it('works when input.request body stream was already consumed by route.ts (no Body is unusable)', async () => {
      await setupProxy()
      const payload = { jsonrpc: '2.0', id: 321, method: 'tools/list', params: {} }
      const originalRequest = new Request('https://selickiy.space/mcp/yandex-mail', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'MCP-Protocol-Version': '2025-06-18',
        },
        body: JSON.stringify(payload, null, 2), // pretty-printed on purpose -> stringified length differs
      })
      const rawText = await originalRequest.text() // consumes originalRequest.body completely!
      expect(originalRequest.bodyUsed).toBe(true)
      expect(rawText).toContain('tools/list')

      const res = await handleMcpProxyRequest({
        integration: integrationRow,
        auth: makeProxyTokenContext(['mcp:read']),
        request: originalRequest,
        parsedBody: JSON.parse(rawText),
        getUpstreamToken: currentGetUpstreamToken,
      })
      expect(res.status).toBe(200)
      expect(res.headers.get('www-authenticate')).toBeNull()
      const json = await res.json()
      expect(json.result.tools).toHaveLength(7)
      expect(json.id).toBe(321)
    }, 15_000)

    it('tools/call forwards to upstream with OAuth upstream token (never client Bearer) and preserves arguments and content', async () => {
      await setupProxy({
        upstreamOptions: {
          onCallTool: (ctx) => ({
            status: 200,
            json: {
              jsonrpc: '2.0',
              id: 1,
              result: {
                content: [{ type: 'text', text: `Upstream reply for ${ctx.name}: ${JSON.stringify(ctx.args)}` }],
                isError: false,
              },
            },
          }),
        },
      })
      const client = await connectSdkClient(CLIENT_READ_BEARER)
      const args = { query: 'invoice from vendor', folder: 'INBOX_42', nested: { limit: 5 } }
      // Note: `nested` is allowed by additionalProperties in our mock tool schema
      const result = await client.callTool({ name: 'mail.search_messages', arguments: args })

      expect(result.isError).toBeFalsy()
      expect(result.content).toEqual([
        { type: 'text', text: `Upstream reply for mail.search_messages: ${JSON.stringify(args)}` },
      ])

      const callReqs = upstream!.requests.filter((r) => r.method === 'tools/call')
      expect(callReqs).toHaveLength(1)
      expect(callReqs[0].authorization).toBe('OAuth test-yandex-token')
      expect(upstream!.requests.every((r) => r.authorization !== `Bearer ${CLIENT_READ_BEARER}`)).toBe(true)
      expect(JSON.stringify(upstream!.requests.map((r) => r.authorization))).not.toContain(CLIENT_READ_BEARER)
    }, 20_000)
  })

  describe('tools/call scope, disabled tools and challenges', () => {
    it('http403 mode: tools/call write tool with mcp:read token returns exact 403 + WWW-Authenticate and ZERO upstream calls', async () => {
      await setupProxy()
      settingsState.scopeChallengeMode = 'http403'
      // Owner enabled the write tool, but this client token only has mcp:read.
      await sharedMemoryDb.prisma.mcpTool.updateMany({
        where: { integrationId: 'int_1', name: 'mail.create_draft' },
        data: { enabled: true, customized: true },
      })
      vi.mocked(currentGetUpstreamToken).mockClear()

      const response = await callHandlerDirect({
        scopes: ['mcp:read', 'admin:injected'],
        body: {
          jsonrpc: '2.0',
          id: 'call-403-1',
          method: 'tools/call',
          params: { name: 'mail.create_draft', arguments: { subject: 'secret subject' } },
        },
      })

      expect(response.status).toBe(403)
      expect(response.headers.get('cache-control')).toBe('no-store')
      expect(response.headers.get('access-control-allow-origin')).toBe('*')
      const wwwAuth = response.headers.get('www-authenticate')
      expect(wwwAuth).toBe(
        `Bearer error="insufficient_scope", scope="mcp:read mcp:write", resource_metadata="${EXPECTED_PRM_URL}"`,
      )
      const json = await response.json()
      expect(json.error).toBe('insufficient_scope')

      expect(upstream!.stats.toolCallCount).toBe(0)
      expect(currentGetUpstreamToken).not.toHaveBeenCalled()
      const deniedAudit = auditCalls.find((a) => a.eventType === 'tool_denied')
      expect(deniedAudit).toMatchObject({ outcome: 'denied', detailCode: 'insufficient_scope', toolName: 'mail.create_draft' })
      expect(JSON.stringify(auditCalls)).not.toContain('secret subject')
    }, 15_000)

    it('http403 mode also works against live HTTP server (SDK client call is rejected with 403 and 0 upstream calls)', async () => {
      await setupProxy()
      settingsState.scopeChallengeMode = 'http403'
      await sharedMemoryDb.prisma.mcpTool.updateMany({
        where: { integrationId: 'int_1', name: 'mail.create_draft' },
        data: { enabled: true, customized: true },
      })
      const client = await connectSdkClient(CLIENT_READ_BEARER)
      // Force call by name even though not in listTools
      await expect(client.callTool({ name: 'mail.create_draft', arguments: {} })).rejects.toMatchObject({ code: 403 })
      expect(upstream!.stats.toolCallCount).toBe(0)

      // Invalid extra scope in auth.scopes is filtered out of WWW-Authenticate scope union
      const res = await callHandlerDirect({
        scopes: ['mcp:read', 'openid', 'admin:super'],
        body: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'mail.create_draft', arguments: {} } },
      })
      expect(res.status).toBe(403)
      expect(res.headers.get('www-authenticate')).not.toContain('admin:super')
      expect(res.headers.get('www-authenticate')).not.toContain('openid')
    }, 15_000)

    it('tool_meta mode: returns HTTP 200 JSON-RPC isError:true with _meta[mcp/www_authenticate] and no outer quotes', async () => {
      await setupProxy()
      settingsState.scopeChallengeMode = 'tool_meta'
      await sharedMemoryDb.prisma.mcpTool.updateMany({
        where: { integrationId: 'int_1', name: 'mail.create_draft' },
        data: { enabled: true, customized: true },
      })
      vi.mocked(currentGetUpstreamToken).mockClear()

      const response = await callHandlerDirect({
        scopes: ['mcp:read'],
        body: {
          jsonrpc: '2.0',
          id: 'req-meta-99',
          method: 'tools/call',
          params: { name: 'mail.create_draft', arguments: { subject: 'draft-subject' } },
        },
      })

      expect(response.status).toBe(200)
      expect(response.headers.get('www-authenticate')).toBeNull()
      expect(response.headers.get('cache-control')).toBe('no-store')
      const json = await response.json()
      expect(json.jsonrpc).toBe('2.0')
      expect(json.id).toBe('req-meta-99')
      expect(json.result.isError).toBe(true)
      const challenges = json.result._meta?.['mcp/www_authenticate']
      expect(Array.isArray(challenges)).toBe(true)
      expect(challenges).toHaveLength(1)
      const challenge = challenges[0] as string
      expect(challenge.startsWith('Bearer error="insufficient_scope"')).toBe(true)
      expect(challenge).toContain(`scope="mcp:read mcp:write"`)
      expect(challenge).toContain(`resource_metadata="${EXPECTED_PRM_URL}"`)
      expect(challenge).toContain('error_description="Additional permission required"')
      expect(challenge).not.toContain(`'`)

      expect(upstream!.stats.toolCallCount).toBe(0)
      expect(currentGetUpstreamToken).not.toHaveBeenCalled()

      // Verify official SDK Client also receives isError:true with _meta over real HTTP
      const client = await connectSdkClient(CLIENT_READ_BEARER)
      const sdkResult = await client.callTool({ name: 'mail.create_draft', arguments: {} })
      expect(sdkResult.isError).toBe(true)
      expect((sdkResult._meta as Record<string, unknown> | undefined)?.['mcp/www_authenticate']).toEqual(challenges)
      expect(upstream!.stats.toolCallCount).toBe(0)
    }, 20_000)

    it('disabled (enabled=false) and unknown (mail.send_message) tools return isError:true WITHOUT WWW-Authenticate and without upstream calls', async () => {
      await setupProxy({
        upstreamOptions: {
          tools: [
            ...defaultYandexUpstreamTools(),
            { name: 'mail.send_message', description: 'Fake send', inputSchema: { type: 'object' }, annotations: { readOnlyHint: false } },
          ],
        },
      })
      // Call mail.create_draft (universal write verb, default enabled=false) and mail.send_message (disabled) with FULL scopes:
      vi.mocked(currentGetUpstreamToken).mockClear()
      const client = await connectSdkClient(CLIENT_FULL_BEARER)

      for (const toolName of ['mail.create_draft', 'mail.send_message']) {
        const result = await client.callTool({ name: toolName, arguments: { text: 'do not run' } })
        expect(result.isError).toBe(true)
        expect(JSON.stringify(result._meta ?? {})).not.toContain('mcp/www_authenticate')
        expect(JSON.stringify(result.content)).toContain('Эта ручка отключена владельцем сервера')
      }

      // Also verify via direct Response object that WWW-Authenticate header is absent (null)
      const res = await callHandlerDirect({
        scopes: ['mcp:read', 'mcp:write'],
        body: { jsonrpc: '2.0', id: 77, method: 'tools/call', params: { name: 'mail.send_message', arguments: {} } },
      })
      expect(res.status).toBe(200)
      expect(res.headers.get('www-authenticate')).toBeNull()
      const body = await res.json()
      expect(body.result.isError).toBe(true)
      expect(body.result._meta?.['mcp/www_authenticate']).toBeUndefined()

      expect(upstream!.stats.toolCallCount).toBe(0)
      expect(currentGetUpstreamToken).not.toHaveBeenCalled()
      expect(auditCalls.some((a) => a.eventType === 'tool_denied' && a.detailCode === 'tool_disabled')).toBe(true)
      expect(JSON.stringify(auditCalls)).not.toContain('do not run')
    }, 20_000)

    it('batch array containing unauthorized tools/call does not reach upstream and returns safe isError result', async () => {
      await setupProxy()
      // Enable write tool so it would be callable if scope were sufficient
      await sharedMemoryDb.prisma.mcpTool.updateMany({
        where: { integrationId: 'int_1', name: 'mail.create_draft' },
        data: { enabled: true },
      })
      const auth = makeProxyTokenContext(['mcp:read'])
      const batch = [
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'mail.create_draft', arguments: { subject: 'batch' } } },
      ]
      const request = new Request(proxyHttp!.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify(batch),
      })
      const res = await handleMcpProxyRequest({
        integration: integrationRow,
        auth,
        request,
        parsedBody: batch,
        getUpstreamToken: currentGetUpstreamToken,
      })
      expect(res.status).toBe(200)
      expect(res.headers.get('www-authenticate')).toBeNull()
      const body = await res.json()
      expect(body.result.isError).toBe(true)
      expect(upstream!.stats.toolCallCount).toBe(0)
    }, 15_000)
  })

  describe('upstream 401, refresh retry, rate limit, timeout and tool errors', () => {
    it('retries ONCE with forceRefresh after upstream 401 and succeeds with new token', async () => {
      await setupProxy()
      // Enable draft write tool
      await sharedMemoryDb.prisma.mcpTool.updateMany({
        where: { integrationId: 'int_1', name: 'mail.create_draft' },
        data: { enabled: true, customized: true },
      })
      // Upstream only accepts the refreshed token (old token is stale/revoked on Yandex side)
      upstream!.validTokens.clear()
      upstream!.validTokens.add('fresh-upstream-token-999')

      const getTokenSpy = vi.fn(async (_id: string, opts?: { forceRefresh?: boolean }) => {
        if (opts?.forceRefresh) return { ok: true as const, accessToken: 'fresh-upstream-token-999' }
        return { ok: true as const, accessToken: 'test-yandex-token' }
      })
      currentGetUpstreamToken = getTokenSpy

      const client = await connectSdkClient(CLIENT_FULL_BEARER)
      const result = await client.callTool({ name: 'mail.create_draft', arguments: { subject: 'After refresh' } })

      expect(result.isError).toBeFalsy()
      expect(String(JSON.stringify(result.content))).toContain('After refresh')
      expect(getTokenSpy).toHaveBeenCalledTimes(2)
      expect(getTokenSpy.mock.calls[0]).toEqual(['int_1'])
      expect(getTokenSpy.mock.calls[1]).toEqual(['int_1', { forceRefresh: true }])
      expect(upstream!.stats.toolCallCount).toBe(2)

      const callRequests = upstream!.requests.filter((r) => r.method === 'tools/call')
      expect(callRequests[0].authorization).toBe('OAuth test-yandex-token')
      expect(callRequests[1].authorization).toBe('OAuth fresh-upstream-token-999')
      expect(integrationRow.credentialStatus).not.toBe('reauth_required')
      const dbInt = (await sharedMemoryDb.prisma.mcpIntegration.findUnique({ where: { id: 'int_1' } }))!
      expect(dbInt.credentialStatus).toBe('active')
    }, 20_000)

    it('returns HTTP 200 isError:true WITHOUT WWW-Authenticate when refresh retry also gets 401 and sets reauth_required in DB', async () => {
      await setupProxy()
      await sharedMemoryDb.prisma.mcpTool.updateMany({
        where: { integrationId: 'int_1', name: 'mail.create_draft' },
        data: { enabled: true, customized: true },
      })
      // Upstream rejects every token with 401
      upstream!.validTokens.clear()
      const getTokenSpy = vi.fn(async (_id: string, opts?: { forceRefresh?: boolean }) => ({
        ok: true as const,
        accessToken: opts?.forceRefresh ? 'second-bad-upstream-token' : 'test-yandex-token',
      }))
      currentGetUpstreamToken = getTokenSpy

      // Direct call to assert exact Response headers
      const res = await callHandlerDirect({
        scopes: ['mcp:read', 'mcp:write'],
        body: { jsonrpc: '2.0', id: 501, method: 'tools/call', params: { name: 'mail.create_draft', arguments: { subject: 'x' } } },
      })

      expect(res.status).toBe(200)
      expect(res.headers.get('www-authenticate')).toBeNull()
      expect(res.headers.get('cache-control')).toBe('no-store')
      const json = await res.json()
      expect(json.result.isError).toBe(true)
      expect(json.result.content[0].text).toBe(
        'Доступ внешнего сервиса истёк или отозван. Владельцу нужно переподключить токен в разделе «MCP и OAuth» в админке.',
      )
      expect(json.result._meta?.['mcp/www_authenticate']).toBeUndefined()

      expect(getTokenSpy).toHaveBeenCalledTimes(2)
      expect(getTokenSpy.mock.calls[1]).toEqual(['int_1', { forceRefresh: true }])
      expect(upstream!.stats.toolCallCount).toBe(2)

      const dbInt = (await sharedMemoryDb.prisma.mcpIntegration.findUnique({ where: { id: 'int_1' } }))!
      expect(dbInt.credentialStatus).toBe('reauth_required')
      expect(auditCalls.some((a) => a.eventType === 'upstream_reauth_required')).toBe(true)

      // Also verify via SDK Client over live HTTP
      const client = await connectSdkClient(CLIENT_FULL_BEARER)
      const sdkRes = await client.callTool({ name: 'mail.create_draft', arguments: { subject: 'y' } })
      expect(sdkRes.isError).toBe(true)
      expect(getTokenSpy).toHaveBeenCalledTimes(4) // +2 for second call, still 1 retry each
    }, 20_000)

    it('returns isError:true (not HTTP 401) when getUpstreamToken itself fails before calling upstream', async () => {
      await setupProxy()
      currentGetUpstreamToken = vi.fn(async () => ({
        ok: false as const,
        status: 'disconnected' as const,
        code: 'UPSTREAM_DISCONNECTED',
        message: 'Токен внешнего сервиса не настроен в админке.',
      }))

      const res = await callHandlerDirect({
        scopes: ['mcp:read'],
        body: { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'mail.list_folders', arguments: {} } },
      })
      expect(res.status).toBe(200)
      expect(res.headers.get('www-authenticate')).toBeNull()
      const json = await res.json()
      expect(json.result.isError).toBe(true)
      expect(json.result.content[0].text).toContain('Токен внешнего сервиса не настроен')
      expect(upstream!.stats.toolCallCount).toBe(0)
    })

    it('timeout on write tool mail.create_draft triggers NO retry (exactly 1 upstream call) and warns to check data', async () => {
      settingsState.upstreamTimeoutMs = 300
      await setupProxy({
        upstreamOptions: {
          onCallTool: () => ({
            hangMs: 15_000,
            json: { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'late response' }] } },
          }),
        },
      })
      settingsState.upstreamTimeoutMs = 300 // ensure settings override stays 300 after setup
      await sharedMemoryDb.prisma.mcpTool.updateMany({
        where: { integrationId: 'int_1', name: 'mail.create_draft' },
        data: { enabled: true, customized: true },
      })

      const getTokenSpy = vi.fn(async () => ({ ok: true as const, accessToken: 'test-yandex-token' }))
      currentGetUpstreamToken = getTokenSpy

      const res = await callHandlerDirect({
        scopes: ['mcp:read', 'mcp:write'],
        body: { jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'mail.create_draft', arguments: { subject: 'slow', body: 'important text' } } },
      })

      expect(res.status).toBe(200)
      expect(res.headers.get('www-authenticate')).toBeNull()
      const json = await res.json()
      expect(json.result.isError).toBe(true)
      expect(json.result.content[0].text).toContain('проверьте результат в сервисе перед повтором')
      expect(JSON.stringify(json)).not.toContain('late response')

      expect(upstream!.stats.toolCallCount).toBe(1)
      expect(getTokenSpy).toHaveBeenCalledTimes(1)
      expect(getTokenSpy.mock.calls[0]).toEqual(['int_1']) // no forceRefresh on timeout
    }, 15_000)

    it('UpstreamRateLimitError (429 from upstream) returns isError:true without retries', async () => {
      await setupProxy({
        upstreamOptions: {
          onCallTool: () => ({ status: 429, headers: { 'Retry-After': '45' }, text: '{"error":"rate limit"}' }),
        },
      })
      const client = await connectSdkClient(CLIENT_READ_BEARER)
      const result = await client.callTool({ name: 'mail.list_folders', arguments: {} })
      expect(result.isError).toBe(true)
      expect(String(JSON.stringify(result.content))).toContain('лимит')
      expect(upstream!.stats.toolCallCount).toBe(1)
    }, 15_000)

    it('McpError from upstream (tool execution error) is surfaced as isError:true with readable message and no retry', async () => {
      await setupProxy({
        upstreamOptions: {
          onCallTool: () => ({
            status: 200,
            json: {
              jsonrpc: '2.0',
              id: 1,
              error: { code: -32602, message: 'Поиск только по периоду не поддерживается' },
            },
          }),
        },
      })
      vi.mocked(currentGetUpstreamToken).mockClear()
      const client = await connectSdkClient(CLIENT_READ_BEARER)
      const result = await client.callTool({ name: 'mail.search_messages', arguments: { period: '7d' } })
      expect(result.isError).toBe(true)
      expect(String(JSON.stringify(result.content))).toContain('Поиск только по периоду не поддерживается')
      expect(upstream!.stats.toolCallCount).toBe(1)
      expect(currentGetUpstreamToken).toHaveBeenCalledTimes(1)
    }, 15_000)

    it('local rate limit check blocks excessive upstream calls when exceeded', async () => {
      await setupProxy()
      rateLimitState.ok = false
      rateLimitState.retryAfterSec = 30
      const result = await (await connectSdkClient(CLIENT_READ_BEARER)).callTool({ name: 'mail.list_folders', arguments: {} })
      expect(result.isError).toBe(true)
      expect(String(JSON.stringify(result.content))).toContain('лимит вызовов прокси')
      expect(upstream!.stats.toolCallCount).toBe(0)
      expect(rateLimitCalls.some((c) => c.key === 'mcp_upstream_call:int_1' && c.limit === 120 && c.windowSeconds === 60)).toBe(true)
    }, 15_000)

    it('upstreamAuthScheme None calls upstream without token and without getUpstreamToken', async () => {
      upstream = await startMockUpstream({ skipAuth: true })
      const created = await sharedMemoryDb.prisma.mcpIntegration.create({
        data: {
          id: 'int_1',
          slug: 'yandex-mail',
          name: 'Public upstream',
          upstreamUrl: upstream.url,
          upstreamAuthScheme: 'None',
          allowPrivateUpstream: true,
          enabled: true,
          lastSyncedAt: new Date(),
        },
      })
      integrationRow = created
      await sharedMemoryDb.prisma.mcpTool.create({
        data: {
          integrationId: 'int_1',
          name: 'mail.list_folders',
          isReadOnly: true,
          enabled: true,
          inputSchemaJson: JSON.stringify({ type: 'object', properties: {} }),
          definitionJson: JSON.stringify({ name: 'mail.list_folders', inputSchema: { type: 'object', properties: {} } }),
        },
      })
      const getTokenSpy = vi.fn(async () => ({ ok: true as const, accessToken: 'should-not-be-used' }))
      currentGetUpstreamToken = getTokenSpy

      const res = await callHandlerDirect({
        scopes: ['mcp:read'],
        body: { jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'mail.list_folders', arguments: { folder: 'inbox' } } },
      })
      expect(res.status).toBe(200)
      const json = await res.json()
      expect(json.result.isError).toBeFalsy()
      expect(getTokenSpy).not.toHaveBeenCalled()
      expect(upstream.requests.every((r) => r.authorization === null)).toBe(true)
    })
  })

  describe('testCallTool (admin button)', () => {
    it('allows calling disabled (enabled=false) tool and returns { ok: true, result, durationMs }', async () => {
      await setupProxy()
      // mail.create_draft is enabled=false by default after sync
      const draftRow = (await sharedMemoryDb.prisma.mcpTool.findUnique({
        where: { integrationId_name: { integrationId: 'int_1', name: 'mail.create_draft' } },
      }))!
      expect(draftRow.enabled).toBe(false)

      const getToken = makeCountingTokenProvider('test-yandex-token')
      const result = await testCallTool({
        integrationId: 'int_1',
        toolName: 'mail.create_draft',
        args: { to: 'owner@example.com', subject: 'Проверка', body: 'Secret draft body' },
        getUpstreamToken: getToken.fn,
      })

      expect(result.ok).toBe(true)
      if (result.ok) {
        expect(typeof result.durationMs).toBe('number')
        expect(result.durationMs).toBeGreaterThanOrEqual(0)
        expect(String(JSON.stringify(result.result))).toContain('Проверка')
      }
      expect(getToken.calls).toHaveLength(1)
      expect(getToken.calls[0]).toEqual(['int_1', undefined]) // never forceRefresh
      expect(upstream!.stats.toolCallCount).toBe(1)
      const testAudit = auditCalls.find((a) => a.eventType === 'admin_tool_test')
      expect(testAudit).toMatchObject({ toolName: 'mail.create_draft', outcome: 'ok' })
    }, 15_000)

    it('returns tool_error when tool is not in catalog or integration missing, without upstream calls', async () => {
      await setupProxy()
      const getToken = makeCountingTokenProvider('test-yandex-token')

      const missingTool = await testCallTool({
        integrationId: 'int_1',
        toolName: 'mail.does_not_exist_in_catalog',
        args: {},
        getUpstreamToken: getToken.fn,
      })
      expect(missingTool).toMatchObject({ ok: false, kind: 'tool_error', durationMs: 0 })
      expect(getToken.calls).toHaveLength(0)

      const missingInt = await testCallTool({
        integrationId: 'nonexistent-int',
        toolName: 'mail.list_folders',
        args: {},
        getUpstreamToken: getToken.fn,
      })
      expect(missingInt.ok).toBe(false)
      expect(getToken.calls).toHaveLength(0)
      expect(upstream!.stats.toolCallCount).toBe(0)
    })

    it('does NOT retry on upstream 401 or timeout in testCallTool', async () => {
      await setupProxy()
      settingsState.upstreamTimeoutMs = 250
      let mode: '401' | 'hang' = '401'
      await upstream!.close()
      upstream = await startMockUpstream({
        validTokens: ['other-token'],
        onCallTool: () =>
          mode === 'hang'
            ? { hangMs: 10_000, json: { jsonrpc: '2.0', id: 1, result: { content: [] } } }
            : { status: 401, text: '{"error":"unauthorized"}' },
      })
      await sharedMemoryDb.prisma.mcpIntegration.updateMany({
        where: { id: 'int_1' },
        data: { upstreamUrl: upstream.url },
      })

      const getToken = makeCountingTokenProvider('test-yandex-token')
      const authResult = await testCallTool({
        integrationId: 'int_1',
        toolName: 'mail.list_folders',
        args: {},
        getUpstreamToken: getToken.fn,
      })
      expect(authResult.ok).toBe(false)
      if (!authResult.ok) expect(authResult.kind).toBe('upstream_auth')
      expect(upstream!.stats.toolCallCount).toBe(1)
      expect(getToken.calls).toHaveLength(1)

      mode = 'hang'
      // For hang mode token check must pass on upstream: add token to validTokens
      upstream!.validTokens.add('test-yandex-token')
      const timeoutResult = await testCallTool({
        integrationId: 'int_1',
        toolName: 'mail.list_folders',
        args: {},
        getUpstreamToken: getToken.fn,
      })
      expect(timeoutResult.ok).toBe(false)
      if (!timeoutResult.ok) expect(timeoutResult.kind).toBe('network')
      expect(upstream!.stats.toolCallCount).toBe(2) // only +1 from the timeout call
      expect(getToken.calls).toHaveLength(2)
    }, 15_000)

    it('masks accessToken with [redacted] when upstream error message echoes it (McpError and HTTP 500 paths)', async () => {
      let errorStyle: 'jsonrpc' | 'http500' = 'jsonrpc'
      await setupProxy({
        upstreamOptions: {
          onCallTool: () => {
            if (errorStyle === 'jsonrpc') {
              return {
                status: 200,
                json: {
                  jsonrpc: '2.0',
                  id: 1,
                  error: { code: -32000, message: 'Rejected credential test-yandex-token by remote policy' },
                },
              }
            }
            return { status: 500, text: 'Internal crash: token=test-yandex-token' }
          },
        },
      })
      const getToken = makeCountingTokenProvider('test-yandex-token')

      const r1 = await testCallTool({
        integrationId: 'int_1',
        toolName: 'mail.list_folders',
        args: { query: 'token' },
        getUpstreamToken: getToken.fn,
      })
      expect(r1.ok).toBe(false)
      if (!r1.ok) {
        expect(r1.kind).toBe('tool_error')
        expect(r1.error).not.toContain('test-yandex-token')
        expect(r1.error).toContain('[redacted]')
      }

      errorStyle = 'http500'
      const r2 = await testCallTool({
        integrationId: 'int_1',
        toolName: 'mail.list_folders',
        args: {},
        getUpstreamToken: getToken.fn,
      })
      expect(r2.ok).toBe(false)
      if (!r2.ok) {
        expect(r2.error).not.toContain('test-yandex-token')
        expect(r2.error).toContain('[redacted]')
      }
      expect(upstream!.stats.toolCallCount).toBe(2) // 1 per attempt, no retries
    }, 15_000)
  })

  describe('review R-MCP regressions (items 5, 6, 7)', () => {
    it('item 5: background SSE GET 401 does NOT trigger forceRefresh retry or reauth_required when tools/call returns McpError', async () => {
      await setupProxy({
        upstreamOptions: {
          sseGetStatus: 401, // background GET SSE returns 401; tools/call returns tool-level McpError
          onCallTool: () => ({
            status: 200,
            json: {
              jsonrpc: '2.0',
              id: 1,
              error: { code: -32602, message: 'Нужен хотя бы один фильтр для поиска писем' },
            },
          }),
        },
      })
      vi.mocked(currentGetUpstreamToken).mockClear()

      const client = await connectSdkClient(CLIENT_READ_BEARER)
      const result = await client.callTool({ name: 'mail.search_messages', arguments: {} })

      expect(result.isError).toBe(true)
      expect(String(JSON.stringify(result.content))).toContain('Нужен хотя бы один фильтр для поиска писем')
      // Exactly ONE token request and ONE tools/call on upstream (NO forceRefresh retry!)
      expect(currentGetUpstreamToken).toHaveBeenCalledTimes(1)
      expect(currentGetUpstreamToken).toHaveBeenCalledWith('int_1')
      expect(upstream!.stats.toolCallCount).toBe(1)

      const dbIntegration = (await sharedMemoryDb.prisma.mcpIntegration.findUnique({ where: { id: 'int_1' } }))!
      expect(dbIntegration.credentialStatus).toBe('active')
      expect(auditCalls.some((a) => a.eventType === 'upstream_reauth_required')).toBe(false)
    }, 20_000)

    it('item 6: legacy toolResult envelope is converted to normal CallToolResult text content (string and object)', async () => {
      let legacyPayload: unknown = 'legacy plain string output'
      await setupProxy({
        upstreamOptions: {
          onCallTool: () => ({
            status: 200,
            json: { jsonrpc: '2.0', id: 1, result: { toolResult: legacyPayload, _meta: { source: 'legacy-upstream' } } },
          }),
        },
      })
      const client = await connectSdkClient(CLIENT_READ_BEARER)

      const r1 = await client.callTool({ name: 'mail.list_folders', arguments: {} })
      expect(r1.content).toEqual([{ type: 'text', text: 'legacy plain string output' }])
      expect(r1.isError).toBe(false)
      expect(r1._meta).toMatchObject({ source: 'legacy-upstream' })

      legacyPayload = { folders: ['INBOX', 'Sent'], total: 2 }
      const r2 = await client.callTool({ name: 'mail.list_folders', arguments: {} })
      expect(r2.content).toEqual([{ type: 'text', text: '{"folders":["INBOX","Sent"],"total":2}' }])
      expect(r2.isError).toBe(false)

      // testCallTool also normalizes legacy envelope
      const adminRes = await testCallTool({
        integrationId: 'int_1',
        toolName: 'mail.list_folders',
        args: {},
        getUpstreamToken: currentGetUpstreamToken,
      })
      expect(adminRes.ok).toBe(true)
      if (adminRes.ok) {
        const content = (adminRes.result as { content?: Array<{ text?: string }> }).content
        expect(content?.[0]?.text).toBe('{"folders":["INBOX","Sent"],"total":2}')
      }
    }, 20_000)

    it('item 6: ZodError on malformed upstream callTool result returns unexpected-format text without retry (tool_error kind in testCallTool)', async () => {
      await setupProxy({
        upstreamOptions: {
          onCallTool: () => ({
            status: 200,
            json: {
              jsonrpc: '2.0',
              id: 1,
              result: { content: 'this-should-have-been-an-array', isError: 'not-a-boolean' },
            },
          }),
        },
      })
      vi.mocked(currentGetUpstreamToken).mockClear()

      const res = await callHandlerDirect({
        scopes: ['mcp:read'],
        body: { jsonrpc: '2.0', id: 55, method: 'tools/call', params: { name: 'mail.list_folders', arguments: {} } },
      })
      expect(res.status).toBe(200)
      expect(res.headers.get('www-authenticate')).toBeNull()
      const json = await res.json()
      expect(json.result.isError).toBe(true)
      expect(json.result.content[0].text).toBe('Внешний инструмент вернул ответ неожиданного формата.')
      expect(currentGetUpstreamToken).toHaveBeenCalledTimes(1) // NO retry on schema error
      expect(upstream!.stats.toolCallCount).toBe(1)

      const adminRes = await testCallTool({
        integrationId: 'int_1',
        toolName: 'mail.list_folders',
        args: {},
        getUpstreamToken: currentGetUpstreamToken,
      })
      expect(adminRes.ok).toBe(false)
      if (!adminRes.ok) {
        expect(adminRes.kind).toBe('tool_error')
        expect(adminRes.error).toBe('Внешний инструмент вернул ответ неожиданного формата.')
      }
      expect(currentGetUpstreamToken).toHaveBeenCalledTimes(2) // only 1 for testCallTool
      expect(upstream!.stats.toolCallCount).toBe(2)
    }, 20_000)

    it('item 6: batch tools/call lacking scope uses tool_meta _meta challenge in tool_meta mode and plain isError in http403 mode', async () => {
      await setupProxy()
      await sharedMemoryDb.prisma.mcpTool.updateMany({
        where: { integrationId: 'int_1', name: 'mail.create_draft' },
        data: { enabled: true, customized: true },
      })

      const batchBody = [
        { jsonrpc: '2.0', id: 'batch-1', method: 'tools/call', params: { name: 'mail.create_draft', arguments: {} } },
      ]
      const makeReq = () =>
        new Request('https://selickiy.space/mcp/yandex-mail', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
          body: JSON.stringify(batchBody),
        })

      settingsState.scopeChallengeMode = 'tool_meta'
      const metaRes = await handleMcpProxyRequest({
        integration: integrationRow,
        auth: makeProxyTokenContext(['mcp:read']),
        request: makeReq(),
        parsedBody: batchBody,
        getUpstreamToken: currentGetUpstreamToken,
      })
      expect(metaRes.status).toBe(200)
      expect(metaRes.headers.get('www-authenticate')).toBeNull()
      const metaJson = await metaRes.json()
      const metaResult = Array.isArray(metaJson) ? metaJson[0].result : metaJson.result
      expect(metaResult.isError).toBe(true)
      expect(metaResult._meta?.['mcp/www_authenticate']).toBeDefined()
      expect(metaResult._meta['mcp/www_authenticate'][0]).toContain('Bearer error="insufficient_scope"')

      settingsState.scopeChallengeMode = 'http403'
      const http403Res = await handleMcpProxyRequest({
        integration: integrationRow,
        auth: makeProxyTokenContext(['mcp:read']),
        request: makeReq(),
        parsedBody: batchBody,
        getUpstreamToken: currentGetUpstreamToken,
      })
      expect(http403Res.status).toBe(200)
      expect(http403Res.headers.get('www-authenticate')).toBeNull()
      const hJson = await http403Res.json()
      const hResult = Array.isArray(hJson) ? hJson[0].result : hJson.result
      expect(hResult.isError).toBe(true)
      expect(hResult._meta?.['mcp/www_authenticate']).toBeUndefined()

      expect(upstream!.stats.toolCallCount).toBe(0)
    }, 20_000)

    it('item 6: JSON-RPC notification tools/call (without id) bypasses pre-check and gets 202 with 0 upstream calls', async () => {
      await setupProxy()
      await sharedMemoryDb.prisma.mcpTool.updateMany({
        where: { integrationId: 'int_1', name: 'mail.create_draft' },
        data: { enabled: true, customized: true },
      })
      settingsState.scopeChallengeMode = 'http403'
      vi.mocked(currentGetUpstreamToken).mockClear()

      const notification = { jsonrpc: '2.0', method: 'tools/call', params: { name: 'mail.create_draft', arguments: {} } }
      const res = await callHandlerDirect({
        scopes: ['mcp:read'],
        body: notification,
      })
      expect(res.status).toBe(202)
      expect(res.headers.get('www-authenticate')).toBeNull()
      expect(upstream!.stats.toolCallCount).toBe(0)
      expect(currentGetUpstreamToken).not.toHaveBeenCalled()
    }, 15_000)

    it('item 7: stale tools/call 401 does NOT overwrite credentialStatus reauth_required if credentialsVersion changed concurrently', async () => {
      await setupProxy({ integrationOverrides: { credentialsVersion: 4, credentialStatus: 'active' } })
      await sharedMemoryDb.prisma.mcpTool.updateMany({
        where: { integrationId: 'int_1', name: 'mail.create_draft' },
        data: { enabled: true, customized: true },
      })
      integrationRow = (await sharedMemoryDb.prisma.mcpIntegration.findUnique({ where: { id: 'int_1' } }))!
      upstream!.validTokens.clear() // reject every token with 401

      const getTokenSpy = vi.fn(async (_id: string, opts?: { forceRefresh?: boolean }) => {
        if (opts?.forceRefresh) {
          // Simulate a concurrent admin/token-worker successfully saving fresh credentials (version 4 -> 5)
          await sharedMemoryDb.prisma.mcpIntegration.updateMany({
            where: { id: 'int_1' },
            data: { credentialsVersion: { increment: 1 }, credentialStatus: 'active' },
          })
          return { ok: true as const, accessToken: 'concurrently-saved-token' }
        }
        return { ok: true as const, accessToken: 'test-yandex-token' }
      })
      currentGetUpstreamToken = getTokenSpy

      const res = await callHandlerDirect({
        scopes: ['mcp:read', 'mcp:write'],
        body: { jsonrpc: '2.0', id: 88, method: 'tools/call', params: { name: 'mail.create_draft', arguments: { subject: 'x' } } },
      })
      expect(res.status).toBe(200)
      expect(res.headers.get('www-authenticate')).toBeNull()
      const json = await res.json()
      expect(json.result.isError).toBe(true)
      expect(json.result.content[0].text).toContain('Доступ внешнего сервиса истёк или отозван')

      const dbIntegration = (await sharedMemoryDb.prisma.mcpIntegration.findUnique({ where: { id: 'int_1' } }))!
      expect(dbIntegration.credentialsVersion).toBe(5)
      expect(dbIntegration.credentialStatus).toBe('active') // preserved thanks to credentialsVersion guard!
    }, 20_000)
  })

  describe('audit hygiene', () => {
    it('never logs tool call arguments or email response bodies or tokens into McpAuditEvent', async () => {
      await setupProxy({
        upstreamOptions: {
          onCallTool: () => ({
            status: 200,
            json: {
              jsonrpc: '2.0',
              id: 1,
              result: {
                content: [{ type: 'text', text: 'VERY_SECRET_EMAIL_HTML_BODY_987654' }],
              },
            },
          }),
        },
      })
      const client = await connectSdkClient(CLIENT_READ_BEARER)
      const secretArgs = { query: 'CONFIDENTIAL_QUERY_STRING_12345', to: 'private.recipient@example.com' }
      const result = await client.callTool({ name: 'mail.search_messages', arguments: secretArgs })
      expect(JSON.stringify(result.content)).toContain('VERY_SECRET_EMAIL_HTML_BODY_987654')

      await testCallTool({
        integrationId: 'int_1',
        toolName: 'mail.list_folders',
        args: secretArgs,
        getUpstreamToken: currentGetUpstreamToken,
      })

      const serializedAudit = JSON.stringify(auditCalls)
      expect(serializedAudit).not.toContain('CONFIDENTIAL_QUERY_STRING_12345')
      expect(serializedAudit).not.toContain('private.recipient@example.com')
      expect(serializedAudit).not.toContain('VERY_SECRET_EMAIL_HTML_BODY_987654')
      expect(serializedAudit).not.toContain('test-yandex-token')
      expect(serializedAudit).not.toContain(CLIENT_READ_BEARER)

      for (const entry of auditCalls) {
        expect(entry).not.toHaveProperty('args')
        expect(entry).not.toHaveProperty('arguments')
        expect(entry).not.toHaveProperty('result')
        expect(entry).not.toHaveProperty('message')
        expect(entry).not.toHaveProperty('content')
      }
    }, 20_000)
  })
})

function makeCountingTokenProvider(accessToken: string) {
  const calls: Array<[string, { forceRefresh?: boolean } | undefined]> = []
  const fn: GetUpstreamTokenFn = async (integrationId, options) => {
    calls.push([integrationId, options])
    return { ok: true, accessToken }
  }
  return { fn, calls }
}
