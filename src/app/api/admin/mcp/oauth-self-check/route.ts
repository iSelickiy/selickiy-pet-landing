import { authorizeMcpAdmin, mcpPrivateJson } from '@/lib/mcp/adminAuth'
import { runMcpOAuthSelfCheck } from '@/lib/mcp/admin/selfCheck'
import { readJsonBody, routeErrorResponse } from '@/lib/mcp/admin/http'


export async function POST(request: Request) {
  const denied = await authorizeMcpAdmin(request, true)
  if (denied) return denied
  try {
    const body = await readJsonBody(request)
    return mcpPrivateJson(await runMcpOAuthSelfCheck(body))
  } catch (error) {
    return routeErrorResponse(error)
  }
}
