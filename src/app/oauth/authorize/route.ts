import { getServerSession } from 'next-auth'
import { safeConnection } from '@/lib/mcp/safeConnection'
import { getMcpAdminSession } from '@/lib/mcp/adminAuth'
import { authOptions } from '@/lib/auth'
import { safeLogErrorMeta } from '@/lib/mcp/crypto'
import { renderOAuthErrorHtml, resolveAuthorizeRequest } from '@/lib/mcp/oauth/authorizeFlow'


const HTML_ERROR_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "frame-ancestors 'none'",
  'Referrer-Policy': 'strict-origin-when-cross-origin',
} as const

function htmlErrorResponse(status: number, message: string): Response {
  return new Response(renderOAuthErrorHtml(status, message), {
    status,
    headers: HTML_ERROR_HEADERS,
  })
}

function isSafeLocation(location: string): boolean {
  if (/[\r\n\0]/.test(location)) return false
  try {
    const url = new URL(location)
    return url.protocol === 'https:' || url.protocol === 'http:'
  } catch {
    return false
  }
}

export async function GET(request: Request): Promise<Response> {
  try {
    await safeConnection()
  } catch {
    // Direct handler invocation outside a Next.js request scope (e.g. tests).
  }

  try {
    const session = await getMcpAdminSession()
    let sessionExists = Boolean(session?.email)
    if (!session) {
      const nextAuthSession = await getServerSession(authOptions)
      sessionExists = Boolean(nextAuthSession)
    }
    const result = await resolveAuthorizeRequest(new URL(request.url), {
      sessionEmail: session?.email ?? null,
      sessionExists,
    })

    if (result.kind === 'html_error') {
      return htmlErrorResponse(result.status, result.message)
    }

    if (!isSafeLocation(result.location)) {
      return htmlErrorResponse(500, 'Некорректный адрес перенаправления.')
    }

    return new Response(null, {
      status: 302,
      headers: {
        Location: result.location,
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'strict-origin-when-cross-origin',
      },
    })
  } catch (error) {
    console.error('mcp.oauth.authorize.failed', safeLogErrorMeta(error))
    return htmlErrorResponse(500, 'Внутренняя ошибка сервера. Попробуйте позже.')
  }
}
