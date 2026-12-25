import { NextResponse } from 'next/server'
import { safeConnection } from '@/lib/mcp/safeConnection'
import { safeLogErrorMeta } from '@/lib/mcp/crypto'
import { getAuthorizationServerMetadata } from '@/lib/mcp/oauth/metadata'


export async function GET() {
  try {
    await safeConnection()
  } catch {
    // Outside Next.js request scope (direct handler invocation in tests).
  }

  try {
    const metadata = await getAuthorizationServerMetadata()
    return NextResponse.json(metadata, {
      status: 200,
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
