import { authorizeMcpAdmin, mcpPrivateJson } from '@/lib/mcp/adminAuth'
import { testCallIntegrationTool } from '@/lib/mcp/admin/tools'
import { readJsonBody, routeErrorResponse } from '@/lib/mcp/admin/http'
import { getValidUpstreamToken } from '@/lib/mcp/upstream/oauthClient'
import { testCallTool } from '@/lib/mcp/upstream/proxy/handler'


export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const denied = await authorizeMcpAdmin(request, true)
  if (denied) return denied
  try {
    const { id } = await context.params
    const body = await readJsonBody(request, 256 * 1024)
    const result = await testCallIntegrationTool(
      id,
      body,
      { getValidUpstreamToken, testCallTool },
    )
    return mcpPrivateJson(result)
  } catch (error) {
    return routeErrorResponse(error)
  }
}
