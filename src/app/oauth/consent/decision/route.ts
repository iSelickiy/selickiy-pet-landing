import { safeConnection } from '@/lib/mcp/safeConnection'
import { getMcpAdminSession } from '@/lib/mcp/adminAuth'
import { safeLogErrorMeta } from '@/lib/mcp/crypto'
import { readResponseTextLimited } from '@/lib/mcp/ssrf'
import {
  parseConsentFormBody,
  renderOAuthErrorHtml,
  submitConsentDecision,
  validateConsentSecurityHeaders,
} from '@/lib/mcp/oauth/authorizeFlow'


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

export async function POST(request: Request): Promise<Response> {
  try {
    await safeConnection()
  } catch {
    // Direct handler invocation outside a Next.js request scope (e.g. tests).
  }

  try {
    const security = validateConsentSecurityHeaders({
      contentType: request.headers.get('content-type'),
      origin: request.headers.get('origin'),
      host: request.headers.get('host'),
      secFetchSite: request.headers.get('sec-fetch-site'),
    })
    if (!security.ok) {
      return htmlErrorResponse(security.status, security.message)
    }

    const maxBodyBytes = 32 * 1024
    const contentLengthHeader = request.headers.get('content-length')
    if (contentLengthHeader) {
      const contentLength = Number(contentLengthHeader)
      if (Number.isFinite(contentLength) && contentLength > maxBodyBytes) {
        return htmlErrorResponse(413, 'Тело запроса слишком большое')
      }
    }

    let text: string
    try {
      text = await readResponseTextLimited(new Response(request.body), maxBodyBytes)
    } catch (error) {
      if (error instanceof Error && error.message.includes('превышает')) {
        return htmlErrorResponse(413, 'Тело запроса слишком большое')
      }
      return htmlErrorResponse(400, 'Не удалось прочитать форму запроса')
    }

    const form = parseConsentFormBody(text)
    if (!form.ok) {
      return htmlErrorResponse(form.status, form.message)
    }

    const session = await getMcpAdminSession()
    const result = await submitConsentDecision({
      ...form.value,
      sessionEmail: session?.email ?? null,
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
        Pragma: 'no-cache',
        'Referrer-Policy': 'strict-origin-when-cross-origin',
      },
    })
  } catch (error) {
    console.error('mcp.oauth.consent_decision.failed', safeLogErrorMeta(error))
    return htmlErrorResponse(500, 'Внутренняя ошибка сервера. Попробуйте позже.')
  }
}
