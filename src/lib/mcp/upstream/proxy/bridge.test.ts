import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { listAllTools, withUpstreamClient } from './bridge'
import { IncompleteToolsListError, UpstreamAuthError, UpstreamRateLimitError } from './errors'
import { SsrfBlockedError } from '@/lib/mcp/ssrf'
import { defaultYandexUpstreamTools, startMockUpstream, type MockUpstreamServer } from './testDoubles'

vi.mock('@/lib/prisma', async () => {
  const { sharedMemoryDb } = await import('./testDoubles')
  return { prisma: sharedMemoryDb.prisma }
})

describe('upstream bridge', () => {
  let upstream: MockUpstreamServer | null = null

  beforeEach(() => {
    process.env.MCP_OAUTH_ISSUER = 'https://selickiy.space'
  })

  afterEach(async () => {
    if (upstream) await upstream.close()
    upstream = null
    delete process.env.MCP_OAUTH_ISSUER
  })

  it('connects with OAuth Authorization header, keeps Content-Type/Accept and lists tools via pagination', async () => {
    upstream = await startMockUpstream({ pageSize: 3 })
    const integration = {
      id: 'int_1',
      upstreamUrl: upstream.url,
      upstreamAuthScheme: 'OAuth',
      allowPrivateUpstream: true,
    }

    const result = await withUpstreamClient(
      integration,
      'test-yandex-token',
      async (client) => listAllTools(client),
      { timeoutMs: 5000 },
    )

    expect(result).toHaveLength(13)
    const listRequests = upstream.requests.filter((r) => r.method === 'tools/list')
    // 13 tools with pageSize 3 -> 5 pages (3,3,3,3,1)
    expect(listRequests).toHaveLength(5)
    expect(upstream.requests.length).toBeGreaterThan(0)
    for (const req of upstream.requests) {
      expect(req.authorization).toBe('OAuth test-yandex-token')
      expect(req.path).toBe('/v1/mail/mcp')
    }
    const postRequest = upstream.requests.find((r) => r.method === 'tools/list')
    expect(postRequest?.contentType).toContain('application/json')
  }, 15_000)

  it('supports Bearer scheme and omits Authorization entirely for None scheme', async () => {
    upstream = await startMockUpstream({ authScheme: 'Bearer', validTokens: ['bearer-tok-123'] })
    const bearerRes = await withUpstreamClient(
      {
        id: 'int_1',
        upstreamUrl: upstream.url,
        upstreamAuthScheme: 'Bearer',
        allowPrivateUpstream: true,
      },
      'bearer-tok-123',
      (client) => client.listTools(),
      { timeoutMs: 5000 },
    )
    expect(bearerRes.tools).toHaveLength(13)
    expect(upstream.requests.at(-1)?.authorization).toBe('Bearer bearer-tok-123')

    upstream.validTokens.clear()
    await upstream.close()
    upstream = await startMockUpstream({ skipAuth: true })
    const noneRes = await withUpstreamClient(
      {
        id: 'int_2',
        upstreamUrl: upstream.url,
        upstreamAuthScheme: 'None',
        allowPrivateUpstream: true,
      },
      'should-not-be-sent',
      (client) => client.listTools(),
      { timeoutMs: 5000 },
    )
    expect(noneRes.tools).toHaveLength(13)
    for (const req of upstream.requests) {
      expect(req.authorization).toBeNull()
    }
  }, 15_000)

  it('throws UpstreamAuthError on upstream 401 from tools/list', async () => {
    upstream = await startMockUpstream({ validTokens: ['different-token'] })
    await expect(
      withUpstreamClient(
        { id: 'int_1', upstreamUrl: upstream.url, upstreamAuthScheme: 'OAuth', allowPrivateUpstream: true },
        'wrong-token',
        (client) => client.listTools(),
        { timeoutMs: 5000 },
      ),
    ).rejects.toBeInstanceOf(UpstreamAuthError)
  })

  it('throws UpstreamRateLimitError with retryAfterSec on upstream 429', async () => {
    upstream = await startMockUpstream({
      onCallTool: () => ({ status: 429, headers: { 'Retry-After': '17' }, text: '{"error":"too many"}' }),
    })
    let caught: unknown
    try {
      await withUpstreamClient(
        { id: 'int_1', upstreamUrl: upstream.url, upstreamAuthScheme: 'OAuth', allowPrivateUpstream: true },
        'test-yandex-token',
        (client) => client.callTool({ name: 'mail.list_folders', arguments: {} }),
        { timeoutMs: 5000 },
      )
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(UpstreamRateLimitError)
    expect((caught as UpstreamRateLimitError).retryAfterSec).toBe(17)
    expect(upstream.stats.toolCallCount).toBe(1)
  })

  it('never follows redirects to another path (redirect: error) and never leaks Authorization there', async () => {
    upstream = await startMockUpstream({
      onCallTool: () => ({
        status: 302,
        headers: { Location: `http://127.0.0.1${'/redirect-target'}` },
        text: '',
      }),
    })
    // Also build a second upstream path test: redirect to absolute other origin path.
    await expect(
      withUpstreamClient(
        { id: 'int_1', upstreamUrl: upstream.url, upstreamAuthScheme: 'OAuth', allowPrivateUpstream: true },
        'test-yandex-token',
        (client) => client.callTool({ name: 'mail.create_draft', arguments: {} }),
        { timeoutMs: 5000 },
      ),
    ).rejects.toBeDefined()
    expect(upstream.requests.some((r) => r.path === '/redirect-target')).toBe(false)
  })

  it('aborts hanging tools/call via timeout without any retry (upstream sees exactly 1 call)', async () => {
    upstream = await startMockUpstream({
      onCallTool: () => ({
        hangMs: 15_000,
        json: { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'too late' }] } },
      }),
    })
    const started = Date.now()
    await expect(
      withUpstreamClient(
        { id: 'int_1', upstreamUrl: upstream.url, upstreamAuthScheme: 'OAuth', allowPrivateUpstream: true },
        'test-yandex-token',
        (client) => client.callTool({ name: 'mail.create_draft', arguments: { subject: 'x' } }),
        { timeoutMs: 300 },
      ),
    ).rejects.toBeDefined()
    expect(Date.now() - started).toBeLessThan(5000)
    expect(upstream.stats.toolCallCount).toBe(1)
  })

  it('listAllTools throws IncompleteToolsListError on >50 pages, >500 items, or repeated cursor (never silent truncation)', async () => {
    const pageTools = (offset: number, count: number) =>
      Array.from({ length: count }, (_, i) => ({
        name: `tool_${offset + i}`,
        inputSchema: { type: 'object' as const, properties: {} },
      }))

    // Small pages -> would exceed the 50-page limit with more pages still available
    const smallPages = vi.fn(async (params?: { cursor?: string }) => {
      const start = params?.cursor ? Number(params.cursor) : 0
      return { tools: pageTools(start, 5), nextCursor: String(start + 5) }
    })
    await expect(listAllTools({ listTools: smallPages } as unknown as Client)).rejects.toBeInstanceOf(IncompleteToolsListError)
    expect(smallPages).toHaveBeenCalledTimes(50)

    // Larger pages -> would exceed the 500-tool limit with more pages still available
    const bigPages = vi.fn(async (params?: { cursor?: string }) => {
      const start = params?.cursor ? Number(params.cursor) : 0
      return { tools: pageTools(start, 40), nextCursor: String(start + 40) }
    })
    await expect(listAllTools({ listTools: bigPages } as unknown as Client)).rejects.toMatchObject({
      code: 'INCOMPLETE_TOOLS_LIST',
    })

    // Repeated cursor loop (cycle of cursors A -> B -> A)
    const cycleCursors = ['A', 'B', 'A']
    let cycleIdx = 0
    const loopList = vi.fn(async () => ({
      tools: pageTools(0, 1),
      nextCursor: cycleCursors[cycleIdx++ % cycleCursors.length],
    }))
    await expect(listAllTools({ listTools: loopList } as unknown as Client)).rejects.toBeInstanceOf(IncompleteToolsListError)

    // Exact 500 tools ending cleanly (no nextCursor) IS complete and returns all 500.
    const exactFiveHundred = vi.fn()
      .mockResolvedValueOnce({ tools: pageTools(0, 250), nextCursor: 'last' })
      .mockResolvedValueOnce({ tools: pageTools(250, 250) })
    const exactResult = await listAllTools({ listTools: exactFiveHundred } as unknown as Client)
    expect(exactResult).toHaveLength(500)

    const single = await listAllTools({
      listTools: async () => ({ tools: defaultYandexUpstreamTools().slice(0, 2) as never }),
    } as unknown as Client)
    expect(single).toHaveLength(2)
  })

  it('blocks cloud metadata IP 169.254.169.254 even when allowPrivateUpstream is true (no token sent)', async () => {
    await expect(
      withUpstreamClient(
        {
          id: 'ssrf_test',
          upstreamUrl: 'http://169.254.169.254/latest/meta-data',
          upstreamAuthScheme: 'OAuth',
          allowPrivateUpstream: true,
        },
        'test-yandex-token',
        (client) => client.listTools(),
        { timeoutMs: 2000 },
      ),
    ).rejects.toBeInstanceOf(SsrfBlockedError)
  })

  it('shares a single deadline budget across connect and fn (not separate timeout per fetch)', async () => {
    upstream = await startMockUpstream({
      initializeDelayMs: 400,
      onCallTool: () => ({
        hangMs: 15_000,
        json: { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'too late' }] } },
      }),
    })
    const started = Date.now()
    await expect(
      withUpstreamClient(
        { id: 'int_1', upstreamUrl: upstream.url, upstreamAuthScheme: 'OAuth', allowPrivateUpstream: true },
        'test-yandex-token',
        (client) => client.callTool({ name: 'mail.create_draft', arguments: { subject: 'deadline' } }),
        { timeoutMs: 650 },
      ),
    ).rejects.toBeDefined()
    const elapsed = Date.now() - started
    // Shared deadline expires ~650ms after start (separate per-fetch timeouts would take ~400+650=1050ms+).
    expect(elapsed).toBeLessThan(950)
    expect(upstream.stats.toolCallCount).toBe(1)
  }, 10_000)

  it('terminates upstream session best-effort via DELETE when upstream issued a session id', async () => {
    upstream = await startMockUpstream({ sessionId: 'upstream-session-abc-123' })
    await withUpstreamClient(
      { id: 'int_1', upstreamUrl: upstream.url, upstreamAuthScheme: 'OAuth', allowPrivateUpstream: true },
      'test-yandex-token',
      (client) => client.listTools(),
      { timeoutMs: 5000 },
    )
    expect(upstream.stats.deleteCount).toBe(1)
    expect(upstream.lastSessionIdHeader).toBe('upstream-session-abc-123')
  }, 10_000)
})
