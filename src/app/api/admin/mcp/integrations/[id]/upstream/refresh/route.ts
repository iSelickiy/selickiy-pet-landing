import { authorizeMcpAdmin, mcpPrivateJson } from '@/lib/mcp/adminAuth'
import { refreshUpstreamToken } from '@/lib/mcp/admin/upstream'
import { routeErrorResponse } from '@/lib/mcp/admin/http'
import { getValidUpstreamToken } from '@/lib/mcp/upstream/oauthClient'


export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const denied = await authorizeMcpAdmin(request, true)
  if (denied) return denied
  try {
    const { id } = await context.params
    return mcpPrivateJson(await refreshUpstreamToken(id, { getValidUpstreamToken }))
  } catch (error) {
    return routeErrorResponse(error)
  }
}
