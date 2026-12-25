import { authorizeMcpAdmin, mcpPrivateJson } from '@/lib/mcp/adminAuth'
import { syncToolsForIntegration } from '@/lib/mcp/admin/tools'
import { routeErrorResponse } from '@/lib/mcp/admin/http'
import { getValidUpstreamToken } from '@/lib/mcp/upstream/oauthClient'
import { syncIntegrationTools } from '@/lib/mcp/upstream/proxy/syncTools'


export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const denied = await authorizeMcpAdmin(request, true)
  if (denied) return denied
  try {
    const { id } = await context.params
    return mcpPrivateJson(
      await syncToolsForIntegration(id, { getValidUpstreamToken, syncIntegrationTools }),
    )
  } catch (error) {
    return routeErrorResponse(error)
  }
}
