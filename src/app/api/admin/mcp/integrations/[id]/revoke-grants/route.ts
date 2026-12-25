import { authorizeMcpAdmin, mcpPrivateJson } from '@/lib/mcp/adminAuth'
import { revokeIntegrationGrants } from '@/lib/mcp/admin/grants'
import { routeErrorResponse } from '@/lib/mcp/admin/http'


export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const denied = await authorizeMcpAdmin(request, true)
  if (denied) return denied
  try {
    const { id } = await context.params
    return mcpPrivateJson(await revokeIntegrationGrants(id))
  } catch (error) {
    return routeErrorResponse(error)
  }
}
