import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import {
  CallToolRequestSchema,
  CallToolResultSchema,
  CompatibilityCallToolResultSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
  type CallToolResult,
} from '@modelcontextprotocol/sdk/types.js'
import { ZodError } from 'zod'
import type { McpIntegration, McpTool } from '@/generated/prisma/client'
import { prisma } from '@/lib/prisma'
import {
  getDefaultMcpOAuthSettings,
  getMcpOAuthSettings,
  getMcpResourceUrl,
  getPrmUrl,
  type McpOAuthSettings,
} from '@/lib/mcp/config'
import { redactSecrets, safeLogErrorMeta } from '@/lib/mcp/crypto'
import { checkRateLimit } from '@/lib/mcp/rateLimit'
import { recordAuditEvent } from '@/lib/mcp/audit'
import { filterDownstreamScopes } from '@/lib/mcp/serialization'
import { DOWNSTREAM_SCOPES, type GetUpstreamTokenFn, type ProxyTokenContext, type ToolTestCallResult } from '@/lib/mcp/types'
import { withUpstreamClient } from './bridge'
import { UpstreamAuthError, UpstreamRateLimitError } from './errors'
import { canUseTool, isPlainObject, toProxyToolDefinition } from './toolFormat'
import { syncIntegrationTools } from './syncTools'

const TOOL_DISABLED_TEXT = 'Эта ручка отключена владельцем сервера или недоступна.'
const UNEXPECTED_RESULT_FORMAT_TEXT = 'Внешний инструмент вернул ответ неожиданного формата.'
const UPSTREAM_REAUTH_TEXT =
  'Доступ внешнего сервиса истёк или отозван. Владельцу нужно переподключить токен в разделе «MCP и OAuth» в админке.'
const UPSTREAM_TIMEOUT_OR_NETWORK_TEXT =
  'Внешний сервер не ответил или вернул ошибку. Если действие изменяет данные — проверьте результат в сервисе перед повтором.'
const UPSTREAM_RATE_LIMIT_TEXT = 'Внешний сервис временно ограничивает частоту запросов (лимит). Повторите через минуту.'
const UNSYNCED_TOOLS_MESSAGE =
  'Инструменты ещё не синхронизированы владельцем сервера. Откройте админку «MCP и OAuth», проверьте токен и нажмите «Синхронизировать список».'
const LAZY_SYNC_TIMEOUT_MS = 10_000

const BASE_PROXY_HEADERS: Record<string, string> = {
  'Cache-Control': 'no-store',
  Pragma: 'no-cache',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Expose-Headers': 'WWW-Authenticate, MCP-Protocol-Version, Mcp-Session-Id',
}

async function getSettingsSafe(): Promise<McpOAuthSettings> {
  try {
    return await getMcpOAuthSettings()
  } catch (error) {
    console.error('mcp.proxy.settings_error', safeLogErrorMeta(error))
    return getDefaultMcpOAuthSettings()
  }
}

function textResult(text: string) {
  return { content: [{ type: 'text' as const, text }], isError: true }
}

function isZodError(error: unknown): boolean {
  if (error instanceof ZodError) return true
  if (!isPlainObject(error) || !Array.isArray(error.issues)) return false
  // SDK validates tool results via zod/v4-mini, whose error class is $ZodError (name '$ZodError').
  return error.name === 'ZodError' || error.name === '$ZodError'
}

function toSafeCallToolResult(raw: unknown): CallToolResult {
  if (isPlainObject(raw)) {
    const contentIsEmpty =
      !('content' in raw) || (Array.isArray(raw.content) && raw.content.length === 0)
    // CompatibilityCallToolResultSchema applies Zod's content=[] default on legacy toolResult envelopes,
    // so check toolResult + empty content before treating content as authoritative.
    if ('toolResult' in raw && contentIsEmpty) {
      const legacy = raw.toolResult
      const text = typeof legacy === 'string' ? legacy : JSON.stringify(legacy ?? null)
      return {
        content: [{ type: 'text', text }],
        isError: false,
        ...(isPlainObject(raw._meta) ? { _meta: raw._meta as Record<string, unknown> } : {}),
      }
    }
    if (Array.isArray(raw.content) && CallToolResultSchema.safeParse(raw).success) {
      return raw as CallToolResult
    }
  }
  return textResult(UNEXPECTED_RESULT_FORMAT_TEXT)
}

function buildProxyResponse(body: string, status: number, extraHeaders?: Record<string, string>): Response {
  return new Response(body, {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...BASE_PROXY_HEADERS,
      ...extraHeaders,
    },
  })
}

function extractSingleToolsCallName(parsedBody: unknown): string | null {
  if (!isPlainObject(parsedBody)) return null
  if (parsedBody.method !== 'tools/call') return null
  if (!isPlainObject(parsedBody.params)) return null
  if (typeof parsedBody.params.name !== 'string') return null
  // Only JSON-RPC requests (with string/number id) get a pre-check response. Notifications must pass to transport (202).
  if (typeof parsedBody.id !== 'string' && typeof parsedBody.id !== 'number') return null
  return parsedBody.params.name
}

function extractJsonRpcId(parsedBody: unknown): string | number | null {
  if (!isPlainObject(parsedBody)) return null
  const id = parsedBody.id
  if (typeof id === 'string' || typeof id === 'number') return id
  return null
}

function getProxyPrmUrl(slug: string): string {
  return getPrmUrl(getMcpResourceUrl(slug)).replace(/["\s]/g, '')
}

function buildUnionScopes(effectiveScopes: string[], requiredScope: 'mcp:read' | 'mcp:write'): string {
  return Array.from(new Set([...effectiveScopes, requiredScope]))
    .filter((scope) => (DOWNSTREAM_SCOPES as readonly string[]).includes(scope))
    .sort()
    .join(' ')
}

function buildInsufficientScopeToolResult(input: {
  requiredScope: 'mcp:read' | 'mcp:write'
  effectiveScopes: string[]
  prmUrl: string
}): CallToolResult {
  const { requiredScope, effectiveScopes, prmUrl } = input
  const unionScopes = buildUnionScopes(effectiveScopes, requiredScope)
  const text =
    requiredScope === 'mcp:write'
      ? 'Для этой ручки нужен доступ на изменение (scope mcp:write). Подтвердите расширение прав в подключении.'
      : 'Для этой ручки нужен доступ на чтение (scope mcp:read). Подтвердите расширение прав в подключении.'

  return {
    content: [{ type: 'text', text }],
    isError: true,
    _meta: {
      'mcp/www_authenticate': [
        `Bearer error="insufficient_scope", scope="${unionScopes}", resource_metadata="${prmUrl}", error_description="Additional permission required"`,
      ],
    },
  }
}

function buildInsufficientScopeResponse(input: {
  integration: McpIntegration
  effectiveScopes: string[]
  requiredScope: 'mcp:read' | 'mcp:write'
  mode: 'http403' | 'tool_meta'
  jsonRpcId: string | number | null
}): Response {
  const { integration, effectiveScopes, requiredScope, mode, jsonRpcId } = input
  const prmUrl = getProxyPrmUrl(integration.slug)

  if (mode === 'http403') {
    const unionScopes = buildUnionScopes(effectiveScopes, requiredScope)
    return buildProxyResponse(
      JSON.stringify({
        error: 'insufficient_scope',
        error_description: 'Additional scope is required to call this tool',
      }),
      403,
      {
        'WWW-Authenticate': `Bearer error="insufficient_scope", scope="${unionScopes}", resource_metadata="${prmUrl}"`,
      },
    )
  }

  return buildProxyResponse(
    JSON.stringify({
      jsonrpc: '2.0',
      id: jsonRpcId,
      result: buildInsufficientScopeToolResult({ requiredScope, effectiveScopes, prmUrl }),
    }),
    200,
  )
}

function buildResourceUrl(raw: string): URL | undefined {
  try {
    return new URL(raw)
  } catch {
    return undefined
  }
}

export async function handleMcpProxyRequest(input: {
  integration: McpIntegration
  auth: ProxyTokenContext
  request: Request
  parsedBody: unknown
  getUpstreamToken: GetUpstreamTokenFn
}): Promise<Response> {
  const { integration, auth, getUpstreamToken } = input
  const effectiveScopes = filterDownstreamScopes(auth.scopes)
  const auditBase = {
    integrationId: integration.id,
    integrationSlug: integration.slug,
    clientId: auth.clientId,
    grantId: auth.grantId,
  }

  try {
    const settings = await getSettingsSafe()
    const toolsSnapshot: McpTool[] = await prisma.mcpTool.findMany({ where: { integrationId: integration.id } })

    // Pre-check single JSON-RPC request tools/call BEFORE transport.handleRequest so we can return
    // an exact HTTP 403 (or JSON-RPC _meta challenge) without invoking upstream at all.
    const preCheckToolName = extractSingleToolsCallName(input.parsedBody)
    if (preCheckToolName !== null) {
      const row = toolsSnapshot.find((tool) => tool.name === preCheckToolName)
      if (row && row.enabled) {
        const requiredScope = row.isReadOnly ? 'mcp:read' : 'mcp:write'
        if (!effectiveScopes.includes(requiredScope)) {
          await recordAuditEvent({
            ...auditBase,
            eventType: 'tool_denied',
            toolName: row.name,
            outcome: 'denied',
            detailCode: 'insufficient_scope',
          })
          return buildInsufficientScopeResponse({
            integration,
            effectiveScopes,
            requiredScope,
            mode: settings.scopeChallengeMode,
            jsonRpcId: extractJsonRpcId(input.parsedBody),
          })
        }
      }
    }

    const server = new Server(
      { name: integration.name || 'MCP Proxy', version: '1.0.0' },
      { capabilities: { tools: { listChanged: false } } },
    )

    server.setRequestHandler(ListToolsRequestSchema, async () => {
      let syncFailureMessage: string | null = null

      if (integration.lastSyncedAt === null) {
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          const guardedSync: Promise<{ ok: boolean; message?: string }> = Promise.resolve()
            .then(() => syncIntegrationTools(integration.id, getUpstreamToken))
            .catch((err) => {
              console.error('mcp.proxy.lazy_sync_error', safeLogErrorMeta(err))
              return { ok: false as const, message: 'Не удалось синхронизировать список ручек с внешним сервером.' }
            })
          const timeoutPromise = new Promise<'timeout'>((resolve) => {
            timer = setTimeout(() => resolve('timeout'), LAZY_SYNC_TIMEOUT_MS)
          })
          const outcome = await Promise.race([guardedSync, timeoutPromise])
          if (outcome !== 'timeout' && outcome && !outcome.ok && typeof outcome.message === 'string') {
            syncFailureMessage = outcome.message
          }
        } finally {
          if (timer !== undefined) clearTimeout(timer)
        }
      }

      const rows = await prisma.mcpTool.findMany({ where: { integrationId: integration.id } })
      if (rows.length === 0) {
        // Never pretend an unsynced/empty catalog is a valid empty tool list to ChatGPT.
        // Let McpError propagate: SDK Server serializes it as JSON-RPC error response (HTTP 200, no WWW-Authenticate).
        const safeReason = syncFailureMessage
          ? redactSecrets(syncFailureMessage, []).replace(/\s+/g, ' ').trim().slice(0, 200)
          : ''
        const message = safeReason
          ? `Инструменты ещё не синхронизированы владельцем сервера (${safeReason}).`
          : UNSYNCED_TOOLS_MESSAGE
        throw new McpError(ErrorCode.InternalError, message)
      }

      const tools = rows.filter((tool) => canUseTool(tool, effectiveScopes)).map((tool) => toProxyToolDefinition(tool))
      return { tools }
    })

    server.setRequestHandler(CallToolRequestSchema, async (req) => {
      const startedAt = Date.now()
      const toolName = req.params.name
      const args = (req.params.arguments ?? {}) as Record<string, unknown>
      const row = toolsSnapshot.find((tool) => tool.name === toolName)

      if (!row || !row.enabled) {
        await recordAuditEvent({
          ...auditBase,
          eventType: 'tool_denied',
          toolName,
          outcome: 'denied',
          detailCode: 'tool_disabled',
          durationMs: Date.now() - startedAt,
        })
        return textResult(TOOL_DISABLED_TEXT)
      }

      // Re-check scope inside the handler too (protects batch requests bypassing single-call pre-check).
      const requiredScope = row.isReadOnly ? 'mcp:read' : 'mcp:write'
      if (!effectiveScopes.includes(requiredScope)) {
        await recordAuditEvent({
          ...auditBase,
          eventType: 'tool_denied',
          toolName,
          outcome: 'denied',
          detailCode: 'insufficient_scope',
          durationMs: Date.now() - startedAt,
        })
        if (settings.scopeChallengeMode === 'tool_meta') {
          return buildInsufficientScopeToolResult({
            requiredScope,
            effectiveScopes,
            prmUrl: getProxyPrmUrl(integration.slug),
          })
        }
        return textResult(`Недостаточно прав для вызова этой ручки (требуется scope ${requiredScope}).`)
      }

      try {
        const rateLimit = await checkRateLimit(`mcp_upstream_call:${integration.id}`, 120, 60)
        if (!rateLimit.ok) {
          await recordAuditEvent({
            ...auditBase,
            eventType: 'tool_call',
            toolName,
            outcome: 'denied',
            detailCode: 'proxy_rate_limit',
            durationMs: Date.now() - startedAt,
          })
          return textResult('Превышен лимит вызовов прокси в минуту, повторите позже.')
        }
      } catch (rateLimitError) {
        console.error('mcp.proxy.rate_limit_error', safeLogErrorMeta(rateLimitError))
      }

      const tokensUsed: Array<string | null> = []
      let accessToken: string | null = null
      if (integration.upstreamAuthScheme !== 'None') {
        try {
          const tokenResult = await getUpstreamToken(integration.id)
          if (!tokenResult.ok) {
            await recordAuditEvent({
              ...auditBase,
              eventType: 'tool_call',
              toolName,
              outcome: 'error',
              detailCode: tokenResult.code,
              durationMs: Date.now() - startedAt,
            })
            return textResult(redactSecrets(tokenResult.message, tokensUsed).slice(0, 500))
          }
          accessToken = tokenResult.accessToken
          tokensUsed.push(accessToken)
        } catch (tokenError) {
          console.error('mcp.proxy.token_error', safeLogErrorMeta(tokenError))
          return textResult('Не удалось получить токен внешнего сервиса. Проверьте подключение в админке.')
        }
      }

      const versionAtStart = integration.credentialsVersion
      const timeoutMs = settings.upstreamTimeoutMs
      const callerSignal = input.request.signal
      const doCall = async (token: string | null): Promise<CallToolResult> => {
        const raw = await withUpstreamClient(
          integration,
          token,
          (client) =>
            client.callTool(
              { name: toolName, arguments: args },
              CompatibilityCallToolResultSchema,
              { timeout: timeoutMs + 5_000 },
            ),
          { timeoutMs, callerSignal },
        )
        return toSafeCallToolResult(raw)
      }

      try {
        const result = await invokeWithSingleAuthRetry()
        await recordAuditEvent({
          ...auditBase,
          eventType: 'tool_call',
          toolName,
          outcome: result.isError ? 'error' : 'ok',
          durationMs: Date.now() - startedAt,
        })
        return result
      } catch (error) {
        const durationMs = Date.now() - startedAt

        if (error instanceof UpstreamAuthError) {
          try {
            // Conditional on credentialsVersion so a stale 401 never overwrites a newer successful token update.
            await prisma.mcpIntegration.updateMany({
              where: { id: integration.id, credentialsVersion: versionAtStart },
              data: { credentialStatus: 'reauth_required' },
            })
          } catch (updateError) {
            console.error('mcp.proxy.reauth_update_error', safeLogErrorMeta(updateError))
          }
          await recordAuditEvent({
            ...auditBase,
            eventType: 'upstream_reauth_required',
            toolName,
            outcome: 'error',
            detailCode: 'UPSTREAM_AUTH_FAILED',
            durationMs,
          })
          return textResult(UPSTREAM_REAUTH_TEXT)
        }

        if (error instanceof UpstreamRateLimitError) {
          await recordAuditEvent({
            ...auditBase,
            eventType: 'tool_call',
            toolName,
            outcome: 'error',
            detailCode: 'UPSTREAM_RATE_LIMIT',
            durationMs,
          })
          return textResult(UPSTREAM_RATE_LIMIT_TEXT)
        }

        if (isZodError(error)) {
          await recordAuditEvent({
            ...auditBase,
            eventType: 'tool_call',
            toolName,
            outcome: 'error',
            detailCode: 'unexpected_result_format',
            durationMs,
          })
          return textResult(UNEXPECTED_RESULT_FORMAT_TEXT)
        }

        if (error instanceof McpError && error.code !== ErrorCode.RequestTimeout) {
          const safeText = redactSecrets(String(error.message).slice(0, 500), tokensUsed).trim()
          await recordAuditEvent({
            ...auditBase,
            eventType: 'tool_call',
            toolName,
            outcome: 'error',
            detailCode: 'tool_error',
            durationMs,
          })
          return textResult(safeText || 'Внешний инструмент вернул ошибку.')
        }

        await recordAuditEvent({
          ...auditBase,
          eventType: 'tool_call',
          toolName,
          outcome: 'error',
          detailCode: 'upstream_network_error',
          durationMs,
        })
        return textResult(UPSTREAM_TIMEOUT_OR_NETWORK_TEXT)
      }

      async function invokeWithSingleAuthRetry(): Promise<CallToolResult> {
        try {
          return await doCall(accessToken)
        } catch (firstError) {
          if (!(firstError instanceof UpstreamAuthError) || integration.upstreamAuthScheme === 'None') {
            throw firstError
          }
        }

        // Exactly ONE forced refresh and at most ONE retry after an upstream 401.
        let refreshed: Awaited<ReturnType<GetUpstreamTokenFn>>
        try {
          refreshed = await getUpstreamToken(integration.id, { forceRefresh: true })
        } catch (refreshError) {
          console.error('mcp.proxy.refresh_error', safeLogErrorMeta(refreshError))
          throw new UpstreamAuthError()
        }
        if (!refreshed.ok) {
          throw new UpstreamAuthError()
        }
        tokensUsed.push(refreshed.accessToken)
        // Errors from this second call are NOT retried again and propagate straight to the outer catch.
        return doCall(refreshed.accessToken)
      }
    })

    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    })

    try {
      await server.connect(transport)
      const method = input.request.method || 'POST'
      const transportHeaders = new Headers(input.request.headers)
      transportHeaders.delete('content-length')
      if (method === 'POST' && !transportHeaders.has('content-type')) {
        transportHeaders.set('content-type', 'application/json')
      }
      const body = method === 'POST' && input.parsedBody !== undefined ? JSON.stringify(input.parsedBody) : undefined
      const transportRequest = new Request(input.request.url, {
        method,
        headers: transportHeaders,
        body,
      })
      const resourceUrl = buildResourceUrl(auth.resource)
      const res = await transport.handleRequest(transportRequest, {
        parsedBody: input.parsedBody,
        authInfo: {
          token: 'proxy-token',
          clientId: auth.clientId,
          scopes: effectiveScopes,
          expiresAt: Math.floor(auth.expiresAt.getTime() / 1000),
          ...(resourceUrl ? { resource: resourceUrl } : {}),
        },
      })

      const mergedHeaders = new Headers(res.headers)
      for (const [key, value] of Object.entries(BASE_PROXY_HEADERS)) {
        mergedHeaders.set(key, value)
      }
      return new Response(res.body, {
        status: res.status,
        statusText: res.statusText,
        headers: mergedHeaders,
      })
    } finally {
      await transport.close().catch(() => undefined)
      await server.close().catch(() => undefined)
    }
  } catch (error) {
    console.error('mcp.proxy.handler_error', safeLogErrorMeta(error))
    return buildProxyResponse(
      JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Internal proxy error' } }),
      500,
    )
  }
}

export async function testCallTool(input: {
  integrationId: string
  toolName: string
  args: Record<string, unknown>
  getUpstreamToken: GetUpstreamTokenFn
}): Promise<ToolTestCallResult> {
  const startedAt = Date.now()
  let accessToken: string | null = null
  let integrationSlug: string | null = null

  const audit = async (outcome: 'ok' | 'error', detailCode?: string) => {
    await recordAuditEvent({
      integrationId: input.integrationId,
      integrationSlug,
      eventType: 'admin_tool_test',
      toolName: input.toolName,
      outcome,
      detailCode: detailCode ?? null,
      durationMs: Date.now() - startedAt,
    })
  }

  try {
    const integration = await prisma.mcpIntegration.findUnique({ where: { id: input.integrationId } })
    if (!integration) {
      return { ok: false, error: 'Интеграция не найдена.', durationMs: Date.now() - startedAt, kind: 'tool_error' }
    }
    integrationSlug = integration.slug

    const toolRow = await prisma.mcpTool.findUnique({
      where: { integrationId_name: { integrationId: integration.id, name: input.toolName } },
    })
    if (!toolRow) {
      return {
        ok: false,
        error: 'Ручка не найдена в каталоге. Сначала нажмите «Синхронизировать».',
        durationMs: Date.now() - startedAt,
        kind: 'tool_error',
      }
    }

    if (integration.upstreamAuthScheme !== 'None') {
      const tokenResult = await input.getUpstreamToken(integration.id)
      if (!tokenResult.ok) {
        await audit('error', tokenResult.code)
        return {
          ok: false,
          error: tokenResult.message,
          durationMs: Date.now() - startedAt,
          kind: 'upstream_auth',
        }
      }
      accessToken = tokenResult.accessToken
    }

    const settings = await getSettingsSafe()
    const timeoutMs = Math.min(settings.upstreamTimeoutMs, 45_000)

    try {
      const raw = await withUpstreamClient(
        integration,
        accessToken,
        (client) =>
          client.callTool(
            { name: input.toolName, arguments: input.args ?? {} },
            CompatibilityCallToolResultSchema,
            { timeout: timeoutMs + 5_000 },
          ),
        { timeoutMs },
      )
      const result = toSafeCallToolResult(raw)
      await audit(result.isError ? 'error' : 'ok')
      return { ok: true, result, durationMs: Date.now() - startedAt }
    } catch (error) {
      const durationMs = Date.now() - startedAt
      if (error instanceof UpstreamAuthError) {
        await audit('error', 'UPSTREAM_AUTH_FAILED')
        return {
          ok: false,
          error: 'Внешний сервис отклонил токен (401). Проверьте или переподключите токен.',
          durationMs,
          kind: 'upstream_auth',
        }
      }
      if (error instanceof UpstreamRateLimitError) {
        await audit('error', 'UPSTREAM_RATE_LIMIT')
        return {
          ok: false,
          error: `Внешний сервис временно ограничивает частоту запросов (429).${error.retryAfterSec !== undefined ? ` Повторите через ${error.retryAfterSec} сек.` : ''}`,
          durationMs,
          kind: 'rate_limit',
        }
      }
      if (isZodError(error)) {
        await audit('error', 'unexpected_result_format')
        return {
          ok: false,
          error: UNEXPECTED_RESULT_FORMAT_TEXT,
          durationMs,
          kind: 'tool_error',
        }
      }
      if (error instanceof McpError && error.code !== ErrorCode.RequestTimeout) {
        const safeMessage = redactSecrets(String(error.message).slice(0, 1000), [accessToken]).trim()
        await audit('error', 'tool_error')
        return {
          ok: false,
          error: safeMessage || 'Внешний инструмент вернул ошибку.',
          durationMs,
          kind: 'tool_error',
        }
      }
      console.error('mcp.test_call.network_error', safeLogErrorMeta(error))
      const rawMessage = error instanceof Error ? error.message : String(error)
      const safeDetail = redactSecrets(rawMessage.slice(0, 500), [accessToken]).trim()
      await audit('error', 'network')
      return {
        ok: false,
        error: safeDetail
          ? `Не удалось выполнить запрос к внешнему серверу: ${safeDetail}`.slice(0, 800)
          : 'Внешний сервер не ответил (таймаут или сетевая ошибка).',
        durationMs,
        kind: 'network',
      }
    }
  } catch (error) {
    console.error('mcp.test_call.error', safeLogErrorMeta(error))
    await audit('error', 'tool_error').catch(() => undefined)
    const rawMessage = error instanceof Error ? error.message : String(error)
    const safeMessage = redactSecrets(rawMessage.slice(0, 500), [accessToken]).trim()
    return {
      ok: false,
      error: safeMessage || 'Не удалось выполнить проверочный вызов.',
      durationMs: Date.now() - startedAt,
      kind: 'network',
    }
  }
}
