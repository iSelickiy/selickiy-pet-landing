import { apiError } from '@/lib/api'
import { authorizeMcpAdmin, getMcpAdminSession, mcpPrivateJson } from '@/lib/mcp/adminAuth'
import { completeUpstreamCode } from '@/lib/mcp/admin/upstream'
import { readJsonBody, routeErrorResponse } from '@/lib/mcp/admin/http'
import { completeUpstreamManualCode } from '@/lib/mcp/upstream/oauthClient'


export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const denied = await authorizeMcpAdmin(request, true)
  if (denied) return denied
  try {
    const session = await getMcpAdminSession()
    if (!session) return apiError(401, 'UNAUTHORIZED', 'Требуется вход администратора')
    const { id } = await context.params
    const body = await readJsonBody(request)
    return mcpPrivateJson(
      await completeUpstreamCode(id, session.email, body, { completeUpstreamManualCode }),
    )
  } catch (error) {
    return routeErrorResponse(error)
  }
}
