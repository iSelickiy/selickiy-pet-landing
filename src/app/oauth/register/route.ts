import { handleRegisterRequest } from '@/lib/mcp/oauth/service'


export async function POST(request: Request): Promise<Response> {
  return handleRegisterRequest(request)
}
