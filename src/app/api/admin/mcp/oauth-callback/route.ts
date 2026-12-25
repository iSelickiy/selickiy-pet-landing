import { safeConnection } from '@/lib/mcp/safeConnection'
import { getMcpAdminSession } from '@/lib/mcp/adminAuth'
import { redirect302 } from '@/lib/mcp/admin/http'
import { getCanonicalIssuer } from '@/lib/mcp/config'
import { safeLogErrorMeta } from '@/lib/mcp/crypto'
import { completeUpstreamCallback } from '@/lib/mcp/upstream/oauthClient'


export async function GET(request: Request) {
  await safeConnection()
  let issuer: string
  try {
    issuer = getCanonicalIssuer()
  } catch {
    return redirect302('/admin/mcp?upstreamError=config_error')
  }

  const session = await getMcpAdminSession()
  if (!session) {
    const loginUrl = `${issuer}/admin/login?callbackUrl=${encodeURIComponent('/admin/mcp')}`
    return redirect302(loginUrl)
  }

  const params = new URL(request.url).searchParams
  const state = params.get('state') ?? ''
  const code = params.get('code')
  const oauthError = params.get('error')

  try {
    const result = await completeUpstreamCallback(state, code, oauthError, session.email)
    if (result.ok) {
      return redirect302(
        `${issuer}/admin/mcp/${encodeURIComponent(result.integrationId)}?upstream=connected`,
      )
    }

    const safeCode = /^[a-zA-Z0-9_.:-]{1,64}$/.test(result.code)
      ? result.code
      : 'upstream_oauth_error'
    if (result.integrationId) {
      return redirect302(
        `${issuer}/admin/mcp/${encodeURIComponent(result.integrationId)}?upstreamError=${encodeURIComponent(safeCode)}`,
      )
    }
    return redirect302(`${issuer}/admin/mcp?upstreamError=${encodeURIComponent(safeCode)}`)
  } catch (error) {
    console.error('mcp.admin.oauth_callback_failed', safeLogErrorMeta(error))
    return redirect302(`${issuer}/admin/mcp?upstreamError=internal_error`)
  }
}
