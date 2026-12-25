'use client'

import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useCallback, useEffect, useRef, useState } from 'react'
import Button from '@/components/ui/Button'
import ConfirmDialog from '@/components/admin/ConfirmDialog'
import PageHeader from '@/components/admin/PageHeader'
import StatusMessage from '@/components/admin/StatusMessage'
import { getScopeLabel } from '@/lib/mcp/scopes'
import type { McpIntegrationDto, McpToolDto } from '@/lib/mcp/types'
import { apiFetch, getErrorMessage } from './api'
import Badge from './Badge'
import {
  computeToolUpdates,
  filterActiveGrantsList,
  formatDateMsk,
  mergeIntegrationDto,
  normalizeGrantDto,
  normalizeToolDto,
  reapplyLocalToolEdits,
} from './helpers'
import IntegrationConnectSection from './IntegrationConnectSection'
import IntegrationOAuthSection from './IntegrationOAuthSection'
import IntegrationToolsSection from './IntegrationToolsSection'
import type { PublicOAuthConfig, SafeGrantDto } from './types'

const secondaryLinkClass = 'focus-ring inline-flex min-h-11 items-center justify-center gap-2 rounded-xl border border-gray-300 bg-white px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50'
const chipClass = 'focus-ring inline-flex min-h-11 items-center gap-1.5 rounded-full border border-slate-200 bg-white px-4 text-xs font-medium text-slate-700 hover:border-blue-300 hover:text-blue-700 sm:text-sm'

type PendingConfirm = {
  title: string
  description: string
  confirmLabel?: string
  action: () => Promise<void>
}

type GlobalNotice = { text: string; tone: 'success' | 'error' }

export default function McpIntegrationDetail({
  initialIntegration,
  initialTools,
  initialGrants,
  oauthConfig,
  initialNotice,
  initialError,
}: {
  initialIntegration: McpIntegrationDto
  initialTools: McpToolDto[]
  initialGrants: SafeGrantDto[]
  oauthConfig: PublicOAuthConfig
  initialNotice?: string | null
  initialError?: string | null
}) {
  const router = useRouter()
  const [integration, setIntegration] = useState(initialIntegration)
  const [toolsState, setToolsState] = useState<{ tools: McpToolDto[]; savedTools: McpToolDto[] }>(() => {
    const normalized = initialTools.map(normalizeToolDto)
    return { tools: normalized, savedTools: normalized }
  })
  const { tools, savedTools } = toolsState
  const [grants, setGrants] = useState<SafeGrantDto[]>(() => filterActiveGrantsList(initialGrants, Date.now()))

  const [toggleBusy, setToggleBusy] = useState(false)
  const [headerNotice, setHeaderNotice] = useState<GlobalNotice | null>(null)
  const [showInitialNotice, setShowInitialNotice] = useState(Boolean(initialNotice))
  const [showInitialError, setShowInitialError] = useState(Boolean(initialError))
  const [initialSyncState, setInitialSyncState] = useState<{ status: 'idle' | 'syncing' | 'done' | 'error'; message?: string }>({
    status: initialNotice ? 'syncing' : 'idle',
  })
  const initialAutoSyncRef = useRef(false)

  const [confirmState, setConfirmState] = useState<PendingConfirm | null>(null)
  const [confirmError, setConfirmError] = useState<string | null>(null)
  const [confirmBusy, setConfirmBusy] = useState(false)
  const [deletingBusy, setDeletingBusy] = useState(false)

  const toolsDirty = computeToolUpdates(tools, savedTools).length > 0

  const refreshDetail = useCallback(async () => {
    try {
      const data = await apiFetch<{ integration: McpIntegrationDto; tools?: unknown[]; grants?: unknown[] }>(
        `/api/admin/mcp/integrations/${encodeURIComponent(integration.id)}`,
        { fallbackMessage: 'Не удалось обновить данные подключения' },
      )
      const nextTools = Array.isArray(data.tools) ? data.tools.map(normalizeToolDto) : null
      const counts = nextTools
        ? { toolsCount: nextTools.length, enabledToolsCount: nextTools.filter((t) => t.enabled).length }
        : undefined
      setIntegration((prev) => mergeIntegrationDto(prev, data.integration, counts))
      if (nextTools) {
        setToolsState((current) => {
          const merged = reapplyLocalToolEdits(nextTools, current.tools, current.savedTools)
          return { tools: merged.mergedTools, savedTools: nextTools }
        })
      }
      if (Array.isArray(data.grants)) {
        setGrants(filterActiveGrantsList(data.grants.map((g) => normalizeGrantDto(g, data.integration.name)), Date.now()))
      }
    } catch {
      // Фоновое обновление мягкое: ошибки показываются в вызвавших его действиях
    }
  }, [integration.id])

  const syncTools = useCallback(async (): Promise<{ ok: boolean; message: string }> => {
    try {
      const data = await apiFetch<{ tools: unknown[]; total?: number; enabled?: number }>(
        `/api/admin/mcp/integrations/${encodeURIComponent(integration.id)}/tools/sync`,
        { method: 'POST', body: {}, fallbackMessage: 'Не удалось синхронизировать список ручек' },
      )
      const nextTools = (Array.isArray(data.tools) ? data.tools : []).map(normalizeToolDto)
      setToolsState((current) => {
        const merged = reapplyLocalToolEdits(nextTools, current.tools, current.savedTools)
        return { tools: merged.mergedTools, savedTools: nextTools }
      })
      const nowIso = new Date().toISOString()
      const totalCount = typeof data.total === 'number' ? data.total : nextTools.length
      const enabledCount = typeof data.enabled === 'number' ? data.enabled : nextTools.filter((t) => t.enabled).length
      setIntegration((prev) => ({
        ...prev,
        lastSyncedAt: nowIso,
        lastCheckedAt: nowIso,
        credentialStatus: 'active',
        lastErrorCode: null,
        toolsCount: totalCount,
        enabledToolsCount: enabledCount,
      }))
      return {
        ok: true,
        message: `Список ручек синхронизирован: получено ${totalCount}, включено ${enabledCount}.`,
      }
    } catch (caught) {
      void refreshDetail()
      return { ok: false, message: getErrorMessage(caught, 'Не удалось синхронизировать список ручек') }
    }
  }, [integration.id, refreshDetail])

  useEffect(() => {
    if (!initialNotice || initialAutoSyncRef.current) return
    initialAutoSyncRef.current = true
    window.history.replaceState(null, '', `/admin/mcp/${encodeURIComponent(integration.id)}`)

    const runAutoSync = async () => {
      const result = await syncTools()
      await refreshDetail()
      setInitialSyncState({ status: result.ok ? 'done' : 'error', message: result.message })
    }
    void runAutoSync()
  }, [initialNotice, integration.id, syncTools, refreshDetail])

  const saveTools = async (): Promise<{ ok: boolean; message?: string }> => {
    const updates = computeToolUpdates(tools, savedTools)
    if (updates.length === 0) return { ok: true }
    try {
      const data = await apiFetch<{ tools: unknown[] }>(
        `/api/admin/mcp/integrations/${encodeURIComponent(integration.id)}/tools`,
        {
          method: 'PATCH',
          body: { updates },
          fallbackMessage: 'Не удалось сохранить изменения в ручках',
        },
      )
      const nextTools = (Array.isArray(data.tools) ? data.tools : tools).map(normalizeToolDto)
      setToolsState({ tools: nextTools, savedTools: nextTools })
      setIntegration((prev) => ({
        ...prev,
        toolsCount: nextTools.length,
        enabledToolsCount: nextTools.filter((t) => t.enabled).length,
      }))
      return { ok: true }
    } catch (caught) {
      return { ok: false, message: getErrorMessage(caught, 'Не удалось сохранить изменения в ручках') }
    }
  }

  const toggleEnabled = async () => {
    const previous = integration
    const nextEnabled = !integration.enabled
    setToggleBusy(true)
    setHeaderNotice(null)
    setIntegration((prev) => ({ ...prev, enabled: nextEnabled }))
    try {
      const data = await apiFetch<{ integration: McpIntegrationDto }>(`/api/admin/mcp/integrations/${encodeURIComponent(integration.id)}`, {
        method: 'PATCH',
        body: { enabled: nextEnabled },
        fallbackMessage: 'Не удалось изменить состояние прокси',
      })
      setIntegration((prev) => mergeIntegrationDto(prev, data.integration))
    } catch (caught) {
      setIntegration(previous)
      setHeaderNotice({ text: getErrorMessage(caught, 'Не удалось изменить состояние прокси'), tone: 'error' })
    } finally {
      setToggleBusy(false)
    }
  }

  const openConfirm = (next: PendingConfirm) => {
    setConfirmError(null)
    setConfirmState(next)
  }

  const runConfirm = async () => {
    if (!confirmState) return
    setConfirmBusy(true)
    setConfirmError(null)
    try {
      await confirmState.action()
      setConfirmState(null)
      setConfirmError(null)
    } catch (caught) {
      setConfirmError(getErrorMessage(caught, 'Операция не выполнена — проверьте соединение'))
    } finally {
      setConfirmBusy(false)
    }
  }

  const requestRevokeGrant = (grant: SafeGrantDto) => {
    openConfirm({
      title: `Отозвать доступ клиента «${grant.clientName}»?`,
      description: `Клиент сразу потеряет доступ к «${integration.name}». Для повторной работы потребуется заново пройти OAuth.`,
      confirmLabel: 'Отозвать',
      action: async () => {
        await apiFetch(`/api/admin/mcp/grants/${encodeURIComponent(grant.id)}/revoke`, {
          method: 'POST',
          body: {},
          fallbackMessage: 'Не удалось отозвать доступ',
        })
        setGrants((current) => current.filter((g) => g.id !== grant.id))
        setHeaderNotice({ text: `Доступ клиента «${grant.clientName}» к этому MCP отозван.`, tone: 'success' })
      },
    })
  }

  const requestRevokeAllForIntegration = () => {
    openConfirm({
      title: `Отозвать все доступы к «${integration.name}»?`,
      description: 'Все клиенты (включая ChatGPT), подключённые к этому MCP, сразу потеряют к нему доступ. Доступы к другим вашим MCP не изменятся.',
      confirmLabel: 'Отозвать все доступы',
      action: async () => {
        const data = await apiFetch<{ revokedCount: number }>(
          `/api/admin/mcp/integrations/${encodeURIComponent(integration.id)}/revoke-grants`,
          { method: 'POST', body: {}, fallbackMessage: 'Не удалось отозвать доступы' },
        )
        setGrants([])
        setHeaderNotice({ text: `Отозвано доступов к этому MCP: ${data.revokedCount ?? 0}.`, tone: 'success' })
      },
    })
  }

  const requestDeleteIntegration = () => {
    openConfirm({
      title: `Удалить подключение «${integration.name}»?`,
      description: `Подключение со slug «${integration.slug}», все его ручки, выданные доступы клиентов и сохранённые токены будут удалены с сервера без возможности восстановления. Ссылка ${integration.mcpUrl} перестанет работать.`,
      confirmLabel: 'Удалить подключение',
      action: async () => {
        setDeletingBusy(true)
        try {
          await apiFetch(`/api/admin/mcp/integrations/${encodeURIComponent(integration.id)}`, {
            method: 'DELETE',
            fallbackMessage: 'Не удалось удалить подключение',
          })
          router.push('/admin/mcp')
          router.refresh()
        } finally {
          setDeletingBusy(false)
        }
      },
    })
  }

  const retryInitialSync = async () => {
    setInitialSyncState({ status: 'syncing' })
    const result = await syncTools()
    await refreshDetail()
    setInitialSyncState({ status: result.ok ? 'done' : 'error', message: result.message })
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title={integration.name}
        description={integration.upstreamUrl}
        action={
          <div className="flex flex-wrap gap-2">
            <Link href="/admin/mcp" className={`${secondaryLinkClass} shrink-0 whitespace-nowrap`}>← Все MCP</Link>
            <Button type="button" variant={integration.enabled ? 'secondary' : 'primary'} className="shrink-0 whitespace-nowrap" onClick={() => void toggleEnabled()} disabled={toggleBusy} aria-pressed={integration.enabled}>
              {toggleBusy ? 'Сохраняем…' : integration.enabled ? 'Прокси включён' : 'Прокси выключен'}
            </Button>
          </div>
        }
      />

      <nav aria-label="Этапы настройки MCP" className="flex flex-wrap items-center gap-2">
        <a href="#oauth" className={chipClass}>1. OAuth и токен</a>
        <span aria-hidden="true" className="hidden text-slate-300 sm:inline">→</span>
        <a href="#tools" className={chipClass}>2. Ручки</a>
        <span aria-hidden="true" className="hidden text-slate-300 sm:inline">→</span>
        <a href="#connect" className={chipClass}>3. Ссылка для ChatGPT</a>
        <a href="#grants" className={`${chipClass} sm:ml-auto`}>Доступы клиентов</a>
      </nav>

      {headerNotice && (headerNotice.tone === 'error'
        ? (
          <div className="space-y-2">
            <StatusMessage message={headerNotice.text} tone="error" />
            <Button type="button" variant="secondary" size="sm" className="shrink-0" onClick={() => setHeaderNotice(null)}>Скрыть</Button>
          </div>
        )
        : (
          <div role="status" className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-emerald-200 bg-emerald-50 p-4 text-sm text-emerald-800">
            <p>{headerNotice.text}</p>
            <Button type="button" variant="secondary" size="sm" className="shrink-0" onClick={() => setHeaderNotice(null)}>Скрыть</Button>
          </div>
        ))}

      {showInitialNotice && initialNotice && (
        <div role="status" aria-live="polite" className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-emerald-200 bg-emerald-50 p-4 text-sm text-emerald-900">
          <div className="min-w-0 space-y-1">
            <p className="font-semibold">Вход через OAuth выполнен успешно! Токен проверен и сохранён.</p>
            {initialSyncState.status === 'syncing' && (
              <p className="text-xs font-medium text-emerald-800">Проверяем список ручек…</p>
            )}
            {initialSyncState.status === 'done' && (
              <p className="text-xs text-emerald-800">Готово: ручки загружены, смотрите раздел 2 ниже.</p>
            )}
            {initialSyncState.status === 'error' && (
              <p className="text-xs text-red-700">Не удалось автоматически обновить список ручек: {initialSyncState.message} Нажмите «Повторить загрузку ручек» или «Синхронизировать список» в разделе 2.</p>
            )}
          </div>
          <div className="flex flex-wrap gap-2">
            {initialSyncState.status !== 'syncing' && (
              <Button type="button" variant="primary" size="sm" onClick={() => void retryInitialSync()}>
                {initialSyncState.status === 'error' ? 'Повторить загрузку ручек' : 'Обновить список ручек'}
              </Button>
            )}
            <Button type="button" variant="secondary" size="sm" onClick={() => setShowInitialNotice(false)}>Скрыть</Button>
          </div>
        </div>
      )}

      {showInitialError && initialError && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-red-200 bg-red-50 p-4 text-sm text-red-800">
          <p className="max-w-3xl leading-6">{initialError}</p>
          <Button type="button" variant="secondary" size="sm" className="shrink-0" onClick={() => setShowInitialError(false)}>Скрыть</Button>
        </div>
      )}

      {integration.credentialStatus === 'reauth_required' && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-red-200 bg-red-50 p-4 text-sm text-red-800">
          <p className="font-medium">Внешний сервис отклонил токен — переподключите токен ниже</p>
          <a href="#oauth" className="focus-ring inline-flex min-h-11 items-center rounded-xl border border-red-200 bg-white px-3 text-xs font-semibold text-red-700 hover:bg-red-100">Перейти к переподключению</a>
        </div>
      )}

      {!integration.enabled && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-200 bg-slate-100 p-4 text-sm text-slate-700">
          <p>Прокси сейчас выключен. Инструменты не выдаются клиентам, пока вы не включите переключатель.</p>
          <Button type="button" variant="primary" size="sm" className="shrink-0 whitespace-nowrap" onClick={() => void toggleEnabled()} disabled={toggleBusy}>Включить прокси</Button>
        </div>
      )}

      <IntegrationOAuthSection
        integration={integration}
        onIntegrationChange={(next) => setIntegration((prev) => mergeIntegrationDto(prev, next))}
        onRefreshDetail={refreshDetail}
        onAutoSyncTools={syncTools}
      />

      <IntegrationToolsSection
        integrationId={integration.id}
        tools={tools}
        savedTools={savedTools}
        dirty={toolsDirty}
        onChangeTools={(nextTools) => setToolsState((prev) => ({ ...prev, tools: nextTools }))}
        onSaveTools={saveTools}
        onSyncTools={syncTools}
      />

      <IntegrationConnectSection integration={integration} oauthConfig={oauthConfig} />

      <section id="grants" className="admin-card scroll-mt-6 space-y-4" aria-labelledby="detail-grants-title">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 id="detail-grants-title" className="admin-card-title">Доступы клиентов к этому MCP</h2>
            <p className="admin-card-description">Какие внешние приложения сейчас имеют токены доступа именно к «{integration.name}».</p>
          </div>
          {grants.length > 0 && (
            <Button type="button" variant="secondary" className="border-red-200 text-red-700 hover:bg-red-50" onClick={requestRevokeAllForIntegration}>
              Отозвать все доступы к этому MCP
            </Button>
          )}
        </div>

        {grants.length === 0 ? (
          <p className="rounded-xl bg-slate-50 p-4 text-sm text-slate-500">К этому MCP пока никто не подключён через OAuth. Ссылка выше готова — добавьте её в ChatGPT.</p>
        ) : (
          <ul className="divide-y divide-slate-100">
            {grants.map((grant) => (
              <li key={grant.id} className="flex flex-col justify-between gap-3 py-3 first:pt-0 last:pb-0 sm:flex-row sm:items-center">
                <div className="min-w-0 space-y-1.5">
                  <p className="break-all font-medium text-slate-900">{grant.clientName}</p>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {grant.scopes.map((scope) => <Badge key={scope} tone={scope === 'mcp:write' ? 'amber' : 'blue'}>{getScopeLabel(scope)}</Badge>)}
                  </div>
                  <p className="text-xs text-slate-500">
                    Выдан: {formatDateMsk(grant.createdAt)} МСК · Последнее использование: {grant.lastUsedAt ? `${formatDateMsk(grant.lastUsedAt)} МСК` : 'ещё не использовался'}
                  </p>
                </div>
                <Button type="button" variant="secondary" className="shrink-0 border-red-200 text-red-700 hover:bg-red-50" onClick={() => requestRevokeGrant(grant)}>
                  Отозвать
                </Button>
              </li>
            ))}
          </ul>
        )}

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-4">
          <p className="max-w-xl text-xs leading-5 text-slate-500">Удаление подключения стирает его токены и доступы на нашем сервере. Выданное разрешение в самом внешнем сервисе при этом не отзывается — его можно отозвать в настройках доступа у провайдера.</p>
          <Button type="button" variant="secondary" className="border-red-200 text-red-700 hover:bg-red-50" onClick={requestDeleteIntegration} disabled={deletingBusy}>
            Удалить подключение
          </Button>
        </div>
      </section>

      <ConfirmDialog
        open={Boolean(confirmState)}
        title={confirmState?.title ?? ''}
        description={confirmState?.description ?? ''}
        confirmLabel={confirmState?.confirmLabel ?? 'Подтвердить'}
        busy={confirmBusy}
        error={confirmError}
        onClose={() => { if (!confirmBusy) { setConfirmState(null); setConfirmError(null) } }}
        onConfirm={() => void runConfirm()}
      />
    </div>
  )
}
