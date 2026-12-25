import { startHttpBridge, type HttpBridgeHandle } from './httpBridge'

type RouteHandler = (request: Request, context: { params: Promise<Record<string, unknown>> }) => unknown
type ModuleLoader = () => Promise<unknown>

const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD'] as const

function jsonResponse(body: unknown, status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  })
}

function toResponse(value: unknown): Response {
  if (value instanceof Response) return value
  const candidate = value as { status?: number; statusText?: string; headers?: HeadersInit; body?: BodyInit | null }
  return new Response(candidate?.body ?? null, {
    status: candidate?.status ?? 200,
    statusText: candidate?.statusText,
    headers: candidate?.headers,
  })
}

async function invokeRoute(loader: ModuleLoader, request: Request, params?: Record<string, unknown>): Promise<Response> {
  const mod = (await loader()) as Record<string, unknown>
  let method = request.method.toUpperCase()
  if (method === 'HEAD' && typeof mod.HEAD !== 'function') method = 'GET'

  const handler = mod[method]
  if (typeof handler !== 'function') {
    const allowed = HTTP_METHODS.filter((m) => typeof mod[m] === 'function')
    return jsonResponse({ error: 'method_not_allowed' }, 405, allowed.length ? { Allow: allowed.join(', ') } : {})
  }

  const result = await (handler as RouteHandler)(request, { params: Promise.resolve(params ?? {}) })
  return toResponse(result)
}

const upstreamActionLoaders: Record<string, ModuleLoader> = {
  start: () => import('@/app/api/admin/mcp/integrations/[id]/upstream/start/route'),
  'complete-code': () => import('@/app/api/admin/mcp/integrations/[id]/upstream/complete-code/route'),
  token: () => import('@/app/api/admin/mcp/integrations/[id]/upstream/token/route'),
  refresh: () => import('@/app/api/admin/mcp/integrations/[id]/upstream/refresh/route'),
  check: () => import('@/app/api/admin/mcp/integrations/[id]/upstream/check/route'),
  disconnect: () => import('@/app/api/admin/mcp/integrations/[id]/upstream/disconnect/route'),
}

function matchAdminRoute(
  rest: string[],
  request: Request,
): Promise<Response> | null {
  if (rest.length === 0) return null

  // Single-segment fixed routes
  if (rest.length === 1) {
    switch (rest[0]) {
      case 'overview':
        return invokeRoute(() => import('@/app/api/admin/mcp/overview/route'), request)
      case 'integrations':
        return invokeRoute(() => import('@/app/api/admin/mcp/integrations/route'), request)
      case 'clients':
        return invokeRoute(() => import('@/app/api/admin/mcp/clients/route'), request)
      case 'grants':
        return invokeRoute(() => import('@/app/api/admin/mcp/grants/route'), request)
      case 'test-token':
        return invokeRoute(() => import('@/app/api/admin/mcp/test-token/route'), request)
      case 'settings':
        return invokeRoute(() => import('@/app/api/admin/mcp/settings/route'), request)
      case 'discover':
        return invokeRoute(() => import('@/app/api/admin/mcp/discover/route'), request)
      case 'oauth-self-check':
        return invokeRoute(() => import('@/app/api/admin/mcp/oauth-self-check/route'), request)
      case 'oauth-callback':
        return invokeRoute(() => import('@/app/api/admin/mcp/oauth-callback/route'), request)
      default:
        return null
    }
  }

  if (rest[0] === 'integrations') {
    const id = rest[1]
    if (rest.length === 2) {
      return invokeRoute(() => import('@/app/api/admin/mcp/integrations/[id]/route'), request, { id })
    }
    if (rest.length === 3 && rest[2] === 'tools') {
      return invokeRoute(() => import('@/app/api/admin/mcp/integrations/[id]/tools/route'), request, { id })
    }
    if (rest.length === 4 && rest[2] === 'tools' && rest[3] === 'sync') {
      return invokeRoute(() => import('@/app/api/admin/mcp/integrations/[id]/tools/sync/route'), request, { id })
    }
    if (rest.length === 4 && rest[2] === 'tools' && rest[3] === 'test-call') {
      return invokeRoute(() => import('@/app/api/admin/mcp/integrations/[id]/tools/test-call/route'), request, { id })
    }
    if (rest.length === 4 && rest[2] === 'upstream' && upstreamActionLoaders[rest[3]]) {
      return invokeRoute(upstreamActionLoaders[rest[3]], request, { id })
    }
    if (rest.length === 3 && rest[2] === 'revoke-grants') {
      return invokeRoute(() => import('@/app/api/admin/mcp/integrations/[id]/revoke-grants/route'), request, { id })
    }
    return null
  }

  if (rest[0] === 'clients') {
    const id = rest[1]
    if (rest.length === 2) {
      return invokeRoute(() => import('@/app/api/admin/mcp/clients/[id]/route'), request, { id })
    }
    if (rest.length === 3 && rest[2] === 'rotate-secret') {
      return invokeRoute(() => import('@/app/api/admin/mcp/clients/[id]/rotate-secret/route'), request, { id })
    }
    if (rest.length === 3 && rest[2] === 'revoke-grants') {
      return invokeRoute(() => import('@/app/api/admin/mcp/clients/[id]/revoke-grants/route'), request, { id })
    }
    return null
  }

  if (rest[0] === 'grants') {
    if (rest.length === 2 && rest[1] === 'revoke-all') {
      return invokeRoute(() => import('@/app/api/admin/mcp/grants/revoke-all/route'), request)
    }
    if (rest.length === 3 && rest[2] === 'revoke') {
      return invokeRoute(() => import('@/app/api/admin/mcp/grants/[id]/revoke/route'), request, { id: rest[1] })
    }
    return null
  }

  return null
}

/**
 * Explicit route.ts dispatcher using only lazy dynamic imports (string literals),
 * so route modules (and Prisma) are loaded AFTER integrationSetup.ts sets env.
 */
export async function appRouter(request: Request): Promise<Response> {
  const url = new URL(request.url)
  const segments = url.pathname
    .split('/')
    .filter(Boolean)
    .map((s) => {
      try {
        return decodeURIComponent(s)
      } catch {
        return s
      }
    })

  // /.well-known/oauth-authorization-server
  if (segments.length === 2 && segments[0] === '.well-known' && segments[1] === 'oauth-authorization-server') {
    return invokeRoute(() => import('@/app/.well-known/oauth-authorization-server/route'), request)
  }

  // /.well-known/oauth-protected-resource and /.well-known/oauth-protected-resource/mcp/<slug>
  if (segments.length >= 2 && segments[0] === '.well-known' && segments[1] === 'oauth-protected-resource') {
    const rest = segments.slice(2)
    const slugParam = rest.length > 0 ? rest : undefined
    return invokeRoute(
      () => import('@/app/.well-known/oauth-protected-resource/[[...slug]]/route'),
      request,
      { slug: slugParam },
    )
  }

  if (segments.length === 2 && segments[0] === 'oauth') {
    switch (segments[1]) {
      case 'authorize':
        return invokeRoute(() => import('@/app/oauth/authorize/route'), request)
      case 'token':
        return invokeRoute(() => import('@/app/oauth/token/route'), request)
      case 'register':
        return invokeRoute(() => import('@/app/oauth/register/route'), request)
      case 'revoke':
        return invokeRoute(() => import('@/app/oauth/revoke/route'), request)
      default:
        break
    }
  }

  if (segments.length === 3 && segments[0] === 'oauth' && segments[1] === 'consent' && segments[2] === 'decision') {
    return invokeRoute(() => import('@/app/oauth/consent/decision/route'), request)
  }

  // HTML consent page (/oauth/consent) is intentionally not rendered in node:http bridge.

  if (segments.length === 2 && segments[0] === 'mcp') {
    const slug = segments[1]
    return invokeRoute(() => import('@/app/mcp/[slug]/route'), request, { slug })
  }

  if (segments.length >= 4 && segments[0] === 'api' && segments[1] === 'admin' && segments[2] === 'mcp') {
    const matched = matchAdminRoute(segments.slice(3), request)
    if (matched) return matched
  }

  return jsonResponse({ error: 'not_found', path: url.pathname }, 404)
}

export async function startAppBridge(options?: {
  onRequest?: (method: string, pathname: string) => void
}): Promise<HttpBridgeHandle> {
  const bridge = await startHttpBridge(appRouter, options)
  delete process.env.MCP_OAUTH_ISSUER
  process.env.NEXTAUTH_URL = bridge.url
  return bridge
}
