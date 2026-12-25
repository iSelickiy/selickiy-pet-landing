import { apiError } from '@/lib/api'
import { authorizeMcpAdmin, getMcpAdminSession, mcpPrivateJson } from '@/lib/mcp/adminAuth'
import { createTestToken } from '@/lib/mcp/admin/testToken'
import { readJsonBody, routeErrorResponse } from '@/lib/mcp/admin/http'
import { mintTemporaryAccessToken } from '@/lib/mcp/oauth/tokens'


export async function POST(request: Request) {
  const denied = await authorizeMcpAdmin(request, true)
  if (denied) return denied
  try {
    const session = await getMcpAdminSession()
    if (!session) return apiError(401, 'UNAUTHORIZED', 'Требуется вход администратора')
    const body = await readJsonBody(request)
    return mcpPrivateJson(
      await createTestToken(session.email, body, { mintTemporaryAccessToken }),
    )
  } catch (error) {
    return routeErrorResponse(error)
  }
}
