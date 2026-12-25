import { redirect } from 'next/navigation'
import { Suspense } from 'react'
import { connection } from 'next/server'
import McpOverviewClient from '@/components/admin/mcp/McpOverviewClient'
import { mapUpstreamErrorMessage } from '@/components/admin/mcp/helpers'
import { getMcpAdminSession } from '@/lib/mcp/adminAuth'
import { getMcpOverviewData } from '@/lib/mcp/ui-data'

async function McpOverviewContent({
  searchParams,
}: {
  searchParams: Promise<{ upstreamError?: string | string[] }>
}) {
  await connection()
  const session = await getMcpAdminSession()
  if (!session) redirect('/admin/login')
  const sp = await searchParams
  const rawUpstreamError = typeof sp.upstreamError === 'string' ? sp.upstreamError : undefined
  const data = await getMcpOverviewData()

  return (
    <McpOverviewClient
      initialIntegrations={data.integrations}
      initialClients={data.clients}
      initialGrants={data.grants}
      initialAudit={data.audit}
      initialSettings={data.settings}
      configStatus={data.configStatus}
      initialError={mapUpstreamErrorMessage(rawUpstreamError)}
    />
  )
}

export default function McpOverviewPage({
  searchParams,
}: {
  searchParams: Promise<{ upstreamError?: string | string[] }>
}) {
  return (
    <Suspense fallback={<div className="h-64 animate-pulse rounded-2xl border border-slate-200 bg-white" aria-label="Загрузка раздела MCP" />}>
      <McpOverviewContent searchParams={searchParams} />
    </Suspense>
  )
}
