import { authorizeMcpAdmin, mcpPrivateJson } from '@/lib/mcp/adminAuth'
import { updateIntegrationTools } from '@/lib/mcp/admin/integrations'
import { readJsonBody, routeErrorResponse } from '@/lib/mcp/admin/http'


export async function PATCH(request: Request, context: { params: Promise<{ id: string }> }) {
  const denied = await authorizeMcpAdmin(request, true)
  if (denied) return denied
  try {
    const { id } = await context.params
    const body = await readJsonBody(request)
    return mcpPrivateJson(await updateIntegrationTools(id, body))
  } catch (error) {
    return routeErrorResponse(error)
  }
}
