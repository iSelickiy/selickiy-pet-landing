import { safeConnection } from '@/lib/mcp/safeConnection'
import { prisma } from '@/lib/prisma'
import { verifyProxyAccessToken } from '@/lib/mcp/oauth/tokens'
import { getValidUpstreamToken } from '@/lib/mcp/upstream/oauthClient'
import { handleMcpProxyRequest } from '@/lib/mcp/upstream/proxy/handler'
import { getMcpResourceUrl, getPrmUrl } from '@/lib/mcp/config'
import { readResponseTextLimited } from '@/lib/mcp/ssrf'
import { safeLogErrorMeta } from '@/lib/mcp/crypto'


const MAX_BODY_BYTES = 4 * 1024 * 1024

const BASE_RESPONSE_HEADERS: Record<string, string> = {
  'Cache-Control': 'no-store',
  Pragma: 'no-cache',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Expose-Headers': 'WWW-Authenticate, MCP-Protocol-Version, Mcp-Session-Id',
}

const CORS_PREFLIGHT_HEADERS: Record<string, string> = {
  ...BASE_RESPONSE_HEADERS,
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, MCP-Protocol-Version, Mcp-Session-Id, Last-Event-ID',
  'Access-Control-Max-Age': '86400',
}

type RouteContext = { params: Promise<{ slug: string }> }

function jsonResponse(
  body: unknown,
  status: number,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...BASE_RESPONSE_HEADERS,
      ...extraHeaders,
    },
  })
}

async function handle(request: Request, context: RouteContext): Promise<Response> {
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_PREFLIGHT_HEADERS })
  }

  try {
    if (request.method === 'GET') {
      await safeConnection()
    }

    const { slug } = await context.params
    const integration = await prisma.mcpIntegration.findUnique({ where: { slug } })
    if (!integration) {
      return jsonResponse({ error: 'not_found' }, 404)
    }

    const prmUrl = getPrmUrl(getMcpResourceUrl(integration.slug)).replace(/["\s]/g, '')

    // Omit scope= so clients request PRM scopes_supported and the owner sees both checkboxes
    // on our consent page (mcp:read pre-checked via defaultScopes, mcp:write unchecked).
    const authHeader = request.headers.get('authorization')
    const bearerMatch = authHeader ? /^Bearer\s+(\S+)$/i.exec(authHeader.trim()) : null

    if (!bearerMatch) {
      return jsonResponse({ error: 'invalid_token' }, 401, {
        'WWW-Authenticate': `Bearer resource_metadata="${prmUrl}"`,
      })
    }

    const auth = await verifyProxyAccessToken(integration, bearerMatch[1])
    if (!auth) {
      return jsonResponse({ error: 'invalid_token' }, 401, {
        'WWW-Authenticate': `Bearer error="invalid_token", error_description="Invalid or expired token", resource_metadata="${prmUrl}"`,
      })
    }

    if (!integration.enabled) {
      return jsonResponse(
        { error: 'integration_disabled', message: 'Интеграция выключена владельцем' },
        503,
      )
    }

    if (request.method === 'GET') {
      return jsonResponse({ error: 'method_not_allowed' }, 405, {
        Allow: 'POST, DELETE, OPTIONS',
      })
    }

    if (request.method === 'DELETE') {
      return jsonResponse({}, 200)
    }

    if (request.method !== 'POST') {
      return jsonResponse({ error: 'method_not_allowed' }, 405, {
        Allow: 'POST, DELETE, OPTIONS',
      })
    }

    const contentLength = request.headers.get('content-length')
    const bodyStreamResponse = new Response(
      request.body,
      contentLength ? { headers: { 'content-length': contentLength } } : undefined,
    )

    let bodyText: string
    try {
      bodyText = await readResponseTextLimited(bodyStreamResponse, MAX_BODY_BYTES)
    } catch {
      return jsonResponse({ error: 'payload_too_large' }, 413)
    }

    let parsedBody: unknown
    try {
      parsedBody = JSON.parse(bodyText)
    } catch {
      return jsonResponse(
        { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } },
        400,
      )
    }

    const upstreamResponse = await handleMcpProxyRequest({
      integration,
      auth,
      request,
      parsedBody,
      getUpstreamToken: getValidUpstreamToken,
    })

    const mergedHeaders = new Headers(upstreamResponse.headers)
    for (const [key, value] of Object.entries(BASE_RESPONSE_HEADERS)) {
      mergedHeaders.set(key, value)
    }
    return new Response(upstreamResponse.body, {
      status: upstreamResponse.status,
      statusText: upstreamResponse.statusText,
      headers: mergedHeaders,
    })
  } catch (error) {
    console.error('mcp.route.error', safeLogErrorMeta(error))
    return jsonResponse({ error: 'internal_error' }, 500)
  }
}

export async function GET(request: Request, context: RouteContext): Promise<Response> {
  return handle(request, context)
}

export async function POST(request: Request, context: RouteContext): Promise<Response> {
  return handle(request, context)
}

export async function DELETE(request: Request, context: RouteContext): Promise<Response> {
  return handle(request, context)
}

export async function OPTIONS(request: Request, context: RouteContext): Promise<Response> {
  return handle(request, context)
}
