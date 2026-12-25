import { safeConnection } from '@/lib/mcp/safeConnection'
import { authorizeMcpAdmin, mcpPrivateJson } from '@/lib/mcp/adminAuth'
import { listGrants } from '@/lib/mcp/admin/grants'
import { routeErrorResponse } from '@/lib/mcp/admin/http'


export async function GET(request: Request) {
  await safeConnection()
  const denied = await authorizeMcpAdmin(request, false)
  if (denied) return denied
  try {
    return mcpPrivateJson(await listGrants())
  } catch (error) {
    return routeErrorResponse(error)
  }
}
