import { handleRevokeRequest } from '@/lib/mcp/oauth/service'


export async function POST(request: Request): Promise<Response> {
  return handleRevokeRequest(request)
}
