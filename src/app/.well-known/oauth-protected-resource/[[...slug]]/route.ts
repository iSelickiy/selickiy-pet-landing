import { NextResponse } from 'next/server'
import { safeConnection } from '@/lib/mcp/safeConnection'
import { safeLogErrorMeta } from '@/lib/mcp/crypto'
import { getProtectedResourceMetadataForSlug } from '@/lib/mcp/oauth/metadata'


export async function GET(
  _request: Request,
  context?: { params: Promise<{ slug?: string[] }> },
) {
  try {
    await safeConnection()
  } catch {
    // Outside Next.js request scope (direct handler invocation in tests).
  }

  try {
    const resolvedParams = context?.params ? await context.params : undefined
    const result = await getProtectedResourceMetadataForSlug(resolvedParams?.slug)
    return NextResponse.json(result.body, {
      status: result.status,
      headers: { 'Cache-Control': 'no-store' },
    })
  } catch (error) {
    console.error('mcp.oauth.error', safeLogErrorMeta(error))
    return NextResponse.json(
      { error: 'server_error' },
      { status: 500, headers: { 'Cache-Control': 'no-store' } },
    )
  }
}
