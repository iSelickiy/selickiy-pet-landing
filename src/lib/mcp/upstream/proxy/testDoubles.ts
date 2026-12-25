import * as http from 'node:http'
import type { AddressInfo } from 'node:net'
import type { McpIntegration, McpTool } from '@/generated/prisma/client'
import type { GetUpstreamTokenFn, ProxyTokenContext } from '@/lib/mcp/types'

type Dict = Record<string, unknown>

function isDict(value: unknown): value is Dict {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function cloneRow<T extends Dict>(row: T): T {
  return { ...row }
}

function applyData(target: Dict, data: Dict): void {
  for (const [key, value] of Object.entries(data)) {
    if (isDict(value) && 'increment' in value) {
      target[key] = Number(target[key] ?? 0) + Number(value.increment)
    } else {
      target[key] = value
    }
  }
}

function matchesWhere(row: Dict, where: Dict | undefined): boolean {
  if (!where) return true
  for (const [key, value] of Object.entries(where)) {
    if (value === undefined) continue
    if (key === 'name' && isDict(value)) {
      if (Array.isArray(value.notIn) && (value.notIn as string[]).includes(String(row.name))) return false
      if (Array.isArray(value.in) && !(value.in as string[]).includes(String(row.name))) return false
      if (typeof value.equals === 'string' && row.name !== value.equals) return false
      continue
    }
    if (row[key] !== value) return false
  }
  return true
}

export interface PrismaDouble {
  mcpIntegration: {
    findUnique(args: { where: Dict }): Promise<McpIntegration | null>
    findMany(args?: { where?: Dict }): Promise<McpIntegration[]>
    create(args: { data: Dict }): Promise<McpIntegration>
    update(args: { where: Dict; data: Dict }): Promise<McpIntegration>
    updateMany(args: { where: Dict; data: Dict }): Promise<{ count: number }>
  }
  mcpTool: {
    findMany(args?: { where?: Dict }): Promise<McpTool[]>
    findUnique(args: { where: Dict }): Promise<McpTool | null>
    create(args: { data: Dict }): Promise<McpTool>
    upsert(args: { where: Dict; create: Dict; update: Dict }): Promise<McpTool>
    update(args: { where: Dict; data: Dict }): Promise<McpTool>
    updateMany(args: { where: Dict; data: Dict }): Promise<{ count: number }>
    deleteMany(args: { where: Dict }): Promise<{ count: number }>
    count(args?: { where?: Dict }): Promise<number>
  }
  siteSetting: {
    findUnique(args: { where: { key: string } }): Promise<{ key: string; value: string } | null>
    upsert(args: { where: { key: string }; create: Dict; update: Dict }): Promise<{ key: string; value: string }>
  }
  $transaction<T>(fn: (tx: PrismaDouble) => Promise<T>): Promise<T>
}

export function createMemoryDb() {
  const integrations = new Map<string, McpIntegration>()
  const tools = new Map<string, McpTool>()
  const siteSettings = new Map<string, string>()
  let seq = 0

  const nextId = (prefix: string) => `${prefix}_${++seq}`
  const asIntegrationDict = (row: McpIntegration): Dict => row as unknown as Dict
  const asToolDict = (row: McpTool): Dict => row as unknown as Dict

  const prismaMock: PrismaDouble = {
    mcpIntegration: {
      findUnique: async ({ where }) => {
        for (const row of integrations.values()) {
          if (where.id !== undefined && row.id === where.id) return cloneRow(asIntegrationDict(row)) as unknown as McpIntegration
          if (where.slug !== undefined && row.slug === where.slug) return cloneRow(asIntegrationDict(row)) as unknown as McpIntegration
        }
        return null
      },
      findMany: async ({ where } = {}) =>
        Array.from(integrations.values())
          .filter((row) => matchesWhere(asIntegrationDict(row), where))
          .map((row) => cloneRow(asIntegrationDict(row)) as unknown as McpIntegration),
      create: async ({ data }) => {
        const now = new Date()
        const row = {
          id: typeof data.id === 'string' ? data.id : nextId('int'),
          slug: typeof data.slug === 'string' ? data.slug : 'default',
          name: typeof data.name === 'string' ? data.name : 'Integration',
          description: typeof data.description === 'string' ? data.description : '',
          enabled: typeof data.enabled === 'boolean' ? data.enabled : false,
          upstreamUrl: typeof data.upstreamUrl === 'string' ? data.upstreamUrl : '',
          upstreamAuthScheme: typeof data.upstreamAuthScheme === 'string' ? data.upstreamAuthScheme : 'OAuth',
          oauthClientId: '',
          oauthClientSecretEnc: null,
          authorizeUrl: '',
          tokenUrl: '',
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
          createdAt: now,
          updatedAt: now,
          ...(data as Partial<McpIntegration>),
        } as unknown as McpIntegration
        integrations.set(row.id, row)
        return cloneRow(asIntegrationDict(row)) as unknown as McpIntegration
      },
      update: async ({ where, data }) => {
        const row = Array.from(integrations.values()).find((item) => item.id === where.id)
        if (!row) throw new Error(`Integration not found: ${String(where.id)}`)
        applyData(asIntegrationDict(row), data)
        row.updatedAt = new Date()
        return cloneRow(asIntegrationDict(row)) as unknown as McpIntegration
      },
      updateMany: async ({ where, data }) => {
        let count = 0
        for (const row of integrations.values()) {
          if (matchesWhere(asIntegrationDict(row), where)) {
            applyData(asIntegrationDict(row), data)
            row.updatedAt = new Date()
            count++
          }
        }
        return { count }
      },
    },
    mcpTool: {
      findMany: async ({ where } = {}) =>
        Array.from(tools.values())
          .filter((row) => matchesWhere(asToolDict(row), where))
          .map((row) => cloneRow(asToolDict(row)) as unknown as McpTool),
      findUnique: async ({ where }) => {
        if (isDict(where.integrationId_name)) {
          const { integrationId, name } = where.integrationId_name
          const found = Array.from(tools.values()).find((row) => row.integrationId === integrationId && row.name === name)
          return found ? (cloneRow(asToolDict(found)) as unknown as McpTool) : null
        }
        if (typeof where.id === 'string') {
          const found = tools.get(where.id)
          return found ? (cloneRow(asToolDict(found)) as unknown as McpTool) : null
        }
        return null
      },
      create: async ({ data }) => {
        const row = {
          id: typeof data.id === 'string' ? data.id : nextId('tool'),
          integrationId: String(data.integrationId),
          name: String(data.name),
          title: (data.title as string | null | undefined) ?? null,
          description: typeof data.description === 'string' ? data.description : '',
          inputSchemaJson: typeof data.inputSchemaJson === 'string' ? data.inputSchemaJson : '{}',
          definitionJson: typeof data.definitionJson === 'string' ? data.definitionJson : '{}',
          isReadOnly: Boolean(data.isReadOnly),
          enabled: Boolean(data.enabled),
          customized: Boolean(data.customized),
          lastSeenAt: data.lastSeenAt instanceof Date ? data.lastSeenAt : new Date(),
          ...(data as Partial<McpTool>),
        } as McpTool
        tools.set(row.id, row)
        return cloneRow(asToolDict(row)) as unknown as McpTool
      },
      upsert: async ({ where, create, update }) => {
        const key = where.integrationId_name as { integrationId: string; name: string }
        const existing = Array.from(tools.values()).find(
          (row) => row.integrationId === key.integrationId && row.name === key.name,
        )
        if (existing) {
          applyData(asToolDict(existing), update)
          return cloneRow(asToolDict(existing)) as unknown as McpTool
        }
        return prismaMock.mcpTool.create({ data: create })
      },
      update: async ({ where, data }) => {
        const row = typeof where.id === 'string' ? tools.get(where.id) : undefined
        if (!row) throw new Error(`Tool not found: ${String(where.id)}`)
        applyData(asToolDict(row), data)
        return cloneRow(asToolDict(row)) as unknown as McpTool
      },
      updateMany: async ({ where, data }) => {
        let count = 0
        for (const row of tools.values()) {
          if (matchesWhere(asToolDict(row), where)) {
            applyData(asToolDict(row), data)
            count++
          }
        }
        return { count }
      },
      deleteMany: async ({ where }) => {
        let count = 0
        for (const [id, row] of Array.from(tools.entries())) {
          if (matchesWhere(asToolDict(row), where)) {
            tools.delete(id)
            count++
          }
        }
        return { count }
      },
      count: async ({ where } = {}) => Array.from(tools.values()).filter((row) => matchesWhere(asToolDict(row), where)).length,
    },
    siteSetting: {
      findUnique: async ({ where }) => {
        const value = siteSettings.get(where.key)
        return value === undefined ? null : { key: where.key, value }
      },
      upsert: async ({ where, create, update }) => {
        const value = siteSettings.get(where.key) ?? (typeof create.value === 'string' ? create.value : '')
        const nextValue = typeof update.value === 'string' ? update.value : value
        siteSettings.set(where.key, nextValue)
        return { key: where.key, value: nextValue }
      },
    },
    $transaction: async <T,>(fn: (tx: PrismaDouble) => Promise<T>): Promise<T> => fn(prismaMock),
  }

  return {
    prisma: prismaMock,
    siteSettings,
    reset() {
      integrations.clear()
      tools.clear()
      siteSettings.clear()
    },
  }
}

// Shared singleton doubles referenced by vi.mock factories (no DB or network side effects).
export const sharedMemoryDb = createMemoryDb()
export const auditCalls: Array<Record<string, unknown>> = []
export const rateLimitCalls: Array<{ key: string; limit: number; windowSeconds: number }> = []
export const rateLimitState = { ok: true, retryAfterSec: 0 }
export const settingsState: { scopeChallengeMode: 'http403' | 'tool_meta'; upstreamTimeoutMs: number } = {
  scopeChallengeMode: 'http403',
  upstreamTimeoutMs: 60_000,
}

export function resetSharedDoubles(): void {
  sharedMemoryDb.reset()
  auditCalls.length = 0
  rateLimitCalls.length = 0
  rateLimitState.ok = true
  rateLimitState.retryAfterSec = 0
  settingsState.scopeChallengeMode = 'http403'
  settingsState.upstreamTimeoutMs = 60_000
}

// Local test fixture data for a 13-tool mail upstream (test doubles only, never imported by prod code).
const FIXTURE_UPSTREAM_TOOLS: Array<{ name: string; title: string; description: string; readOnlyHint: boolean }> = [
  { name: 'mail.list_folders', title: 'Список папок', description: 'Возвращает список папок почтового ящика', readOnlyHint: true },
  { name: 'mail.list_labels', title: 'Список меток', description: 'Возвращает список меток', readOnlyHint: true },
  { name: 'mail.search_messages', title: 'Поиск писем', description: 'Ищет письма по запросу', readOnlyHint: true },
  { name: 'mail.list_messages_in_folder', title: 'Письма в папке', description: 'Список писем в указанной папке', readOnlyHint: true },
  { name: 'mail.list_messages_by_label', title: 'Письма по метке', description: 'Список писем с указанной меткой', readOnlyHint: true },
  { name: 'mail.get_message', title: 'Получить письмо', description: 'Возвращает письмо по идентификатору', readOnlyHint: true },
  { name: 'mail.read_message', title: 'Прочитать письмо', description: 'Возвращает текст письма', readOnlyHint: true },
  { name: 'mail.create_draft', title: 'Создать черновик', description: 'Создаёт черновик письма', readOnlyHint: false },
  { name: 'mail.update_draft', title: 'Обновить черновик', description: 'Изменяет существующий черновик', readOnlyHint: false },
  { name: 'mail.move_messages', title: 'Переместить письма', description: 'Перемещает письма в другую папку', readOnlyHint: false },
  { name: 'mail.add_message_labels', title: 'Добавить метки', description: 'Добавляет метки письмам', readOnlyHint: false },
  { name: 'mail.remove_message_labels', title: 'Удалить метки', description: 'Удаляет метки с писем', readOnlyHint: false },
  { name: 'mail.delete_message', title: 'Удалить письмо', description: 'Удаляет письмо', readOnlyHint: false },
]

export function defaultYandexUpstreamTools(): Array<Record<string, unknown>> {
  return FIXTURE_UPSTREAM_TOOLS.map((info) => ({
    name: info.name,
    title: info.title,
    description: info.description,
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Object identifier' },
        folder: { type: 'string' },
        subject: { type: 'string' },
      },
      additionalProperties: true,
    },
    annotations: {
      readOnlyHint: info.readOnlyHint,
      destructiveHint: !info.readOnlyHint,
      idempotentHint: info.readOnlyHint,
    },
  }))
}

export type UpstreamCallContext = {
  name: string
  args: Record<string, unknown>
  token: string | null
  toolCallNumber: number
  perToolCallNumber: number
  authorization: string | null
}

export type UpstreamReply = {
  status?: number
  json?: unknown
  text?: string
  headers?: Record<string, string>
  hangMs?: number
}

export type MockUpstreamOptions = {
  authScheme?: string
  validTokens?: Iterable<string>
  tools?: Array<Record<string, unknown>>
  pageSize?: number
  skipAuth?: boolean
  sseGetStatus?: number
  sessionId?: string
  initializeDelayMs?: number
  onListTools?: () => UpstreamReply | Promise<UpstreamReply>
  onCallTool?: (ctx: UpstreamCallContext) => UpstreamReply | Promise<UpstreamReply>
}

export type MockUpstreamServer = {
  url: string
  origin: string
  validTokens: Set<string>
  authScheme: string
  tools: Array<Record<string, unknown>>
  stats: { toolCallCount: number; toolListCount: number; totalRequests: number; deleteCount: number }
  lastSessionIdHeader: string | null
  requests: Array<{
    method: string
    name?: string
    authorization: string | null
    path: string
    contentType?: string
  }>
  perToolCounts: Map<string, number>
  close: () => Promise<void>
}

function parseAuthorization(header: string | null | undefined): { scheme: string | null; token: string | null } {
  if (!header) return { scheme: null, token: null }
  const match = /^(\S+)\s+(.+)$/.exec(header.trim())
  if (!match) return { scheme: null, token: null }
  return { scheme: match[1], token: match[2] }
}

export async function startMockUpstream(options: MockUpstreamOptions = {}): Promise<MockUpstreamServer> {
  const state = {
    authScheme: options.authScheme ?? 'OAuth',
    validTokens: new Set(options.validTokens ?? ['test-yandex-token']),
    tools: options.tools ?? defaultYandexUpstreamTools(),
  }
  const stats = { toolCallCount: 0, toolListCount: 0, totalRequests: 0, deleteCount: 0 }
  let lastSessionIdHeader: string | null = null
  const requests: Array<{
    method: string
    name?: string
    authorization: string | null
    path: string
    contentType?: string
  }> = []
  const perToolCounts = new Map<string, number>()
  const sockets = new Set<import('node:net').Socket>()
  const timers = new Set<NodeJS.Timeout>()

  const isAuthorized = (authHeader: string | null | undefined): boolean => {
    if (options.skipAuth) return true
    const parsed = parseAuthorization(authHeader)
    return parsed.scheme === state.authScheme && parsed.token !== null && state.validTokens.has(parsed.token)
  }

  const sendReplyWithDelay = (
    res: import('node:http').ServerResponse,
    reply: UpstreamReply,
    requestId?: unknown,
  ) => {
    const writePayload = () => {
      if (res.destroyed || res.writableEnded) return
      if (reply.json !== undefined) {
        // Always echo the actual JSON-RPC request id so pagination/multi-request flows never stall on id mismatch.
        const payload =
          isDict(reply.json) && 'jsonrpc' in reply.json && requestId !== undefined
            ? { ...reply.json, id: requestId }
            : reply.json
        res.writeHead(reply.status ?? 200, {
          'Content-Type': 'application/json',
          ...(options.sessionId ? { 'Mcp-Session-Id': options.sessionId } : {}),
          ...reply.headers,
        })
        res.end(JSON.stringify(payload))
      } else {
        res.writeHead(reply.status ?? 200, {
          'Content-Type': 'application/json',
          ...reply.headers,
        })
        res.end(reply.text ?? '{}')
      }
    }

    if (reply.hangMs !== undefined) {
      const timer = setTimeout(() => {
        timers.delete(timer)
        writePayload()
      }, reply.hangMs)
      timers.add(timer)
      res.on('close', () => {
        // IncomingMessage emits 'close' once request body is read; ServerResponse 'close' before end means client aborted.
        if (!res.writableEnded) {
          clearTimeout(timer)
          timers.delete(timer)
        }
      })
      return
    }

    writePayload()
  }

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', async () => {
      try {
        stats.totalRequests += 1
        const path = (req.url ?? '/').split('?')[0]

        if (req.method === 'GET') {
          const sseStatus = options.sseGetStatus ?? 405
          res.writeHead(sseStatus, { 'Content-Type': 'application/json', Allow: 'POST' })
          res.end(JSON.stringify({ error: 'SSE stream status' }))
          return
        }
        if (req.method === 'DELETE') {
          stats.deleteCount += 1
          const sessionHeader = req.headers['mcp-session-id']
          lastSessionIdHeader = Array.isArray(sessionHeader) ? (sessionHeader[0] ?? null) : (sessionHeader ?? null)
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end('{}')
          return
        }
        if (req.method !== 'POST') {
          res.writeHead(405, { 'Content-Type': 'application/json' })
          res.end('{}')
          return
        }

        let body: Dict = {}
        try {
          const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          body = isDict(parsed) ? parsed : {}
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }))
          return
        }

        const params = isDict(body.params) ? body.params : {}
        const method = typeof body.method === 'string' ? body.method : ''
        const name = method === 'tools/call' && typeof params.name === 'string' ? params.name : undefined
        requests.push({
          method,
          name,
          authorization: req.headers.authorization ?? null,
          path,
          contentType: req.headers['content-type'],
        })

        const sendJson = (status: number, payload: unknown, extraHeaders?: Record<string, string>) => {
          if (res.destroyed || res.writableEnded) return
          res.writeHead(status, { 'Content-Type': 'application/json', ...extraHeaders })
          res.end(JSON.stringify(payload))
        }

        if (method === 'notifications/initialized' || (body.id === undefined && method.startsWith('notifications/'))) {
          res.writeHead(202)
          res.end()
          return
        }

        if (method === 'initialize') {
          // Like real Yandex MCP: initialize responds 200 without requiring a token;
          // tools/list and tools/call enforce Authorization with 401.
          sendReplyWithDelay(
            res,
            {
              hangMs: options.initializeDelayMs,
              status: 200,
              json: {
                jsonrpc: '2.0',
                id: body.id,
                result: {
                  protocolVersion: typeof params.protocolVersion === 'string' ? params.protocolVersion : '2025-06-18',
                  capabilities: { tools: {} },
                  serverInfo: { name: 'mock-yandex-upstream', version: '1.0.0' },
                },
              },
            },
            body.id,
          )
          return
        }

        if (method === 'tools/list') {
          stats.toolListCount += 1
          if (!isAuthorized(req.headers.authorization)) {
            sendJson(401, { jsonrpc: '2.0', id: body.id ?? null, error: { code: -32001, message: 'Unauthorized' } })
            return
          }
          if (options.onListTools) {
            const reply = await options.onListTools()
            sendReplyWithDelay(res, reply, body.id)
            return
          }
          const pageSize = options.pageSize && options.pageSize > 0 ? options.pageSize : state.tools.length || 1
          const cursorRaw = typeof params.cursor === 'string' ? params.cursor : ''
          const startIndex = cursorRaw ? Math.max(0, Number(cursorRaw) || 0) : 0
          const page = state.tools.slice(startIndex, startIndex + pageSize)
          const nextStart = startIndex + pageSize
          const nextCursor = nextStart < state.tools.length ? String(nextStart) : undefined
          sendJson(200, {
            jsonrpc: '2.0',
            id: body.id,
            result: { tools: page, ...(nextCursor ? { nextCursor } : {}) },
          })
          return
        }

        if (method === 'tools/call') {
          stats.toolCallCount += 1
          const toolName = name ?? ''
          const perToolNumber = (perToolCounts.get(toolName) ?? 0) + 1
          perToolCounts.set(toolName, perToolNumber)

          if (!isAuthorized(req.headers.authorization)) {
            sendJson(401, {
              jsonrpc: '2.0',
              id: body.id ?? null,
              error: { code: -32001, message: 'Upstream token rejected or expired' },
            })
            return
          }

          const parsedAuth = parseAuthorization(req.headers.authorization)
          const ctx: UpstreamCallContext = {
            name: toolName,
            args: isDict(params.arguments) ? params.arguments : {},
            token: parsedAuth.token,
            toolCallNumber: stats.toolCallCount,
            perToolCallNumber: perToolNumber,
            authorization: req.headers.authorization ?? null,
          }

          const reply: UpstreamReply = options.onCallTool
            ? await options.onCallTool(ctx)
            : {
                status: 200,
                json: {
                  jsonrpc: '2.0',
                  id: body.id,
                  result: {
                    content: [{ type: 'text', text: JSON.stringify({ tool: ctx.name, receivedArgs: ctx.args }) }],
                  },
                },
              }

          sendReplyWithDelay(res, reply, body.id)
          return
        }

        sendJson(200, {
          jsonrpc: '2.0',
          id: body.id ?? null,
          error: { code: -32601, message: 'Method not found' },
        })
      } catch {
        if (!res.destroyed && !res.writableEnded) {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end('{"error":"mock_error"}')
        }
      }
    })
  })

  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address() as AddressInfo
  const origin = `http://127.0.0.1:${address.port}`

  return {
    url: `${origin}/v1/mail/mcp`,
    origin,
    validTokens: state.validTokens,
    get authScheme() {
      return state.authScheme
    },
    set authScheme(value: string) {
      state.authScheme = value
    },
    get tools() {
      return state.tools
    },
    set tools(value: Array<Record<string, unknown>>) {
      state.tools = value
    },
    stats,
    get lastSessionIdHeader() {
      return lastSessionIdHeader
    },
    requests,
    perToolCounts,
    close: async () => {
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
      const closed = new Promise<void>((resolve) => server.close(() => resolve()))
      for (const socket of sockets) socket.destroy()
      await closed
    },
  }
}

export function makeProxyTokenContext(scopes: string[], overrides: Partial<ProxyTokenContext> = {}): ProxyTokenContext {
  return {
    tokenId: 'tok_1',
    clientRefId: 'client_ref_1',
    clientId: 'client_pub_1',
    clientName: 'Test MCP Client',
    grantId: 'grant_1',
    scopes,
    resource: 'https://selickiy.space/mcp/yandex-mail',
    expiresAt: new Date(Date.now() + 3600 * 1000),
    ...overrides,
  }
}

export async function startProxyHttpServer(options: {
  integration: McpIntegration | (() => McpIntegration)
  authByBearerToken: Record<string, ProxyTokenContext>
  getUpstreamToken: GetUpstreamTokenFn
  handleRequest: (input: {
    integration: McpIntegration
    auth: ProxyTokenContext
    request: Request
    parsedBody: unknown
    getUpstreamToken: GetUpstreamTokenFn
  }) => Promise<Response>
}): Promise<{ url: string; origin: string; close: () => Promise<void> }> {
  const sockets = new Set<import('node:net').Socket>()

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', async () => {
      try {
        const headersOut = (extra: Record<string, string> = {}) => ({
          'Cache-Control': 'no-store',
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Expose-Headers': 'WWW-Authenticate, MCP-Protocol-Version, Mcp-Session-Id',
          ...extra,
        })

        if (req.method === 'OPTIONS') {
          res.writeHead(204, headersOut({ Allow: 'GET, POST, DELETE, OPTIONS' }))
          res.end()
          return
        }
        if (req.method === 'GET') {
          res.writeHead(405, headersOut({ 'Content-Type': 'application/json', Allow: 'POST, DELETE, OPTIONS' }))
          res.end(JSON.stringify({ error: 'method_not_allowed' }))
          return
        }
        if (req.method === 'DELETE') {
          res.writeHead(200, headersOut({ 'Content-Type': 'application/json' }))
          res.end('{}')
          return
        }
        if (req.method !== 'POST') {
          res.writeHead(405, headersOut())
          res.end()
          return
        }

        const rawBody = Buffer.concat(chunks).toString('utf8')
        const authHeader = req.headers.authorization ?? ''
        const match = /^Bearer\s+(\S+)$/i.exec(authHeader)
        const auth = match ? options.authByBearerToken[match[1]] : null
        const integration = typeof options.integration === 'function' ? options.integration() : options.integration
        const prmUrl = `https://selickiy.space/.well-known/oauth-protected-resource/mcp/${integration.slug}`

        if (!auth) {
          res.writeHead(401, headersOut({ 'Content-Type': 'application/json', 'WWW-Authenticate': `Bearer resource_metadata="${prmUrl}", scope="mcp:read"` }))
          res.end(JSON.stringify({ error: 'invalid_token' }))
          return
        }

        let parsedBody: unknown
        try {
          parsedBody = JSON.parse(rawBody)
        } catch {
          res.writeHead(400, headersOut({ 'Content-Type': 'application/json' }))
          res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }))
          return
        }

        const forwardHeaders = new Headers()
        for (const [key, value] of Object.entries(req.headers)) {
          if (!value) continue
          const lower = key.toLowerCase()
          if (lower === 'content-length' || lower === 'connection' || lower === 'host') continue
          forwardHeaders.set(key, Array.isArray(value) ? value.join(', ') : value)
        }

        const port = (server.address() as AddressInfo).port
        const webRequest = new Request(`http://127.0.0.1:${port}${req.url ?? '/mcp/yandex-mail'}`, {
          method: 'POST',
          headers: forwardHeaders,
          body: rawBody,
        })

        const webResponse = await options.handleRequest({
          integration,
          auth,
          request: webRequest,
          parsedBody,
          getUpstreamToken: options.getUpstreamToken,
        })

        const outHeaders: Record<string, string> = {}
        webResponse.headers.forEach((value, key) => {
          const lower = key.toLowerCase()
          if (lower === 'content-length' || lower === 'transfer-encoding' || lower === 'connection') return
          outHeaders[key] = value
        })
        const buf = Buffer.from(await webResponse.arrayBuffer())
        if (res.destroyed || res.writableEnded) return
        res.writeHead(webResponse.status, outHeaders)
        res.end(buf)
      } catch {
        if (!res.destroyed && !res.writableEnded) {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'internal_error' }))
        }
      }
    })
  })

  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address() as AddressInfo
  const origin = `http://127.0.0.1:${address.port}`

  return {
    origin,
    url: `${origin}/mcp/yandex-mail`,
    close: async () => {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()))
      for (const socket of sockets) socket.destroy()
      await closed
    },
  }
}
