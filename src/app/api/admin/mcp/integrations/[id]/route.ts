import { safeConnection } from '@/lib/mcp/safeConnection'
import { authorizeMcpAdmin, mcpPrivateJson } from '@/lib/mcp/adminAuth'
import {
  deleteIntegration,
  getIntegrationDetails,
  updateIntegration,
} from '@/lib/mcp/admin/integrations'
import { readJsonBody, routeErrorResponse } from '@/lib/mcp/admin/http'


export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  await safeConnection()
  const denied = await authorizeMcpAdmin(request, false)
  if (denied) return denied
  try {
    const { id } = await context.params
    return mcpPrivateJson(await getIntegrationDetails(id))
  } catch (error) {
    return routeErrorResponse(error)
  }
}

export async function PATCH(request: Request, context: { params: Promise<{ id: string }> }) {
  const denied = await authorizeMcpAdmin(request, true)
  if (denied) return denied
  try {
    const { id } = await context.params
    const body = await readJsonBody(request)
    return mcpPrivateJson(await updateIntegration(id, body))
  } catch (error) {
    return routeErrorResponse(error)
  }
}

export async function DELETE(request: Request, context: { params: Promise<{ id: string }> }) {
  const denied = await authorizeMcpAdmin(request, true)
  if (denied) return denied
  try {
    const { id } = await context.params
    return mcpPrivateJson(await deleteIntegration(id))
  } catch (error) {
    return routeErrorResponse(error)
  }
}
