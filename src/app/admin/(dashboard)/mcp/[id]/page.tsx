import Link from 'next/link'
import { redirect } from 'next/navigation'
import { Suspense } from 'react'
import { connection } from 'next/server'
import McpIntegrationDetail from '@/components/admin/mcp/McpIntegrationDetail'
import { mapUpstreamErrorMessage } from '@/components/admin/mcp/helpers'
import { getMcpAdminSession } from '@/lib/mcp/adminAuth'
import { getMcpIntegrationDetailData } from '@/lib/mcp/ui-data'

async function McpDetailContent({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>
  searchParams: Promise<{ upstream?: string | string[]; upstreamError?: string | string[] }>
}) {
  await connection()
  const session = await getMcpAdminSession()
  if (!session) redirect('/admin/login')
  const [{ id }, sp] = await Promise.all([params, searchParams])
  const data = await getMcpIntegrationDetailData(id)

  if (!data) {
    return (
      <div className="admin-card space-y-4 py-10 text-center">
        <h1 className="text-xl font-bold text-slate-950">Подключение не найдено</h1>
        <p className="text-sm text-slate-500">Возможно, оно было удалено или ссылка устарела.</p>
        <Link href="/admin/mcp" className="focus-ring inline-flex min-h-11 items-center justify-center rounded-xl bg-accent px-4 text-sm font-medium text-white hover:opacity-90">
          ← Вернуться ко всем MCP
        </Link>
      </div>
    )
  }

  const initialNotice = sp.upstream === 'connected' ? 'connected' : null
  const rawUpstreamError = typeof sp.upstreamError === 'string' ? sp.upstreamError : undefined

  return (
    <McpIntegrationDetail
      initialIntegration={data.integration}
      initialTools={data.tools}
      initialGrants={data.grants}
      oauthConfig={data.oauthConfig}
      initialNotice={initialNotice}
      initialError={mapUpstreamErrorMessage(rawUpstreamError)}
    />
  )
}

export default function McpDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>
  searchParams: Promise<{ upstream?: string | string[]; upstreamError?: string | string[] }>
}) {
  return (
    <Suspense fallback={<div className="h-64 animate-pulse rounded-2xl border border-slate-200 bg-white" aria-label="Загрузка подключения MCP" />}>
      <McpDetailContent params={params} searchParams={searchParams} />
    </Suspense>
  )
}
