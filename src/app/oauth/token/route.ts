import { handleTokenRequest } from '@/lib/mcp/oauth/service'


export async function POST(request: Request): Promise<Response> {
  return handleTokenRequest(request)
}
