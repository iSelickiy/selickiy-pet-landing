import { safeConnection } from '@/lib/mcp/safeConnection'
import { authorizeMcpAdmin, mcpPrivateJson } from '@/lib/mcp/adminAuth'
import { createIntegration } from '@/lib/mcp/admin/integrations'
import { listIntegrationsDto } from '@/lib/mcp/admin/serializers'
import { readJsonBody, routeErrorResponse } from '@/lib/mcp/admin/http'


export async function GET(request: Request) {
  await safeConnection()
  const denied = await authorizeMcpAdmin(request, false)
  if (denied) return denied
  try {
    return mcpPrivateJson({ integrations: await listIntegrationsDto() })
  } catch (error) {
    return routeErrorResponse(error)
  }
}

export async function POST(request: Request) {
  const denied = await authorizeMcpAdmin(request, true)
  if (denied) return denied
  try {
    const body = await readJsonBody(request)
    const result = await createIntegration(body)
    return mcpPrivateJson(result, 201)
  } catch (error) {
    return routeErrorResponse(error)
  }
}
