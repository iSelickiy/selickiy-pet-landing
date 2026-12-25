import { NextResponse } from 'next/server'
import { getServerSession } from 'next-auth'
import { apiError } from '@/lib/api'
import { authOptions, isAllowedAdminEmail } from '@/lib/auth'
import { getMcpConfigStatus } from './config'

export function isAllowedMcpAdminEmail(email?: string | null): boolean {
  if (!isAllowedAdminEmail(email)) return false
  const extraRaw = (process.env.MCP_OAUTH_ADMIN_EMAILS || '').trim()
  if (!extraRaw) return true
  const allowedExtra = extraRaw
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean)
  return allowedExtra.includes((email || '').trim().toLowerCase())
}

export async function getMcpAdminSession(): Promise<{ email: string } | null> {
  const session = await getServerSession(authOptions)
  const email = session?.user?.email
  if (!isAllowedMcpAdminEmail(email)) return null
  return { email: (email as string).trim().toLowerCase() }
}

export async function authorizeMcpAdmin(request: Request, mutation = false): Promise<NextResponse | null> {
  const session = await getMcpAdminSession()
  if (!session) return apiError(401, 'UNAUTHORIZED', 'Требуется вход администратора')
  if (mutation) {
    const origin = request.headers.get('origin')
    const secFetchSite = request.headers.get('sec-fetch-site')
    if (!origin && !secFetchSite) {
      return apiError(403, 'FORBIDDEN', 'Запрос отклонён: отсутствуют заголовки происхождения')
    }
    if (secFetchSite && !['same-origin', 'none'].includes(secFetchSite)) {
      return apiError(403, 'FORBIDDEN', 'Запрос отклонён по политике происхождения')
    }
    if (origin) {
      let originUrl: URL
      try {
        originUrl = new URL(origin)
      } catch {
        return apiError(403, 'FORBIDDEN', 'Некорректный заголовок Origin')
      }
      const host = (request.headers.get('host') || '').toLowerCase()
      const isLoopbackHost = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host)
      const status = getMcpConfigStatus()
      const issuerOrigin = status.ok ? new URL(status.issuer).origin : null
      const sameSchemeHost =
        originUrl.host.toLowerCase() === host &&
        (originUrl.protocol === 'https:' || isLoopbackHost || process.env.NODE_ENV !== 'production')
      if (originUrl.origin !== issuerOrigin && !sameSchemeHost) {
        return apiError(403, 'FORBIDDEN', 'Запрос отклонён: несовпадение Origin')
      }
    }
  }
  return null
}

export function mcpPrivateJson(body: unknown, status = 200, extraHeaders: Record<string, string> = {}) {
  return NextResponse.json(body, {
    status,
    headers: {
      'Cache-Control': 'private, no-store, max-age=0',
      Pragma: 'no-cache',
      ...extraHeaders,
    },
  })
}
