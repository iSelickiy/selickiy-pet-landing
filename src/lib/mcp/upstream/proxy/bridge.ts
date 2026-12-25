import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { Tool } from '@modelcontextprotocol/sdk/types.js'
import { getMcpOAuthSettings } from '@/lib/mcp/config'
import { assertUrlAllowed } from '@/lib/mcp/ssrf'
import { IncompleteToolsListError, UpstreamAuthError, UpstreamRateLimitError } from './errors'

export { IncompleteToolsListError } from './errors'

const DEFAULT_UPSTREAM_TIMEOUT_MS = 60_000
const MAX_PAGES = 50
const MAX_TOOLS = 500
const TERMINATE_SESSION_TIMEOUT_MS = 1_500

export type UpstreamBridgeIntegration = {
  id: string
  upstreamUrl: string
  upstreamAuthScheme: string
  allowPrivateUpstream: boolean
}

async function resolveTimeoutMs(explicit?: number): Promise<number> {
  if (typeof explicit === 'number' && Number.isFinite(explicit) && explicit > 0) {
    return Math.max(50, Math.floor(explicit))
  }
  try {
    const settings = await getMcpOAuthSettings()
    if (settings.upstreamTimeoutMs > 0) return settings.upstreamTimeoutMs
  } catch {
    // ignore settings lookup errors; fall back to default timeout
  }
  return DEFAULT_UPSTREAM_TIMEOUT_MS
}

function extractRetryAfterSec(header: string | null): number | undefined {
  if (!header) return undefined
  const trimmed = header.trim()
  if (/^\d+$/.test(trimmed)) {
    const value = Number(trimmed)
    if (Number.isSafeInteger(value) && value >= 0) return value
  }
  const dateMs = Date.parse(trimmed)
  if (Number.isFinite(dateMs)) {
    return Math.max(0, Math.ceil((dateMs - Date.now()) / 1000))
  }
  return undefined
}

export async function withUpstreamClient<T>(
  integration: UpstreamBridgeIntegration,
  accessToken: string | null,
  fn: (client: Client) => Promise<T>,
  options?: { timeoutMs?: number; callerSignal?: AbortSignal },
): Promise<T> {
  // Runtime SSRF policy enforcement before any token leaves this process.
  await assertUrlAllowed(integration.upstreamUrl, {
    allowPrivate: integration.allowPrivateUpstream,
    allowHttp: integration.allowPrivateUpstream && process.env.NODE_ENV !== 'production',
  })

  const timeoutMs = await resolveTimeoutMs(options?.timeoutMs)
  // Shared deadline budget for the whole operation (connect + fn), not per individual fetch.
  const deadlineSignal = AbortSignal.timeout(timeoutMs)
  const expectedUrl = new URL(integration.upstreamUrl)
  const expectedOrigin = expectedUrl.origin
  const expectedPathname = expectedUrl.pathname

  let capturedFailure: UpstreamAuthError | UpstreamRateLimitError | null = null

  const customFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const rawTarget = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const targetUrl = new URL(rawTarget)

    if (
      targetUrl.origin !== expectedOrigin ||
      targetUrl.pathname !== expectedPathname ||
      targetUrl.username ||
      targetUrl.password
    ) {
      throw new Error('Upstream URL mismatch')
    }

    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()

    const headers = new Headers(input instanceof Request ? input.headers : undefined)
    if (init?.headers) {
      new Headers(init.headers).forEach((value, key) => headers.set(key, value))
    }
    // Never forward client cookies, host or any pre-existing Authorization header upstream.
    headers.delete('cookie')
    headers.delete('host')
    headers.delete('authorization')
    headers.delete('proxy-authorization')
    headers.delete('connection')

    if (integration.upstreamAuthScheme !== 'None' && accessToken) {
      headers.set('Authorization', `${integration.upstreamAuthScheme} ${accessToken}`)
    }

    const signals: AbortSignal[] = [deadlineSignal]
    if (init?.signal) signals.push(init.signal)
    else if (input instanceof Request && input.signal) signals.push(input.signal)
    if (options?.callerSignal) signals.push(options.callerSignal)
    const signal = signals.length === 1 ? signals[0] : AbortSignal.any(signals)

    const response = await fetch(targetUrl, {
      ...init,
      method,
      headers,
      redirect: 'error',
      signal,
    })

    // Only JSON-RPC POST responses affect tool/sync failures. Background SSE GET (or DELETE
    // session termination) 401/429 responses are handled by the SDK transport itself.
    if (method !== 'POST') {
      return response
    }

    if (response.status === 401) {
      const err = new UpstreamAuthError('Внешний сервис отклонил токен доступа (401).', 401, 'UPSTREAM_AUTH_FAILED')
      capturedFailure = err
      await response.body?.cancel().catch(() => undefined)
      throw err
    }

    if (response.status === 429) {
      const retryAfterSec = extractRetryAfterSec(response.headers.get('retry-after'))
      const err = new UpstreamRateLimitError(retryAfterSec)
      capturedFailure = err
      await response.body?.cancel().catch(() => undefined)
      throw err
    }

    return response
  }

  const transport = new StreamableHTTPClientTransport(expectedUrl, {
    fetch: customFetch,
    redirectPolicy: 'same-origin',
  })
  const client = new Client(
    { name: 'selickiy-mcp-proxy', version: '1.0.0' },
    { capabilities: {} },
  )

  try {
    await client.connect(transport, { timeout: timeoutMs + 5_000 })
    // Drop any transient failure captured during the handshake phase.
    capturedFailure = null
    return await fn(client)
  } catch (error) {
    // The SDK may wrap fetch rejections; always surface our typed upstream failure.
    if (capturedFailure) throw capturedFailure
    throw error
  } finally {
    // Best-effort upstream session termination (no-op when upstream is stateless and has no session id).
    let termTimer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        transport.terminateSession().catch(() => undefined),
        new Promise<void>((resolve) => {
          termTimer = setTimeout(resolve, TERMINATE_SESSION_TIMEOUT_MS)
        }),
      ])
    } finally {
      if (termTimer !== undefined) clearTimeout(termTimer)
    }
    await client.close().catch(() => undefined)
    await transport.close().catch(() => undefined)
  }
}

export async function listAllTools(client: Client): Promise<Tool[]> {
  const collected: Tool[] = []
  const seenCursors = new Set<string>()
  let cursor: string | undefined = undefined

  for (let page = 0; page < MAX_PAGES; page++) {
    if (cursor !== undefined) {
      seenCursors.add(cursor)
    }

    const result = await client.listTools(cursor ? { cursor } : undefined)
    if (Array.isArray(result.tools)) {
      collected.push(...result.tools)
    }

    const nextCursor =
      typeof result.nextCursor === 'string' && result.nextCursor.length > 0 ? result.nextCursor : undefined

    // Upstream explicitly finished pagination: this is a complete list.
    if (!nextCursor) {
      return collected
    }

    // Upstream indicates there are more pages, but repeating cursor means pagination is looping.
    if (seenCursors.has(nextCursor) || nextCursor === cursor) {
      throw new IncompleteToolsListError('Внешний сервис вернул повторяющийся cursor пагинации tools/list.')
    }

    // Upstream still has more tools, but we hit our safety limits: refuse partial data.
    if (collected.length >= MAX_TOOLS || page + 1 >= MAX_PAGES) {
      throw new IncompleteToolsListError('Список инструментов внешнего сервера превышает лимит пагинации синхронизации.')
    }

    cursor = nextCursor
  }

  throw new IncompleteToolsListError('Список инструментов внешнего сервера превышает лимит пагинации синхронизации.')
}
