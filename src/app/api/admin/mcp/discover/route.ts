import { authorizeMcpAdmin, mcpPrivateJson } from '@/lib/mcp/adminAuth'
import { discoverUpstreamOAuth } from '@/lib/mcp/admin/discover'
import { readJsonBody, routeErrorResponse } from '@/lib/mcp/admin/http'


export async function POST(request: Request) {
  const denied = await authorizeMcpAdmin(request, true)
  if (denied) return denied
  try {
    const body = await readJsonBody(request)
    return mcpPrivateJson(await discoverUpstreamOAuth(body))
  } catch (error) {
    return routeErrorResponse(error)
  }
}
