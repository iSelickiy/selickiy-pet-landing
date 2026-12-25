import { safeConnection } from '@/lib/mcp/safeConnection'
import { authorizeMcpAdmin, mcpPrivateJson } from '@/lib/mcp/adminAuth'
import { createClient, listClients } from '@/lib/mcp/admin/clients'
import { readJsonBody, routeErrorResponse } from '@/lib/mcp/admin/http'


export async function GET(request: Request) {
  await safeConnection()
  const denied = await authorizeMcpAdmin(request, false)
  if (denied) return denied
  try {
    return mcpPrivateJson(await listClients())
  } catch (error) {
    return routeErrorResponse(error)
  }
}

export async function POST(request: Request) {
  const denied = await authorizeMcpAdmin(request, true)
  if (denied) return denied
  try {
    const body = await readJsonBody(request)
    return mcpPrivateJson(await createClient(body), 201)
  } catch (error) {
    return routeErrorResponse(error)
  }
}
