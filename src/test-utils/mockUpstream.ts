import { createServer, type ServerResponse } from 'node:http'
import { createHash, randomBytes } from 'node:crypto'
import { getActiveMockUpstream, setActiveMockUpstream } from './mockState'

export type UpstreamScheme = 'OAuth' | 'Bearer' | 'None'
export type FailCallMode = null | '401' | 'timeout' | 'rpc_error' | '429'

export type MockToolDefinition = {
  name: string
  title?: string
  description?: string
  inputSchema: Record<string, unknown>
  annotations?: Record<string, unknown>
}

export type MockUpstreamControl = {
  expectedScheme: UpstreamScheme
  validTokens: Set<string>
  requireAuthForList: boolean
  failCallWith: FailCallMode
  tokenExpiresIn: number
  keepAccessTokenSame: boolean
  rejectRefreshTokens: boolean
  responseTextPrefix: string
  defaultScope: string
  tools: MockToolDefinition[]
}

export type MockTokenRequestRecord = {
  grantType: string
  clientId: string
  hasClientSecret: boolean
  usedBasicAuth: boolean
}

export type MockUpstreamCalls = {
  initializeCount: number
  toolsListCount: number
  toolCallCount: number
  toolCallCounts: Record<string, number>
  receivedToolCalls: Array<{
    name: string
    arguments: Record<string, unknown>
    authHeader: string | null
  }>
  codeExchanges: number
  successfulCodeExchanges: number
  refreshExchanges: number
  successfulRefreshes: number
  invalidGrants: number
  loginInfoCalls: number
  userInfoCallCount: number
  receivedUserInfoAuths: Array<string | null>
  tokenRequests: MockTokenRequestRecord[]
}

export type IssueCodeOptions = {
  codeChallenge?: string
  redirectUri?: string
  clientId?: string
  expiresInSec?: number
}

type IssuedCodeRecord = {
  code: string
  codeChallenge?: string
  redirectUri?: string
  clientId?: string
  expiresAtMs: number
}

type RefreshRecord = {
  refreshToken: string
  accessToken: string
  scope: string
  expiresIn: number
}

export const MOCK_MESSAGE_MARKER = 'МОК_ОТВЕТ_ПИСЬМА_СЕКРЕТ'

export const MOCK_CUSTOM_TOOLS = {
  plainTool: {
    name: 'plain_tool',
    title: 'Plain tool',
    description: 'Tool without annotations (verb heuristic -> not read-only)',
    inputSchema: { type: 'object', properties: { value: { type: 'string' } } },
  },
  customReadTool: {
    name: 'custom_read_tool',
    title: 'Custom read tool',
    description: 'Custom read-only tool',
    inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  customWriteTool: {
    name: 'custom_write_tool',
    title: 'Custom write tool',
    description: 'Custom write tool',
    inputSchema: { type: 'object', properties: { value: { type: 'string' } } },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
} satisfies Record<string, MockToolDefinition>

// Purely local test fixture for a 13-tool upstream (7 read + 6 write).
// Used ONLY as mock server data — production code never sees these names specially.
type FixtureToolSeed = { name: string; title: string; description: string; readOnly: boolean }

const FIXTURE_TOOL_SEEDS: FixtureToolSeed[] = [
  { name: 'mail.list_folders', title: 'List folders', description: 'List mail folders', readOnly: true },
  { name: 'mail.list_labels', title: 'List labels', description: 'List mail labels', readOnly: true },
  { name: 'mail.search_messages', title: 'Search messages', description: 'Search messages', readOnly: true },
  { name: 'mail.list_messages_in_folder', title: 'List messages in folder', description: 'List messages in folder', readOnly: true },
  { name: 'mail.list_messages_by_label', title: 'List messages by label', description: 'List messages by label', readOnly: true },
  { name: 'mail.get_message', title: 'Get message', description: 'Get message metadata', readOnly: true },
  { name: 'mail.read_message', title: 'Read message', description: 'Read message body', readOnly: true },
  { name: 'mail.create_draft', title: 'Create draft', description: 'Create a draft', readOnly: false },
  { name: 'mail.update_draft', title: 'Update draft', description: 'Update a draft', readOnly: false },
  { name: 'mail.move_messages', title: 'Move messages', description: 'Move messages', readOnly: false },
  { name: 'mail.add_message_labels', title: 'Add labels', description: 'Add labels to messages', readOnly: false },
  { name: 'mail.remove_message_labels', title: 'Remove labels', description: 'Remove labels from messages', readOnly: false },
  { name: 'mail.delete_message', title: 'Delete message', description: 'Delete a message', readOnly: false },
]

function schemaForPresetTool(name: string): Record<string, unknown> {
  switch (name) {
    case 'mail.list_folders':
      return { type: 'object', properties: { query: { type: 'string', description: 'Optional filter' } } }
    case 'mail.search_messages':
      return { type: 'object', properties: { query: { type: 'string' }, folder: { type: 'string' } } }
    case 'mail.read_message':
    case 'mail.get_message':
      return { type: 'object', properties: { message_id: { type: 'string' } } }
    case 'mail.create_draft':
      return {
        type: 'object',
        properties: { to: { type: 'string' }, subject: { type: 'string' }, text: { type: 'string' } },
      }
    case 'mail.delete_message':
      return { type: 'object', properties: { message_id: { type: 'string' } } }
    default:
      return { type: 'object', properties: {} }
  }
}

function defaultFixtureTools(): MockToolDefinition[] {
  return FIXTURE_TOOL_SEEDS.map((tool) => ({
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: schemaForPresetTool(tool.name),
    annotations: {
      readOnlyHint: tool.readOnly,
      destructiveHint: tool.readOnly ? false : tool.name === 'mail.delete_message',
      idempotentHint: tool.readOnly,
    },
  }))
}

function sha256Base64Url(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('base64url')
}

function sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  })
  res.end(text)
}

function safeDecodeComponent(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

export type MockUpstreamHandle = {
  baseUrl: string
  mcpUrl: string
  tokenUrl: string
  authorizeUrl: string
  userInfoUrl: string
  calls: MockUpstreamCalls
  control: MockUpstreamControl
  issueCode: (options?: IssueCodeOptions) => string
  issueUpstreamCode: (clientId: string, redirectUri: string, codeChallenge?: string) => string
  issueTokenPair: (options?: { scope?: string; expiresIn?: number }) => { accessToken: string; refreshToken: string }
  issueAccessToken: (options?: { scope?: string }) => string
  setTools: (tools: MockToolDefinition[]) => void
  revokeAllTokens: () => void
  rejectAccessToken: (token: string) => void
  close: () => Promise<void>
}

export async function startMockUpstream(options?: {
  expectedScheme?: UpstreamScheme
  tokenExpiresIn?: number
  tools?: MockToolDefinition[]
}): Promise<MockUpstreamHandle> {
  const issuedCodes = new Map<string, IssuedCodeRecord>()
  const refreshRecords = new Map<string, RefreshRecord>()
  const explicitlyRejectedTokens = new Set<string>()
  const timers = new Set<NodeJS.Timeout>()

  const calls: MockUpstreamCalls = {
    initializeCount: 0,
    toolsListCount: 0,
    toolCallCount: 0,
    toolCallCounts: {},
    receivedToolCalls: [],
    codeExchanges: 0,
    successfulCodeExchanges: 0,
    refreshExchanges: 0,
    successfulRefreshes: 0,
    invalidGrants: 0,
    loginInfoCalls: 0,
    userInfoCallCount: 0,
    receivedUserInfoAuths: [],
    tokenRequests: [],
  }

  const control: MockUpstreamControl = {
    expectedScheme: options?.expectedScheme ?? 'OAuth',
    validTokens: new Set<string>(),
    requireAuthForList: true,
    failCallWith: null,
    tokenExpiresIn: options?.tokenExpiresIn ?? 3600,
    keepAccessTokenSame: false,
    rejectRefreshTokens: false,
    responseTextPrefix: MOCK_MESSAGE_MARKER + ' ',
    defaultScope: 'svc:read svc:write',
    tools: options?.tools ? options.tools.map((t) => ({ ...t })) : defaultFixtureTools(),
  }

  let baseUrl = ''

  function extractTokenFromAuthHeader(authHeader: string | null): string | null {
    if (!authHeader) return null
    const spaceIdx = authHeader.indexOf(' ')
    if (spaceIdx <= 0) return null
    return authHeader.slice(spaceIdx + 1).trim()
  }

  function isTokenValid(token: string | null): boolean {
    if (!token) return false
    if (explicitlyRejectedTokens.has(token)) return false
    return control.validTokens.has(token)
  }

  function isAuthorizedForScheme(authHeader: string | null): boolean {
    if (control.expectedScheme === 'None') return true
    if (!authHeader) return false
    const prefix = control.expectedScheme + ' '
    if (!authHeader.startsWith(prefix)) return false
    return isTokenValid(authHeader.slice(prefix.length).trim())
  }

  function issueNewPair(scope: string, expiresInOverride?: number) {
    const accessToken = 'mock_up_at_' + randomBytes(24).toString('hex')
    const refreshToken = 'mock_up_rt_' + randomBytes(24).toString('hex')
    const expiresIn = expiresInOverride ?? control.tokenExpiresIn
    control.validTokens.add(accessToken)
    refreshRecords.set(refreshToken, { refreshToken, accessToken, scope, expiresIn })
    return { accessToken, refreshToken, expiresIn, scope }
  }

  function issueCode(opts?: IssueCodeOptions): string {
    const code = 'mock_up_code_' + randomBytes(24).toString('hex')
    issuedCodes.set(code, {
      code,
      codeChallenge: opts?.codeChallenge,
      redirectUri: opts?.redirectUri,
      clientId: opts?.clientId,
      expiresAtMs: Date.now() + (opts?.expiresInSec ?? 600) * 1000,
    })
    return code
  }

  const server = createServer(async (req, res) => {
    req.on('error', () => {})
    res.on('error', () => {})

    try {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1')
      const pathname = reqUrl.pathname
      const method = (req.method || 'GET').toUpperCase()

      const chunks: Buffer[] = []
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      }
      const bodyText = Buffer.concat(chunks).toString('utf8')

      // Legacy login info endpoint (redirected from login.yandex.ru by offline fetch guard).
      if (pathname === '/login-info' || pathname === '/info') {
        calls.loginInfoCalls++
        const token = extractTokenFromAuthHeader(req.headers.authorization || null)
        if (!isTokenValid(token)) {
          sendJson(res, 401, { error: 'invalid_token' })
          return
        }
        sendJson(res, 200, {
          id: '12345',
          login: 'igor-test',
          client_id: 'mock-client',
          default_email: 'igor-test@yandex.ru',
          real_name: 'Igor Test',
        })
        return
      }

      // Universal OAuth userinfo endpoint (only called when integration.userInfoUrl is set).
      if (pathname === '/userinfo') {
        calls.userInfoCallCount++
        const authHeader = req.headers.authorization || null
        calls.receivedUserInfoAuths.push(authHeader)

        let ok = false
        if (control.expectedScheme === 'None') {
          ok = authHeader ? isTokenValid(extractTokenFromAuthHeader(authHeader)) : true
        } else {
          ok = isAuthorizedForScheme(authHeader)
        }

        if (!ok) {
          sendJson(res, 401, { error: 'invalid_token' })
          return
        }
        sendJson(res, 200, {
          sub: 'mock-sub-1',
          login: 'mock-user-login',
          email: 'mock-user@example.com',
        })
        return
      }

      if (pathname === '/token' && method === 'POST') {
        const params = new URLSearchParams(bodyText)
        const grantType = params.get('grant_type') || ''

        let basicClientId: string | null = null
        let basicClientSecret: string | null = null
        const authHeader = req.headers.authorization || ''
        if (authHeader.startsWith('Basic ')) {
          try {
            const decoded = Buffer.from(authHeader.slice(6).trim(), 'base64').toString('utf8')
            const colonIdx = decoded.indexOf(':')
            if (colonIdx >= 0) {
              basicClientId = safeDecodeComponent(decoded.slice(0, colonIdx))
              basicClientSecret = safeDecodeComponent(decoded.slice(colonIdx + 1))
            }
          } catch {
            // Ignore malformed Basic credentials; handled by grant validation below.
          }
        }

        const presentedClientId = params.get('client_id') || basicClientId || ''
        const presentedClientSecret = params.get('client_secret') || basicClientSecret || ''
        calls.tokenRequests.push({
          grantType,
          clientId: presentedClientId,
          hasClientSecret: Boolean(presentedClientSecret),
          usedBasicAuth: Boolean(basicClientId || basicClientSecret),
        })

        if (grantType === 'authorization_code') {
          calls.codeExchanges++
          const code = params.get('code') || ''
          const record = issuedCodes.get(code)
          if (record) issuedCodes.delete(code) // single-use code

          const verifier = params.get('code_verifier') || ''
          const presentedRedirect = params.get('redirect_uri') || ''

          const codeOk =
            Boolean(record) &&
            record!.expiresAtMs > Date.now() &&
            verifier.length > 0 &&
            (!record!.codeChallenge || sha256Base64Url(verifier) === record!.codeChallenge) &&
            (!record!.redirectUri || presentedRedirect === record!.redirectUri) &&
            (!record!.clientId || !presentedClientId || presentedClientId === record!.clientId)

          if (!codeOk) {
            calls.invalidGrants++
            sendJson(
              res,
              400,
              { error: 'invalid_grant', error_description: 'Invalid authorization code or PKCE verifier' },
              { 'Content-Type': 'application/json' },
            )
            return
          }

          const scope = control.defaultScope
          const pair = issueNewPair(scope)
          calls.successfulCodeExchanges++
          sendJson(
            res,
            200,
            {
              access_token: pair.accessToken,
              token_type: 'bearer',
              expires_in: pair.expiresIn,
              refresh_token: pair.refreshToken,
              scope: pair.scope,
            },
            { 'Content-Type': 'application/json' },
          )
          return
        }

        if (grantType === 'refresh_token') {
          calls.refreshExchanges++
          const rt = params.get('refresh_token') || ''
          const existing = refreshRecords.get(rt)
          if (!existing || control.rejectRefreshTokens) {
            calls.invalidGrants++
            sendJson(
              res,
              400,
              { error: 'invalid_grant', error_description: 'Invalid refresh token' },
              { 'Content-Type': 'application/json' },
            )
            return
          }

          // Rotate refresh token (old refresh token is invalidated).
          refreshRecords.delete(rt)
          const newAccess = control.keepAccessTokenSame
            ? existing.accessToken
            : 'mock_up_at_' + randomBytes(24).toString('hex')
          const newRefresh = 'mock_up_rt_' + randomBytes(24).toString('hex')
          control.validTokens.add(newAccess)
          refreshRecords.set(newRefresh, {
            refreshToken: newRefresh,
            accessToken: newAccess,
            scope: existing.scope,
            expiresIn: control.tokenExpiresIn,
          })
          calls.successfulRefreshes++

          sendJson(
            res,
            200,
            {
              access_token: newAccess,
              token_type: 'bearer',
              expires_in: control.tokenExpiresIn,
              refresh_token: newRefresh,
              scope: existing.scope,
            },
            { 'Content-Type': 'application/json' },
          )
          return
        }

        sendJson(
          res,
          400,
          { error: 'unsupported_grant_type' },
          { 'Content-Type': 'application/json' },
        )
        return
      }

      if (pathname === '/authorize') {
        sendJson(res, 200, { endpoint: 'authorize', query: Object.fromEntries(reqUrl.searchParams.entries()) })
        return
      }

      if (pathname.startsWith('/.well-known/oauth-protected-resource')) {
        sendJson(res, 200, {
          resource: `${baseUrl}/mcp`,
          authorization_servers: [baseUrl],
          scopes_supported: ['svc:read', 'mail:folders.read'],
        })
        return
      }

      if (pathname === '/.well-known/oauth-authorization-server' || pathname === '/.well-known/openid-configuration') {
        sendJson(res, 200, {
          issuer: baseUrl,
          authorization_endpoint: `${baseUrl}/authorize`,
          token_endpoint: `${baseUrl}/token`,
          userinfo_endpoint: `${baseUrl}/userinfo`,
          scopes_supported: ['openid', 'profile', 'email', 'svc:read', 'svc:write', 'offline_access'],
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none', 'client_secret_basic', 'client_secret_post'],
        })
        return
      }

      if (pathname === '/mcp' || pathname.startsWith('/mcp/')) {
        if (method === 'GET') {
          sendJson(res, 405, { jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null }, { Allow: 'POST' })
          return
        }
        if (method === 'DELETE') {
          sendJson(res, 200, {})
          return
        }
        if (method !== 'POST') {
          sendJson(res, 405, { error: 'method_not_allowed' }, { Allow: 'POST' })
          return
        }

        let payload: Record<string, unknown>
        try {
          payload = JSON.parse(bodyText) as Record<string, unknown>
        } catch {
          sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
          return
        }

        const id = (payload.id ?? 2) as string | number | null
        const rpcMethod = String(payload.method || '')
        const params = (payload.params ?? {}) as Record<string, unknown>
        const authHeader = req.headers.authorization || null

        if (rpcMethod.startsWith('notifications/')) {
          res.writeHead(202)
          res.end()
          return
        }

        if (rpcMethod === 'initialize') {
          calls.initializeCount++
          sendJson(res, 200, {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: '2025-06-18',
              capabilities: { tools: {} },
              serverInfo: { name: 'mock-upstream', version: '1.0.0' },
            },
          })
          return
        }

        if (rpcMethod === 'ping') {
          sendJson(res, 200, { jsonrpc: '2.0', id, result: {} })
          return
        }

        if (rpcMethod === 'tools/list') {
          if (control.requireAuthForList && !isAuthorizedForScheme(authHeader)) {
            sendJson(res, 401, { jsonrpc: '2.0', id, error: { code: -32001, message: 'Unauthorized' } })
            return
          }
          calls.toolsListCount++
          sendJson(res, 200, { jsonrpc: '2.0', id, result: { tools: control.tools } })
          return
        }

        if (rpcMethod === 'tools/call') {
          const toolName = String(params.name || '')
          const toolArgs = (params.arguments ?? {}) as Record<string, unknown>
          calls.toolCallCount++
          calls.toolCallCounts[toolName] = (calls.toolCallCounts[toolName] || 0) + 1
          calls.receivedToolCalls.push({ name: toolName, arguments: toolArgs, authHeader })

          if (!isAuthorizedForScheme(authHeader) || control.failCallWith === '401') {
            sendJson(res, 401, { jsonrpc: '2.0', id, error: { code: -32001, message: 'Unauthorized' } })
            return
          }

          if (control.failCallWith === 'timeout') {
            const timer = setTimeout(() => {
              timers.delete(timer)
              req.socket.destroy()
            }, 50)
            timers.add(timer)
            timer.unref?.()
            return
          }

          if (control.failCallWith === 'rpc_error') {
            sendJson(res, 200, {
              jsonrpc: '2.0',
              id,
              error: { code: -32000, message: 'Search requires query' },
            })
            return
          }

          if (control.failCallWith === '429') {
            sendJson(
              res,
              429,
              { jsonrpc: '2.0', id, error: { code: -32029, message: 'Too many requests' } },
              { 'Retry-After': '30' },
            )
            return
          }

          sendJson(res, 200, {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: control.responseTextPrefix + JSON.stringify(toolArgs) }],
            },
          })
          return
        }

        sendJson(res, 200, {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Method not found: ${rpcMethod}` },
        })
        return
      }

      sendJson(res, 404, { error: 'not_found', path: pathname })
    } catch (error) {
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'mock_upstream_exception', message: String(error) })
      } else {
        res.destroy()
      }
    }
  })

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => reject(err)
    server.once('error', onError)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', onError)
      resolve()
    })
  })

  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('mockUpstream failed to bind TCP address')
  }
  baseUrl = `http://127.0.0.1:${address.port}`
  setActiveMockUpstream(baseUrl)

  const issueUpstreamCode = (clientId: string, redirectUri: string, codeChallenge?: string): string =>
    issueCode({ clientId, redirectUri, codeChallenge })

  return {
    baseUrl,
    mcpUrl: `${baseUrl}/mcp`,
    tokenUrl: `${baseUrl}/token`,
    authorizeUrl: `${baseUrl}/authorize`,
    userInfoUrl: `${baseUrl}/userinfo`,
    calls,
    control,
    issueCode,
    issueUpstreamCode,
    issueTokenPair: (opts) => {
      const pair = issueNewPair(opts?.scope ?? control.defaultScope, opts?.expiresIn)
      return { accessToken: pair.accessToken, refreshToken: pair.refreshToken }
    },
    issueAccessToken: () => {
      const accessToken = 'mock_up_at_' + randomBytes(24).toString('hex')
      control.validTokens.add(accessToken)
      return accessToken
    },
    setTools: (tools) => {
      control.tools = tools.map((t) => ({ ...t }))
    },
    revokeAllTokens: () => {
      control.validTokens.clear()
      refreshRecords.clear()
    },
    rejectAccessToken: (token) => {
      control.validTokens.delete(token)
      explicitlyRejectedTokens.add(token)
    },
    close: async () => {
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
      if (getActiveMockUpstream() === baseUrl) setActiveMockUpstream(null)
      server.closeAllConnections?.()
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections?.()
      })
    },
  }
}
