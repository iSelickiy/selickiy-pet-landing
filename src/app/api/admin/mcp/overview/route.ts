import { safeConnection } from '@/lib/mcp/safeConnection'
import { authorizeMcpAdmin, mcpPrivateJson } from '@/lib/mcp/adminAuth'
import { getMcpAdminOverview } from '@/lib/mcp/admin/overview'
import { routeErrorResponse } from '@/lib/mcp/admin/http'


export async function GET(request: Request) {
  await safeConnection()
  const denied = await authorizeMcpAdmin(request, false)
  if (denied) return denied
  try {
    return mcpPrivateJson(await getMcpAdminOverview())
  } catch (error) {
    return routeErrorResponse(error)
  }
}
