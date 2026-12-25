import { redirect } from 'next/navigation'
import { Suspense } from 'react'
import { connection } from 'next/server'
import McpNewClient from '@/components/admin/mcp/McpNewClient'
import { getMcpAdminSession } from '@/lib/mcp/adminAuth'
import { getUpstreamCallbackUrl } from '@/lib/mcp/config'

function getCallbackUrlSafe(): string {
  try {
    return getUpstreamCallbackUrl()
  } catch {
    return ''
  }
}

async function McpNewContent() {
  await connection()
  const session = await getMcpAdminSession()
  if (!session) redirect('/admin/login')
  const callbackUrl = getCallbackUrlSafe()
  return <McpNewClient callbackUrl={callbackUrl} />
}

export default function McpNewPage() {
  return (
    <Suspense fallback={<div className="h-64 animate-pulse rounded-2xl border border-slate-200 bg-white" aria-label="Загрузка формы добавления MCP" />}>
      <McpNewContent />
    </Suspense>
  )
}
