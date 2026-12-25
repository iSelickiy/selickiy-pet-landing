import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { GetUpstreamTokenFn } from '@/lib/mcp/types'
import { auditCalls, defaultYandexUpstreamTools, resetSharedDoubles, sharedMemoryDb, startMockUpstream, type MockUpstreamServer } from './testDoubles'
import { syncIntegrationTools } from './syncTools'
import { normalizeInputSchema, resolveSyncPolicy } from './toolFormat'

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
  const { rateLimitState } = await import('./testDoubles')
  return {
    checkRateLimit: async () => ({ ok: rateLimitState.ok, remaining: 10, retryAfterSec: 0 }),
  }
})

function makeTokenProvider(accessToken = 'test-yandex-token') {
  return vi.fn(async () => ({
    ok: true as const,
    accessToken,
  }))
}

describe('syncIntegrationTools', () => {
  let upstream: MockUpstreamServer | null = null

  beforeEach(() => {
    resetSharedDoubles()
    process.env.MCP_OAUTH_ISSUER = 'https://selickiy.space'
  })

  afterEach(async () => {
    if (upstream) await upstream.close()
    upstream = null
    delete process.env.MCP_OAUTH_ISSUER
  })

  async function seedIntegration(overrides: Record<string, unknown> = {}) {
    const row = await sharedMemoryDb.prisma.mcpIntegration.create({
      data: {
        id: 'int_yandex',
        slug: 'yandex-mail',
        name: 'Яндекс Почта',
        upstreamUrl: upstream!.url,
        upstreamAuthScheme: 'OAuth',
        allowPrivateUpstream: true,
        enabled: true,
        credentialStatus: 'refresh_failed',
        lastErrorCode: 'previous_error',
        ...overrides,
      },
    })
    return row
  }

  it('syncs universal defaults: 7 read enabled, 6 write disabled, active status and audit', async () => {
    upstream = await startMockUpstream()
    await seedIntegration()
    const getToken = makeTokenProvider()

    const result = await syncIntegrationTools('int_yandex', getToken as unknown as GetUpstreamTokenFn)

    expect(result).toEqual({ ok: true, total: 13, enabled: 7 })
    expect(getToken).toHaveBeenCalledTimes(1)

    const rows = await sharedMemoryDb.prisma.mcpTool.findMany({ where: { integrationId: 'int_yandex' } })
    expect(rows).toHaveLength(13)
    const readRows = rows.filter((r: { isReadOnly: boolean }) => r.isReadOnly)
    const writeRows = rows.filter((r: { isReadOnly: boolean }) => !r.isReadOnly)
    expect(readRows).toHaveLength(7)
    expect(readRows.every((r: { enabled: boolean }) => r.enabled)).toBe(true)
    expect(writeRows).toHaveLength(6)
    expect(writeRows.every((r: { enabled: boolean }) => !r.enabled)).toBe(true)
    expect(rows.every((r: { customized: boolean }) => r.customized === false)).toBe(true)

    const draft = rows.find((r: { name: string }) => r.name === 'mail.create_draft')!
    expect(draft.enabled).toBe(false)
    expect(draft.isReadOnly).toBe(false)
    expect(JSON.parse(draft.inputSchemaJson).type).toBe('object')
    expect(JSON.parse(draft.definitionJson).name).toBe('mail.create_draft')

    const integration = (await sharedMemoryDb.prisma.mcpIntegration.findUnique({ where: { id: 'int_yandex' } }))!
    expect(integration.lastSyncedAt).toBeInstanceOf(Date)
    expect(integration.lastCheckedAt).toBeInstanceOf(Date)
    expect(integration.credentialStatus).toBe('active')
    expect(integration.lastErrorCode).toBeNull()

    const syncAudit = auditCalls.find((c) => c.eventType === 'upstream_synced')
    expect(syncAudit).toMatchObject({ outcome: 'ok', integrationId: 'int_yandex' })
    expect(JSON.stringify(auditCalls)).not.toContain('test-yandex-token')
    for (const req of upstream.requests) {
      expect(req.authorization).toBe('OAuth test-yandex-token')
    }
  }, 15_000)

  it('defaults brand-new read-only tools to enabled=true and write/unknown tools to enabled=false on any upstream', async () => {
    const tools = defaultYandexUpstreamTools()
    tools.push(
      {
        name: 'mail.brand_new_tool',
        description: 'New read tool from upstream',
        inputSchema: { type: 'object', properties: {} },
        annotations: { readOnlyHint: true },
      },
      {
        name: 'mail.get_extra',
        description: 'New read tool classified by verb',
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'mail.brand_new_write',
        description: 'New write tool without annotations',
        inputSchema: { type: 'object', properties: {} },
      },
    )
    upstream = await startMockUpstream({ tools })
    await seedIntegration()

    const result = await syncIntegrationTools('int_yandex', makeTokenProvider() as unknown as GetUpstreamTokenFn)
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.enabled).toBe(9) // 7 base read + 2 new read tools

    for (const name of ['mail.brand_new_tool', 'mail.get_extra']) {
      const row = (await sharedMemoryDb.prisma.mcpTool.findUnique({
        where: { integrationId_name: { integrationId: 'int_yandex', name } },
      }))!
      expect(row.isReadOnly).toBe(true)
      expect(row.enabled).toBe(true)
      expect(row.customized).toBe(false)
    }

    const writeRow = (await sharedMemoryDb.prisma.mcpTool.findUnique({
      where: { integrationId_name: { integrationId: 'int_yandex', name: 'mail.brand_new_write' } },
    }))!
    expect(writeRow.isReadOnly).toBe(false)
    expect(writeRow.enabled).toBe(false)
  })

  it('applies universal annotation-first and verb-heuristic defaults on any upstream', async () => {
    upstream = await startMockUpstream({
      authScheme: 'Bearer',
      validTokens: ['bearer-upstream-tok'],
      tools: [
        { name: 'docs.read', inputSchema: { type: 'object', properties: { id: { type: 'string' } } }, annotations: { readOnlyHint: true } },
        { name: 'docs.no_hint', inputSchema: { type: 'object' } },
        { name: 'docs.list_pages', inputSchema: { type: 'object' } },
        { name: 'docs.write', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: false } },
      ],
    })
    await seedIntegration({ upstreamAuthScheme: 'Bearer' })

    const result = await syncIntegrationTools('int_yandex', makeTokenProvider('bearer-upstream-tok') as unknown as GetUpstreamTokenFn)
    expect(result).toEqual({ ok: true, total: 4, enabled: 2 })

    const rows = await sharedMemoryDb.prisma.mcpTool.findMany({ where: { integrationId: 'int_yandex' } })
    const byName = new Map<string, { isReadOnly: boolean; enabled: boolean }>(rows.map((r: { name: string; isReadOnly: boolean; enabled: boolean }) => [r.name, r]))
    expect(byName.get('docs.read')).toMatchObject({ isReadOnly: true, enabled: true })
    expect(byName.get('docs.no_hint')).toMatchObject({ isReadOnly: false, enabled: false })
    expect(byName.get('docs.list_pages')).toMatchObject({ isReadOnly: true, enabled: true })
    expect(byName.get('docs.write')).toMatchObject({ isReadOnly: false, enabled: false })

    // Pure policy & schema normalization checks for non-boolean hints and non-standard inputSchema
    expect(resolveSyncPolicy({ name: 'x', annotations: { readOnlyHint: 'true' } })).toEqual({ isReadOnly: false, defaultEnabled: false })
    expect(resolveSyncPolicy({ name: 'list_x', annotations: { readOnlyHint: 'false' } })).toEqual({ isReadOnly: true, defaultEnabled: true })
    expect(resolveSyncPolicy({ name: 'mail.unlisted_new', annotations: { readOnlyHint: true } })).toEqual({ isReadOnly: true, defaultEnabled: true })
    expect(normalizeInputSchema({ properties: { a: { type: 'string' } } })).toEqual({ type: 'object', properties: { a: { type: 'string' } } })
    expect(normalizeInputSchema({ type: 'array' })).toEqual({ type: 'object', properties: {} })
    expect(normalizeInputSchema('not-an-object')).toEqual({ type: 'object', properties: {} })
  })

  describe('resolveSyncPolicy (universal classification)', () => {
    const thirteenDottedNames = [
      'mail.list_folders',
      'mail.list_labels',
      'mail.search_messages',
      'mail.list_messages_in_folder',
      'mail.list_messages_by_label',
      'mail.get_message',
      'mail.read_message',
      'mail.create_draft',
      'mail.update_draft',
      'mail.move_messages',
      'mail.add_message_labels',
      'mail.remove_message_labels',
      'mail.delete_message',
    ]
    const sevenReadNames = thirteenDottedNames.slice(0, 7)

    it('classifies 13 dotted names via pure verb heuristic without annotations (7 read, 6 write)', () => {
      for (const name of thirteenDottedNames) {
        const isRead = sevenReadNames.includes(name)
        expect(resolveSyncPolicy({ name })).toEqual({ isReadOnly: isRead, defaultEnabled: isRead })
        expect(resolveSyncPolicy({ name, annotations: {} })).toEqual({ isReadOnly: isRead, defaultEnabled: isRead })
        expect(resolveSyncPolicy({ name, annotations: { readOnlyHint: 'yes' } })).toEqual({
          isReadOnly: isRead,
          defaultEnabled: isRead,
        })
      }
    })

    it('syncIntegrationTools enables exactly the 7 verb-read tools when upstream omits annotations entirely', async () => {
      upstream = await startMockUpstream({
        tools: thirteenDottedNames.map((name) => ({
          name,
          description: `Tool ${name}`,
          inputSchema: { type: 'object', properties: {} },
          // Deliberately NO annotations property at all.
        })),
      })
      await seedIntegration()

      const result = await syncIntegrationTools('int_yandex', makeTokenProvider() as unknown as GetUpstreamTokenFn)
      expect(result).toEqual({ ok: true, total: 13, enabled: 7 })

      const rows = await sharedMemoryDb.prisma.mcpTool.findMany({ where: { integrationId: 'int_yandex' } })
      expect(rows).toHaveLength(13)
      expect(rows.filter((r) => r.isReadOnly).map((r) => r.name).sort()).toEqual([...sevenReadNames].sort())
      expect(rows.filter((r) => r.enabled).map((r) => r.name).sort()).toEqual([...sevenReadNames].sort())
      for (const row of rows) {
        const shouldBeRead = sevenReadNames.includes(row.name)
        expect(row.isReadOnly).toBe(shouldBeRead)
        expect(row.enabled).toBe(shouldBeRead)
      }
    })

    it('gives explicit boolean annotations.readOnlyHint priority over the name verb', () => {
      expect(resolveSyncPolicy({ name: 'create_something', annotations: { readOnlyHint: true } })).toEqual({
        isReadOnly: true,
        defaultEnabled: true,
      })
      expect(resolveSyncPolicy({ name: 'mail.create_draft', annotations: { readOnlyHint: true } })).toEqual({
        isReadOnly: true,
        defaultEnabled: true,
      })
      expect(resolveSyncPolicy({ name: 'list_items', annotations: { readOnlyHint: false } })).toEqual({
        isReadOnly: false,
        defaultEnabled: false,
      })
      expect(resolveSyncPolicy({ name: 'svc/get_item', annotations: { readOnlyHint: false } })).toEqual({
        isReadOnly: false,
        defaultEnabled: false,
      })
    })

    it('classifies dotless names, slash-separated segments, case-insensitivity and underscore prefix rules', () => {
      for (const name of ['list_items', 'get_item', 'read_item', 'search_q', 'find_by_id', 'svc/list_all', 'svc/v2/get_item']) {
        expect(resolveSyncPolicy({ name })).toEqual({ isReadOnly: true, defaultEnabled: true })
      }
      for (const name of ['create_item', 'delete_item', 'update_user', 'move_task', 'svc/delete_row']) {
        expect(resolveSyncPolicy({ name })).toEqual({ isReadOnly: false, defaultEnabled: false })
      }
      // Regex is case-insensitive, but requires underscore after the verb (camelCase listItems is not list_*).
      expect(resolveSyncPolicy({ name: 'LIST_ITEMS' })).toEqual({ isReadOnly: true, defaultEnabled: true })
      expect(resolveSyncPolicy({ name: 'svc/Get_User' })).toEqual({ isReadOnly: true, defaultEnabled: true })
      expect(resolveSyncPolicy({ name: 'listItems' })).toEqual({ isReadOnly: false, defaultEnabled: false })
    })
  })

  it('preserves enabled on existing rows, customized flags on customized rows, and deletes vanished tools', async () => {
    upstream = await startMockUpstream()
    await seedIntegration()

    // Pre-existing rows before sync:
    await sharedMemoryDb.prisma.mcpTool.create({
      data: {
        integrationId: 'int_yandex',
        name: 'mail.read_message',
        description: 'old description',
        isReadOnly: false, // owner changed readOnly classification via UI
        enabled: true,
        customized: true,
      },
    })
    await sharedMemoryDb.prisma.mcpTool.create({
      data: {
        integrationId: 'int_yandex',
        name: 'mail.list_folders',
        description: 'old',
        isReadOnly: false, // stale isReadOnly: refreshed by sync when customized=false
        enabled: false, // disabled (customized=false in this fixture)
        customized: false,
      },
    })
    await sharedMemoryDb.prisma.mcpTool.create({
      data: {
        integrationId: 'int_yandex',
        name: 'mail.create_draft',
        description: 'old draft',
        isReadOnly: true, // stale isReadOnly: refreshed to false by sync when customized=false
        enabled: true, // owner enabled it: must survive sync even though it becomes a write tool
        customized: false,
      },
    })
    await sharedMemoryDb.prisma.mcpTool.create({
      data: {
        integrationId: 'int_yandex',
        name: 'mail.gone_forever',
        isReadOnly: true,
        enabled: true,
      },
    })
    await sharedMemoryDb.prisma.mcpIntegration.create({
      data: { id: 'int_other', slug: 'other', upstreamUrl: upstream.url },
    })
    await sharedMemoryDb.prisma.mcpTool.create({
      data: { integrationId: 'int_other', name: 'other.tool', isReadOnly: true, enabled: true },
    })

    const result = await syncIntegrationTools('int_yandex', makeTokenProvider() as unknown as GetUpstreamTokenFn)
    expect(result.ok).toBe(true)

    const rows = await sharedMemoryDb.prisma.mcpTool.findMany({ where: { integrationId: 'int_yandex' } })
    expect(rows).toHaveLength(13) // mail.gone_forever deleted, 13 current tools upserted

    const readMsg = rows.find((r: { name: string }) => r.name === 'mail.read_message')!
    expect(readMsg.customized).toBe(true)
    expect(readMsg.isReadOnly).toBe(false) // customized keeps isReadOnly
    expect(readMsg.enabled).toBe(true) // customized keeps enabled
    expect(readMsg.description).not.toBe('old description') // text/schema still refreshed

    const listFolders = rows.find((r: { name: string }) => r.name === 'mail.list_folders')!
    expect(listFolders.customized).toBe(false)
    expect(listFolders.enabled).toBe(false) // existing row preserves enabled even when customized=false
    expect(listFolders.isReadOnly).toBe(true) // non-customized refreshes isReadOnly

    const createDraft = rows.find((r: { name: string }) => r.name === 'mail.create_draft')!
    expect(createDraft.customized).toBe(false)
    expect(createDraft.enabled).toBe(true) // owner-enabled write tool is NOT auto-disabled on re-sync
    expect(createDraft.isReadOnly).toBe(false) // non-customized refreshes isReadOnly to policy

    // Repeat sync after manually toggling another row in DB: enabled must not reset
    await sharedMemoryDb.prisma.mcpTool.updateMany({
      where: { integrationId: 'int_yandex', name: 'mail.read_message' },
      data: { enabled: false },
    })
    await syncIntegrationTools('int_yandex', makeTokenProvider() as unknown as GetUpstreamTokenFn)
    const readMsgAfter = (await sharedMemoryDb.prisma.mcpTool.findUnique({
      where: { integrationId_name: { integrationId: 'int_yandex', name: 'mail.read_message' } },
    }))!
    expect(readMsgAfter.enabled).toBe(false)

    expect(await sharedMemoryDb.prisma.mcpTool.findMany({ where: { integrationId: 'int_other' } })).toHaveLength(1)
  }, 20_000)

  it('P1: empty upstream tools: [] does NOT delete tools/settings and returns UPSTREAM_EMPTY_TOOLS without touching status', async () => {
    upstream = await startMockUpstream()
    await seedIntegration({ credentialStatus: 'active', credentialsVersion: 3 })
    await syncIntegrationTools('int_yandex', makeTokenProvider() as unknown as GetUpstreamTokenFn)

    const beforeIntegration = (await sharedMemoryDb.prisma.mcpIntegration.findUnique({ where: { id: 'int_yandex' } }))!
    const beforeTools = await sharedMemoryDb.prisma.mcpTool.findMany({ where: { integrationId: 'int_yandex' } })
    expect(beforeTools).toHaveLength(13)
    expect(beforeIntegration.credentialStatus).toBe('active')

    // Owner customized a tool setting that must survive an empty upstream answer.
    await sharedMemoryDb.prisma.mcpTool.updateMany({
      where: { integrationId: 'int_yandex', name: 'mail.create_draft' },
      data: { enabled: true, customized: true },
    })

    upstream.tools = []
    const emptyResult = await syncIntegrationTools('int_yandex', makeTokenProvider() as unknown as GetUpstreamTokenFn)

    expect(emptyResult).toEqual({
      ok: false,
      code: 'UPSTREAM_EMPTY_TOOLS',
      message: 'Внешний сервис вернул 0 инструментов. Список ручек и настройки не изменены — проверьте права токена и сервис.',
    })

    const afterTools = await sharedMemoryDb.prisma.mcpTool.findMany({ where: { integrationId: 'int_yandex' } })
    expect(afterTools).toHaveLength(13) // nothing deleted!
    const draft = afterTools.find((r) => r.name === 'mail.create_draft')!
    expect(draft.enabled).toBe(true)
    expect(draft.customized).toBe(true)

    const afterIntegration = (await sharedMemoryDb.prisma.mcpIntegration.findUnique({ where: { id: 'int_yandex' } }))!
    expect(afterIntegration.lastSyncedAt).toEqual(beforeIntegration.lastSyncedAt) // unchanged
    expect(afterIntegration.credentialStatus).toBe('active')
    expect(auditCalls.some((a) => a.detailCode === 'UPSTREAM_EMPTY_TOOLS' && a.outcome === 'error')).toBe(true)
  }, 20_000)

  it('P1: empty upstream tools on never-synced integration keeps lastSyncedAt null and credentialStatus untouched', async () => {
    upstream = await startMockUpstream({ tools: [] })
    await seedIntegration({ credentialStatus: 'refresh_failed', lastSyncedAt: null })

    const result = await syncIntegrationTools('int_yandex', makeTokenProvider() as unknown as GetUpstreamTokenFn)
    expect(result).toMatchObject({ ok: false, code: 'UPSTREAM_EMPTY_TOOLS' })

    const integration = (await sharedMemoryDb.prisma.mcpIntegration.findUnique({ where: { id: 'int_yandex' } }))!
    expect(integration.lastSyncedAt).toBeNull()
    expect(integration.credentialStatus).toBe('refresh_failed')
    expect(await sharedMemoryDb.prisma.mcpTool.findMany({ where: { integrationId: 'int_yandex' } })).toHaveLength(0)
  }, 15_000)

  it('P1: incomplete/cycling upstream pagination returns INCOMPLETE_TOOLS_LIST and never modifies DB tools or status', async () => {
    upstream = await startMockUpstream()
    await seedIntegration()
    await syncIntegrationTools('int_yandex', makeTokenProvider() as unknown as GetUpstreamTokenFn)
    const beforeIntegration = (await sharedMemoryDb.prisma.mcpIntegration.findUnique({ where: { id: 'int_yandex' } }))!

    // Simulate broken paginator that always returns a fresh non-empty nextCursor beyond limits:
    await upstream.close()
    upstream = await startMockUpstream({
      onListTools: () => ({
        status: 200,
        json: {
          jsonrpc: '2.0',
          id: 1,
          result: {
            tools: defaultYandexUpstreamTools().slice(0, 2),
            nextCursor: `looping-cursor-${Date.now()}-${Math.random()}`,
          },
        },
      }),
    })
    await seedIntegration({ id: 'int_pag', slug: 'pag-test', upstreamUrl: upstream.url })
    // Seed pre-existing row for int_pag to prove it is not deleted:
    await sharedMemoryDb.prisma.mcpTool.create({
      data: {
        integrationId: 'int_pag',
        name: 'existing.protected_tool',
        isReadOnly: false,
        enabled: true,
        customized: true,
      },
    })
    await sharedMemoryDb.prisma.mcpIntegration.updateMany({
      where: { id: 'int_pag' },
      data: { credentialStatus: 'refresh_failed' },
    })

    const result = await syncIntegrationTools('int_pag', makeTokenProvider() as unknown as GetUpstreamTokenFn)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('INCOMPLETE_TOOLS_LIST')

    const toolsAfter = await sharedMemoryDb.prisma.mcpTool.findMany({ where: { integrationId: 'int_pag' } })
    expect(toolsAfter).toHaveLength(1)
    expect(toolsAfter[0].name).toBe('existing.protected_tool')
    expect(toolsAfter[0].customized).toBe(true)

    const intAfter = (await sharedMemoryDb.prisma.mcpIntegration.findUnique({ where: { id: 'int_pag' } }))!
    expect(intAfter.lastSyncedAt).toBeNull()
    expect(intAfter.credentialStatus).toBe('refresh_failed')

    // Cursor loop case (same nextCursor repeats)
    await upstream.close()
    let cursorCounter = 0
    upstream = await startMockUpstream({
      onListTools: () => ({
        status: 200,
        json: {
          jsonrpc: '2.0',
          id: 1,
          result: {
            tools: defaultYandexUpstreamTools().slice(0, 1),
            nextCursor: cursorCounter++ === 0 ? 'cur-A' : 'cur-A', // repeats same cursor on page 2
          },
        },
      }),
    })
    await seedIntegration({ id: 'int_loop', slug: 'loop-test', upstreamUrl: upstream.url })
    const loopResult = await syncIntegrationTools('int_loop', makeTokenProvider() as unknown as GetUpstreamTokenFn)
    expect(loopResult).toMatchObject({ ok: false, code: 'INCOMPLETE_TOOLS_LIST' })
    expect(beforeIntegration.lastSyncedAt).toBeInstanceOf(Date)
  }, 30_000)

  it('P2: retries sync ONCE with forceRefresh on first upstream 401 and succeeds when new token works', async () => {
    upstream = await startMockUpstream({ validTokens: ['refreshed-yandex-token'] })
    await seedIntegration({ credentialStatus: 'active', credentialsVersion: 2 })

    const getToken = vi.fn(async (_id: string, opts?: { forceRefresh?: boolean }) => {
      if (opts?.forceRefresh) return { ok: true as const, accessToken: 'refreshed-yandex-token' }
      return { ok: true as const, accessToken: 'test-yandex-token' }
    })

    const result = await syncIntegrationTools('int_yandex', getToken as unknown as GetUpstreamTokenFn)
    expect(result).toEqual({ ok: true, total: 13, enabled: 7 })

    expect(getToken).toHaveBeenCalledTimes(2)
    expect(getToken.mock.calls[0][1]).toBeUndefined()
    expect(getToken.mock.calls[1]).toEqual(['int_yandex', { forceRefresh: true }])

    const integration = (await sharedMemoryDb.prisma.mcpIntegration.findUnique({ where: { id: 'int_yandex' } }))!
    expect(integration.credentialStatus).toBe('active')
    expect(integration.lastSyncedAt).toBeInstanceOf(Date)
  }, 15_000)

  it('P2: marks reauth_required conditionally by credentialsVersion when refresh retry also fails with 401', async () => {
    upstream = await startMockUpstream({ validTokens: ['nobody-knows-this-token'] })
    await seedIntegration({ credentialsVersion: 5 })

    const getToken = vi.fn(async () => ({ ok: true as const, accessToken: 'test-yandex-token' }))
    const result = await syncIntegrationTools('int_yandex', getToken as unknown as GetUpstreamTokenFn)

    expect(result).toEqual({
      ok: false,
      code: 'UPSTREAM_AUTH_FAILED',
      message: 'Внешний сервис отклонил токен (401) даже после попытки обновления. Переподключите токен в админке.',
    })
    expect(getToken).toHaveBeenCalledTimes(2)
    expect(getToken.mock.calls[1]).toEqual(['int_yandex', { forceRefresh: true }])

    const integration = (await sharedMemoryDb.prisma.mcpIntegration.findUnique({ where: { id: 'int_yandex' } }))!
    expect(integration.credentialStatus).toBe('reauth_required')
    expect(JSON.stringify(auditCalls)).not.toContain('test-yandex-token')
  }, 15_000)

  it('P2: stale 401 sync failure does NOT overwrite a parallel successful token update (credentialsVersion guard)', async () => {
    upstream = await startMockUpstream({ validTokens: ['token-not-in-upstream'] })
    await seedIntegration({ credentialStatus: 'active', credentialsVersion: 10 })

    // During forceRefresh another worker successfully updates the token (bumps credentialsVersion 10 -> 11)
    // but the token it returns to US is still rejected by upstream.
    const getToken = vi.fn(async (_id: string, opts?: { forceRefresh?: boolean }) => {
      if (opts?.forceRefresh) {
        await sharedMemoryDb.prisma.mcpIntegration.updateMany({
          where: { id: 'int_yandex' },
          data: { credentialsVersion: { increment: 1 }, credentialStatus: 'active' },
        })
        return { ok: true as const, accessToken: 'parallel-worker-token' }
      }
      return { ok: true as const, accessToken: 'old-stale-token' }
    })

    const result = await syncIntegrationTools('int_yandex', getToken as unknown as GetUpstreamTokenFn)
    expect(result).toMatchObject({ ok: false, code: 'UPSTREAM_AUTH_FAILED' })

    const integration = (await sharedMemoryDb.prisma.mcpIntegration.findUnique({ where: { id: 'int_yandex' } }))!
    expect(integration.credentialsVersion).toBe(11)
    expect(integration.credentialStatus).toBe('active') // NOT overwritten to reauth_required!
  }, 15_000)

  it('P2: non-401 network/500 failure during sync is NOT retried and does not set reauth_required', async () => {
    upstream = await startMockUpstream({
      onListTools: () => ({ status: 500, text: 'Internal upstream error' }),
    })
    await seedIntegration({ credentialStatus: 'active' })
    const getToken = makeTokenProvider()

    const result = await syncIntegrationTools('int_yandex', getToken as unknown as GetUpstreamTokenFn)
    expect(result).toMatchObject({ ok: false, code: 'UPSTREAM_SYNC_FAILED' })
    expect(getToken).toHaveBeenCalledTimes(1) // no forceRefresh retry on HTTP 500!
    expect(getToken.mock.calls[0]).toHaveLength(1)

    const integration = (await sharedMemoryDb.prisma.mcpIntegration.findUnique({ where: { id: 'int_yandex' } }))!
    expect(integration.credentialStatus).toBe('active')
    expect(integration.lastSyncedAt).toBeNull()
  }, 15_000)

  it('paginates upstream tools/list via cursor', async () => {
    upstream = await startMockUpstream({ pageSize: 4 })
    await seedIntegration()
    const result = await syncIntegrationTools('int_yandex', makeTokenProvider() as unknown as GetUpstreamTokenFn)
    expect(result).toEqual({ ok: true, total: 13, enabled: 7 })
    expect(upstream.stats.toolListCount).toBe(4) // pages of 4, 4, 4, 1
  }, 15_000)

  it('skips getUpstreamToken when upstreamAuthScheme is None', async () => {
    upstream = await startMockUpstream({ skipAuth: true })
    await seedIntegration({ upstreamAuthScheme: 'None' })
    const getToken = makeTokenProvider()
    const result = await syncIntegrationTools('int_yandex', getToken as unknown as GetUpstreamTokenFn)
    expect(result.ok).toBe(true)
    expect(getToken).not.toHaveBeenCalled()
    expect(upstream.requests.every((r) => r.authorization === null)).toBe(true)
  })

  it('returns token provider error as-is when getUpstreamToken fails', async () => {
    upstream = await startMockUpstream()
    await seedIntegration()
    const getToken = vi.fn(async () => ({
      ok: false as const,
      status: 'reauth_required' as const,
      code: 'UPSTREAM_REAUTH_REQUIRED',
      message: 'Переподключите токен.',
    }))
    const result = await syncIntegrationTools('int_yandex', getToken as unknown as GetUpstreamTokenFn)
    expect(result).toEqual({ ok: false, code: 'UPSTREAM_REAUTH_REQUIRED', message: 'Переподключите токен.' })
    expect(upstream.stats.toolListCount).toBe(0)
  })

  it('marks credentialStatus reauth_required on upstream 401 without leaking token in result or audit', async () => {
    upstream = await startMockUpstream({ validTokens: ['other-token'] })
    await seedIntegration()

    const getToken = makeTokenProvider('test-yandex-token')
    const result = await syncIntegrationTools('int_yandex', getToken as unknown as GetUpstreamTokenFn)
    expect(result).toEqual({
      ok: false,
      code: 'UPSTREAM_AUTH_FAILED',
      message: 'Внешний сервис отклонил токен (401) даже после попытки обновления. Переподключите токен в админке.',
    })
    expect(getToken).toHaveBeenCalledTimes(2)
    expect(getToken.mock.calls[1]).toEqual(['int_yandex', { forceRefresh: true }])

    const integration = (await sharedMemoryDb.prisma.mcpIntegration.findUnique({ where: { id: 'int_yandex' } }))!
    expect(integration.credentialStatus).toBe('reauth_required')
    expect(integration.lastCheckedAt).toBeInstanceOf(Date)
    expect(integration.lastSyncedAt).toBeNull()
    expect(JSON.stringify(auditCalls)).not.toContain('test-yandex-token')
  }, 15_000)

  it('caps definitionJson at 64 KB by omitting oversized _meta and redacts token echo in generic errors', async () => {
    const tools = defaultYandexUpstreamTools().slice(0, 2)
    tools[0]._meta = { giant: 'x'.repeat(90 * 1024) }
    upstream = await startMockUpstream({ tools })
    await seedIntegration()

    const okResult = await syncIntegrationTools('int_yandex', makeTokenProvider() as unknown as GetUpstreamTokenFn)
    expect(okResult.ok).toBe(true)
    const first = (await sharedMemoryDb.prisma.mcpTool.findUnique({
      where: { integrationId_name: { integrationId: 'int_yandex', name: tools[0].name as string } },
    }))!
    expect(Buffer.byteLength(first.definitionJson, 'utf8')).toBeLessThanOrEqual(64 * 1024)
    expect(JSON.parse(first.definitionJson)._meta).toBeUndefined()
    expect(JSON.parse(first.inputSchemaJson).type).toBe('object')

    await upstream.close()
    upstream = await startMockUpstream({
      onListTools: () => ({ status: 500, text: 'Server exploded with token test-yandex-token inside body' }),
    })
    await seedIntegration({ id: 'int_yandex_2', slug: 'yandex-mail-2' })
    const failResult = await syncIntegrationTools('int_yandex_2', makeTokenProvider('test-yandex-token') as unknown as GetUpstreamTokenFn)
    expect(failResult.ok).toBe(false)
    if (!failResult.ok) {
      expect(failResult.code).toBe('UPSTREAM_SYNC_FAILED')
      expect(failResult.message).not.toContain('test-yandex-token')
      expect(failResult.message).toContain('[redacted]')
    }
  }, 20_000)
})
