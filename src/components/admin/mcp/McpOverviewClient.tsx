'use client'

import Link from 'next/link'
import { useRef, useState } from 'react'
import {
  CheckCircle,
  Eye,
  EyeSlash,
  PlugsConnected,
  ShieldCheck,
  XCircle,
} from '@phosphor-icons/react'
import Button from '@/components/ui/Button'
import Input from '@/components/ui/Input'
import ConfirmDialog from '@/components/admin/ConfirmDialog'
import PageHeader from '@/components/admin/PageHeader'
import StatusMessage from '@/components/admin/StatusMessage'
import type { McpOAuthSettings } from '@/lib/mcp/config'
import { getScopeLabel } from '@/lib/mcp/scopes'
import type { McpIntegrationDto } from '@/lib/mcp/types'
import { apiFetch, getErrorMessage } from './api'
import Badge from './Badge'
import CopyButton from './CopyButton'
import {
  filterActiveGrantsList,
  formatDateMsk,
  getAuditEventLabel,
  getAuditOutcomeBadge,
  getIntegrationAccountLabel,
  getIntegrationBadges,
  normalizeClientDto,
  parseRedirectUrisLines,
} from './helpers'
import type {
  OneTimeSecretInfo,
  SafeAuditEventDto,
  SafeClientDto,
  SafeGrantDto,
  SelfCheckResult,
} from './types'

const primaryLinkClass = 'focus-ring inline-flex min-h-11 items-center justify-center gap-2 rounded-xl bg-accent px-4 py-2 text-sm font-medium text-white hover:opacity-90'

type Notice = { text: string; tone: 'success' | 'error' | 'info' }

type PendingConfirm = {
  title: string
  description: string
  confirmLabel?: string
  action: () => Promise<void>
}

type OverviewProps = {
  initialIntegrations: McpIntegrationDto[]
  initialClients: SafeClientDto[]
  initialGrants: SafeGrantDto[]
  initialAudit: SafeAuditEventDto[]
  initialSettings: McpOAuthSettings
  configStatus: { ok: boolean; issuer?: string; error?: string }
  initialError?: string | null
}

function IntegrationSummaryCard({
  integration,
  onIntegrationUpdate,
}: {
  integration: McpIntegrationDto
  onIntegrationUpdate: (next: McpIntegrationDto) => void
}) {
  const [toggleBusy, setToggleBusy] = useState(false)
  const [checkBusy, setCheckBusy] = useState(false)
  const [notice, setNotice] = useState<Notice | null>(null)
  const badges = getIntegrationBadges(integration)

  const toggleEnabled = async () => {
    const previous = integration
    const nextEnabled = !integration.enabled
    setToggleBusy(true)
    setNotice(null)
    onIntegrationUpdate({ ...integration, enabled: nextEnabled })
    try {
      const data = await apiFetch<{ integration: McpIntegrationDto }>(`/api/admin/mcp/integrations/${encodeURIComponent(integration.id)}`, {
        method: 'PATCH',
        body: { enabled: nextEnabled },
        fallbackMessage: 'Не удалось изменить статус прокси',
      })
      onIntegrationUpdate({ ...data.integration, toolsCount: previous.toolsCount, enabledToolsCount: previous.enabledToolsCount })
    } catch (caught) {
      onIntegrationUpdate(previous)
      setNotice({ text: getErrorMessage(caught, 'Не удалось изменить статус прокси'), tone: 'error' })
    } finally {
      setToggleBusy(false)
    }
  }

  const checkConnection = async () => {
    setCheckBusy(true)
    setNotice(null)
    try {
      const data = await apiFetch<{
        integration: McpIntegrationDto
        sync: { ok: boolean; message?: string; total?: number; enabled?: number }
      }>(`/api/admin/mcp/integrations/${encodeURIComponent(integration.id)}/upstream/check`, {
        method: 'POST',
        body: {},
        fallbackMessage: 'Не удалось проверить связь',
      })
      onIntegrationUpdate({
        ...data.integration,
        toolsCount: typeof data.sync.total === 'number' ? data.sync.total : data.integration.toolsCount,
        enabledToolsCount: typeof data.sync.enabled === 'number' ? data.sync.enabled : data.integration.enabledToolsCount,
      })
      if (data.sync.ok) {
        const detail = data.sync.message || `Загружено ручек: ${data.sync.total ?? 0}, включено: ${data.sync.enabled ?? 0}.`
        setNotice({ text: `Связь успешна: ${detail}`, tone: 'success' })
      } else {
        setNotice({ text: data.sync.message || 'Связь с внешним сервисом не установлена — проверьте токен.', tone: 'error' })
      }
    } catch (caught) {
      setNotice({ text: getErrorMessage(caught, 'Не удалось проверить связь'), tone: 'error' })
    } finally {
      setCheckBusy(false)
    }
  }

  return (
    <article className="admin-card space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="break-all text-base font-semibold text-slate-950">{integration.name}</h3>
            <Badge tone={badges.proxy.tone}>{badges.proxy.label}</Badge>
            <Badge tone={badges.token.tone}>{badges.token.label}</Badge>
          </div>
          <p className="mt-1 break-all text-xs text-slate-500">{integration.upstreamUrl}</p>
        </div>
      </div>

      <div className="flex flex-col gap-2 rounded-xl bg-slate-50 p-3 sm:flex-row sm:items-center sm:justify-between">
        <code className="break-all font-mono text-xs text-slate-800 sm:text-sm">{integration.mcpUrl}</code>
        <CopyButton text={integration.mcpUrl} className="shrink-0" />
      </div>

      {integration.upstreamAuthScheme !== 'None' && !integration.hasAccessToken && (
        <div role="alert" className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2.5 text-xs leading-5 text-amber-900">
          <p className="font-semibold">Токен сервиса не подключён — ссылка для ChatGPT пока не отдаст данные.</p>
          <p className="mt-0.5">
            Нажмите «Настроить и ручки» и подключите токен в блоке «1. Авторизация во внешнем сервисе» (авторизация ChatGPT на этом сайте не подключает сам сервис).
          </p>
        </div>
      )}

      <dl className="grid gap-2 text-xs text-slate-600 sm:grid-cols-3">
        <div>
          <dt className="text-slate-500">Аккаунт сервиса</dt>
          <dd className="mt-0.5 break-all font-medium text-slate-700">{getIntegrationAccountLabel(integration)}</dd>
        </div>
        <div>
          <dt className="text-slate-500">Ручки</dt>
          <dd className="mt-0.5 font-medium text-slate-700">Ручек включено: {integration.enabledToolsCount ?? 0} из {integration.toolsCount ?? 0}</dd>
        </div>
        <div>
          <dt className="text-slate-500">Срок access-токена</dt>
          <dd className="mt-0.5 font-medium text-slate-700">
            {integration.tokenExpiresAt ? `${formatDateMsk(integration.tokenExpiresAt)} МСК` : integration.hasAccessToken ? 'Не задан провайдером' : 'Токен не подключён'}
          </dd>
        </div>
      </dl>

      {notice && (
        notice.tone === 'info'
          ? <p className="text-sm text-slate-600">{notice.text}</p>
          : <StatusMessage message={notice.text} tone={notice.tone} />
      )}

      <div className="flex flex-wrap gap-2 border-t border-slate-100 pt-3">
        <Button type="button" variant={integration.enabled ? 'secondary' : 'primary'} onClick={() => void toggleEnabled()} disabled={toggleBusy}>
          {toggleBusy ? 'Сохраняем…' : integration.enabled ? 'Выключить прокси' : 'Включить прокси'}
        </Button>
        <Link href={`/admin/mcp/${encodeURIComponent(integration.id)}`} className={primaryLinkClass}>
          Настроить и ручки
        </Link>
        <Button type="button" variant="secondary" onClick={() => void checkConnection()} disabled={checkBusy}>
          {checkBusy ? 'Проверяем…' : 'Проверить связь'}
        </Button>
      </div>
    </article>
  )
}

export default function McpOverviewClient({
  initialIntegrations,
  initialClients,
  initialGrants,
  initialAudit,
  initialSettings,
  configStatus,
  initialError,
}: OverviewProps) {
  const [integrations, setIntegrations] = useState(initialIntegrations)
  const [clients, setClients] = useState(initialClients)
  const [grants, setGrants] = useState(() => filterActiveGrantsList(initialGrants, Date.now()))
  const [audit, setAudit] = useState(initialAudit)
  const [settings, setSettings] = useState(initialSettings)

  const [status, setStatus] = useState<Notice | null>(null)
  const [dismissedInitialError, setDismissedInitialError] = useState(false)
  const [selfCheckBusy, setSelfCheckBusy] = useState(false)
  const [selfCheckResult, setSelfCheckResult] = useState<SelfCheckResult | null>(null)

  const [clientBusy, setClientBusy] = useState<string | null>(null)
  const [confirmState, setConfirmState] = useState<PendingConfirm | null>(null)
  const [confirmError, setConfirmError] = useState<string | null>(null)
  const [confirmBusy, setConfirmBusy] = useState(false)
  const [secretBox, setSecretBox] = useState<OneTimeSecretInfo | null>(null)
  const [showSecretValue, setShowSecretValue] = useState(false)
  const secretBoxRef = useRef<HTMLDivElement>(null)

  const [manualClientName, setManualClientName] = useState('')
  const [manualRedirectUris, setManualRedirectUris] = useState('')
  const [manualAuthMethod, setManualAuthMethod] = useState<'none' | 'client_secret_basic' | 'client_secret_post'>('none')
  const [createClientBusy, setCreateClientBusy] = useState(false)
  const [clientFormError, setClientFormError] = useState<string | null>(null)

  const [settingsDraft, setSettingsDraft] = useState<McpOAuthSettings>(initialSettings)
  const [settingsBusy, setSettingsBusy] = useState(false)
  const [settingsNotice, setSettingsNotice] = useState<Notice | null>(null)
  const [auditBusy, setAuditBusy] = useState(false)

  const showSecretOnce = (info: OneTimeSecretInfo) => {
    setSecretBox(info)
    setShowSecretValue(false)
    setTimeout(() => {
      secretBoxRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    }, 50)
  }

  const updateIntegrationInList = (updated: McpIntegrationDto) => {
    setIntegrations((current) => current.map((item) => (item.id === updated.id ? updated : item)))
  }

  const runSelfCheck = async () => {
    setSelfCheckBusy(true)
    setSelfCheckResult(null)
    setStatus(null)
    try {
      const data = await apiFetch<SelfCheckResult>('/api/admin/mcp/oauth-self-check', {
        method: 'POST',
        body: {},
        fallbackMessage: 'Не удалось выполнить проверку OAuth-обнаружения',
      })
      setSelfCheckResult(data)
    } catch (caught) {
      setStatus({ text: getErrorMessage(caught, 'Не удалось выполнить проверку OAuth-обнаружения'), tone: 'error' })
    } finally {
      setSelfCheckBusy(false)
    }
  }

  const openConfirm = (next: PendingConfirm) => {
    setConfirmError(null)
    setConfirmState(next)
  }

  const runConfirm = async () => {
    if (!confirmState) return
    setConfirmBusy(true)
    setStatus(null)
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
      title: `Отозвать доступ для «${grant.clientName}»?`,
      description: 'Клиент сразу потеряет доступ, и для повторной работы потребуется пройти OAuth заново.',
      confirmLabel: 'Отозвать',
      action: async () => {
        await apiFetch(`/api/admin/mcp/grants/${encodeURIComponent(grant.id)}/revoke`, {
          method: 'POST',
          body: {},
          fallbackMessage: 'Не удалось отозвать доступ',
        })
        setGrants((current) => current.filter((g) => g.id !== grant.id))
        setClients((current) => current.map((c) => (c.clientId === grant.clientId ? { ...c, activeGrantsCount: Math.max(0, c.activeGrantsCount - 1) } : c)))
        setStatus({ text: `Доступ для «${grant.clientName}» отозван.`, tone: 'success' })
      },
    })
  }

  const requestRevokeAllGrants = () => {
    openConfirm({
      title: 'Отозвать все активные доступы?',
      description: 'Все подключённые приложения (включая ChatGPT) сразу потеряют доступ ко всем MCP-серверам. Для повторной работы каждому клиенту потребуется пройти OAuth заново.',
      confirmLabel: 'Отозвать все',
      action: async () => {
        const data = await apiFetch<{ revokedCount: number }>('/api/admin/mcp/grants/revoke-all', {
          method: 'POST',
          body: {},
          fallbackMessage: 'Не удалось отозвать доступы',
        })
        setGrants([])
        setClients((current) => current.map((c) => ({ ...c, activeGrantsCount: 0 })))
        setStatus({ text: `Отозвано активных доступов: ${data.revokedCount ?? 0}.`, tone: 'success' })
      },
    })
  }

  const patchClient = async (client: SafeClientDto, disabled: boolean) => {
    setClientBusy(`${client.id}:toggle`)
    setStatus(null)
    try {
      const data = await apiFetch<{ client: Record<string, unknown> }>(`/api/admin/mcp/clients/${encodeURIComponent(client.id)}`, {
        method: 'PATCH',
        body: { disabled },
        fallbackMessage: 'Не удалось обновить клиента',
      })
      const nextClient = normalizeClientDto(
        { ...data.client, activeGrantsCount: disabled ? 0 : client.activeGrantsCount },
        client,
      )
      setClients((current) => current.map((item) => (item.id === client.id ? nextClient : item)))
      if (disabled) setGrants((current) => current.filter((g) => g.clientId !== client.clientId))
      setStatus({
        text: disabled
          ? `Клиент «${client.clientName}» отключён, его активные доступы отозваны.`
          : `Клиент «${client.clientName}» снова включён.`,
        tone: 'success',
      })
    } catch (caught) {
      setStatus({ text: getErrorMessage(caught), tone: 'error' })
    } finally {
      setClientBusy(null)
    }
  }

  const requestClientRevokeGrants = (client: SafeClientDto) => {
    openConfirm({
      title: `Отозвать все доступы клиента «${client.clientName}»?`,
      description: 'Активные гранты и токены этого клиента перестанут работать сразу. Сам клиент останется зарегистрированным и сможет пройти OAuth заново.',
      confirmLabel: 'Отозвать доступы',
      action: async () => {
        const data = await apiFetch<{ revokedCount: number }>(`/api/admin/mcp/clients/${encodeURIComponent(client.id)}/revoke-grants`, {
          method: 'POST',
          body: {},
          fallbackMessage: 'Не удалось отозвать доступы клиента',
        })
        setGrants((current) => current.filter((g) => g.clientId !== client.clientId))
        setClients((current) => current.map((c) => (c.id === client.id ? { ...c, activeGrantsCount: 0 } : c)))
        setStatus({ text: `Отозвано доступов клиента: ${data.revokedCount ?? 0}.`, tone: 'success' })
      },
    })
  }

  const requestRotateSecret = (client: SafeClientDto) => {
    openConfirm({
      title: `Перевыпустить секрет для «${client.clientName}»?`,
      description: 'Старый client_secret сразу перестанет работать. Все интеграции, где он указан, нужно будет обновить на новый секрет.',
      confirmLabel: 'Перевыпустить секрет',
      action: async () => {
        const data = await apiFetch<{ clientSecret: string; clientId: string }>(`/api/admin/mcp/clients/${encodeURIComponent(client.id)}/rotate-secret`, {
          method: 'POST',
          body: {},
          fallbackMessage: 'Не удалось перевыпустить секрет',
        })
        setClients((current) => current.map((c) => (c.id === client.id ? { ...c, hasClientSecret: true } : c)))
        showSecretOnce({
          title: `Новый секрет клиента «${client.clientName}»`,
          clientId: data.clientId,
          clientSecret: data.clientSecret,
          note: 'Старый секрет больше не работает. Сохраните этот новый секрет сейчас — после закрытия карточки он больше не отобразится.',
        })
      },
    })
  }

  const requestDeleteClient = (client: SafeClientDto) => {
    openConfirm({
      title: `Удалить клиента «${client.clientName}»?`,
      description: 'Клиент, все его доступы, токены и запросы авторизации будут удалены без возможности восстановления.',
      confirmLabel: 'Удалить клиента',
      action: async () => {
        await apiFetch(`/api/admin/mcp/clients/${encodeURIComponent(client.id)}`, {
          method: 'DELETE',
          fallbackMessage: 'Не удалось удалить клиента',
        })
        setClients((current) => current.filter((c) => c.id !== client.id))
        setGrants((current) => current.filter((g) => g.clientId !== client.clientId))
        setStatus({ text: `Клиент «${client.clientName}» удалён.`, tone: 'success' })
      },
    })
  }

  const createManualClient = async (event: React.FormEvent) => {
    event.preventDefault()
    setClientFormError(null)
    const redirectUris = parseRedirectUrisLines(manualRedirectUris)
    if (!manualClientName.trim()) {
      setClientFormError('Укажите название клиента.')
      return
    }
    if (redirectUris.length === 0) {
      setClientFormError('Добавьте хотя бы один Redirect URI (например https://chatgpt.com/connector_platform_oauth_redirect).')
      return
    }
    setCreateClientBusy(true)
    try {
      const data = await apiFetch<{ client: Record<string, unknown>; clientSecret: string | null }>('/api/admin/mcp/clients', {
        method: 'POST',
        body: {
          clientName: manualClientName.trim(),
          redirectUris,
          tokenEndpointAuthMethod: manualAuthMethod,
        },
        fallbackMessage: 'Не удалось создать клиента',
      })
      const created = normalizeClientDto(data.client)
      setClients((current) => [created, ...current])
      setManualClientName('')
      setManualRedirectUris('')
      showSecretOnce({
        title: `Клиент «${created.clientName}» создан`,
        clientId: data.client?.clientId ? String(data.client.clientId) : created.clientId,
        clientSecret: data.clientSecret ?? null,
        note: data.clientSecret
          ? 'Сохраните client_id и client_secret сейчас — секрет больше не отобразится.'
          : 'Клиент создан без секрета (public client + PKCE). Сохраните client_id — именно его указывают в настройках подключения.',
      })
    } catch (caught) {
      setClientFormError(getErrorMessage(caught, 'Не удалось создать клиента'))
    } finally {
      setCreateClientBusy(false)
    }
  }

  const saveSettings = async (event: React.FormEvent) => {
    event.preventDefault()
    setSettingsBusy(true)
    setSettingsNotice(null)
    const patch: Partial<McpOAuthSettings> = {}
    for (const key of Object.keys(settingsDraft) as Array<keyof McpOAuthSettings>) {
      if (settingsDraft[key] !== settings[key]) {
        (patch as Record<string, unknown>)[key] = settingsDraft[key]
      }
    }
    if (Object.keys(patch).length === 0) {
      setSettingsNotice({ text: 'Изменений в настройках нет.', tone: 'info' })
      setSettingsBusy(false)
      return
    }
    try {
      const data = await apiFetch<{ settings: McpOAuthSettings }>('/api/admin/mcp/settings', {
        method: 'POST',
        body: patch,
        fallbackMessage: 'Не удалось сохранить настройки OAuth',
      })
      setSettings(data.settings)
      setSettingsDraft(data.settings)
      setSettingsNotice({ text: 'Настройки OAuth-сервера сохранены.', tone: 'success' })
    } catch (caught) {
      setSettingsNotice({ text: getErrorMessage(caught, 'Не удалось сохранить настройки OAuth'), tone: 'error' })
    } finally {
      setSettingsBusy(false)
    }
  }

  const refreshAudit = async () => {
    setAuditBusy(true)
    try {
      const data = await apiFetch<{ audit?: Array<Omit<SafeAuditEventDto, 'createdAt'> & { createdAt: string }> }>('/api/admin/mcp/overview', {
        fallbackMessage: 'Не удалось загрузить журнал событий',
      })
      if (Array.isArray(data.audit)) setAudit(data.audit)
    } catch (caught) {
      setStatus({ text: getErrorMessage(caught), tone: 'error' })
    } finally {
      setAuditBusy(false)
    }
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title="MCP и OAuth"
        description="Подключайте любые внешние MCP-серверы и выдавайте к ним защищённые доступы для ChatGPT и других приложений."
        action={
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="secondary" onClick={() => void runSelfCheck()} disabled={selfCheckBusy}>
              <ShieldCheck size={18} /> {selfCheckBusy ? 'Проверяем…' : 'Проверить OAuth-обнаружение'}
            </Button>
            <Link href="/admin/mcp/new" className={primaryLinkClass}>+ Добавить инструмент</Link>
          </div>
        }
      />

      {status && status.tone !== 'info' && <StatusMessage message={status.text} tone={status.tone} />}
      {status?.tone === 'info' && <p className="text-sm text-slate-600">{status.text}</p>}

      {!dismissedInitialError && initialError && (
        <div role="alert" className="flex flex-wrap items-start justify-between gap-3 rounded-2xl border border-red-200 bg-red-50 p-4 text-sm text-red-800">
          <p className="max-w-3xl leading-6">{initialError}</p>
          <Button type="button" variant="secondary" onClick={() => setDismissedInitialError(true)}>Скрыть</Button>
        </div>
      )}

      {!configStatus.ok && (
        <div role="alert" className="rounded-2xl border border-red-200 bg-red-50 p-4 text-sm text-red-800">
          <p className="font-semibold">Некорректная конфигурация OAuth issuer</p>
          <p className="mt-1 leading-6">{configStatus.error || 'Проверьте переменную окружения NEXTAUTH_URL (например https://example.com без пути и слеша в конце).'}</p>
        </div>
      )}

      {selfCheckResult && (
        <section className="admin-card space-y-3" aria-labelledby="self-check-title">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 id="self-check-title" className={`flex items-center gap-2 text-base font-semibold ${selfCheckResult.ok ? 'text-emerald-800' : 'text-red-800'}`}>
              {selfCheckResult.ok ? <CheckCircle size={22} weight="fill" /> : <XCircle size={22} weight="fill" />}
              {selfCheckResult.ok ? 'Проверка OAuth-обнаружения прошла успешно' : 'Обнаружены проблемы в OAuth-обнаружении'}
            </h2>
            <Button type="button" variant="secondary" onClick={() => setSelfCheckResult(null)}>Скрыть</Button>
          </div>
          <ul className="space-y-2">
            {selfCheckResult.checks.map((check, index) => (
              <li key={`${check.name}-${index}`} className="flex items-start gap-2.5 rounded-xl bg-slate-50 p-3 text-sm">
                {check.ok
                  ? <CheckCircle size={20} className="mt-0.5 shrink-0 text-emerald-600" weight="fill" />
                  : <XCircle size={20} className="mt-0.5 shrink-0 text-red-600" weight="fill" />}
                <div className="min-w-0">
                  <p className="font-medium text-slate-900">{check.name}</p>
                  <p className="mt-0.5 break-words text-xs leading-5 text-slate-600">{check.detail}</p>
                </div>
              </li>
            ))}
            {selfCheckResult.checks.length === 0 && <li className="text-sm text-slate-500">Сервер не вернул отдельных проверок.</li>}
          </ul>
        </section>
      )}

      {secretBox && (
        <section ref={secretBoxRef} className="rounded-2xl border-2 border-blue-300 bg-blue-50/60 p-5 shadow-sm" aria-labelledby="one-time-secret-title">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <p className="text-xs font-semibold uppercase tracking-wide text-amber-800">Показывается один раз — сохраните сейчас</p>
              <h2 id="one-time-secret-title" className="mt-1 text-lg font-bold text-slate-950">{secretBox.title}</h2>
            </div>
            <Button type="button" variant="primary" onClick={() => { setSecretBox(null); setShowSecretValue(false) }}>
              {secretBox.clientSecret ? 'Я сохранил' : 'Готово'}
            </Button>
          </div>
          <div className="mt-4 space-y-4">
            <div className="rounded-xl bg-white p-3">
              <p className="text-xs font-medium text-slate-500">client_id</p>
              <div className="mt-1 flex flex-wrap items-center justify-between gap-2">
                <code className="break-all font-mono text-sm text-slate-900">{secretBox.clientId}</code>
                <CopyButton text={secretBox.clientId} label="Копировать client_id" />
              </div>
            </div>
            {secretBox.clientSecret && (
              <div className="rounded-xl bg-white p-3">
                <label htmlFor="one-time-client-secret" className="text-xs font-medium text-slate-500">client_secret</label>
                <div className="mt-1 flex flex-col gap-2 sm:flex-row sm:items-center">
                  <input
                    id="one-time-client-secret"
                    type={showSecretValue ? 'text' : 'password'}
                    value={secretBox.clientSecret}
                    readOnly
                    autoComplete="off"
                    className="min-h-11 min-w-0 flex-1 rounded-xl border border-gray-300 bg-slate-50 px-3 py-2 font-mono text-sm text-slate-900"
                  />
                  <div className="flex flex-wrap gap-2">
                    <Button type="button" variant="secondary" onClick={() => setShowSecretValue((v) => !v)}>
                      {showSecretValue ? <EyeSlash size={16} /> : <Eye size={16} />}
                      {showSecretValue ? 'Скрыть' : 'Показать'}
                    </Button>
                    <CopyButton text={secretBox.clientSecret} label="Копировать секрет" />
                  </div>
                </div>
              </div>
            )}
            {secretBox.note && <p className="text-sm leading-6 text-slate-700">{secretBox.note}</p>}
          </div>
        </section>
      )}

      <section aria-labelledby="integrations-title" className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 id="integrations-title" className="text-lg font-semibold text-slate-900">Подключения MCP · {integrations.length}</h2>
        </div>

        {integrations.length === 0 ? (
          <div className="admin-card space-y-4 py-10 text-center">
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-blue-50 text-blue-700">
              <PlugsConnected size={26} />
            </div>
            <div>
              <h3 className="text-lg font-semibold text-slate-950">Пока не добавлен ни один инструмент</h3>
              <p className="mx-auto mt-1 max-w-lg text-sm leading-6 text-slate-500">
                Подключите первый внешний MCP-сервер — можно заполнить форму вручную или воспользоваться подсказкой для заполнения полей.
              </p>
            </div>
            <div className="flex flex-wrap justify-center gap-3">
              <Link href="/admin/mcp/new" className={primaryLinkClass}>+ Добавить инструмент</Link>
            </div>
          </div>
        ) : (
          <div className="space-y-3">
            {integrations.map((integration) => (
              <IntegrationSummaryCard key={integration.id} integration={integration} onIntegrationUpdate={updateIntegrationInList} />
            ))}
          </div>
        )}
      </section>

      <section className="admin-card space-y-4" aria-labelledby="grants-title">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 id="grants-title" className="admin-card-title">Активные доступы</h2>
            <p className="admin-card-description">Приложения, которым вы разрешили доступ к своим MCP через OAuth.</p>
          </div>
          {grants.length > 0 && (
            <Button type="button" variant="secondary" className="border-red-200 text-red-700 hover:bg-red-50" onClick={requestRevokeAllGrants}>
              Отозвать все доступы
            </Button>
          )}
        </div>
        {grants.length === 0 ? (
          <p className="rounded-xl bg-slate-50 p-4 text-sm text-slate-500">Нет активных доступов — появятся после первого подключения из ChatGPT или другого клиента.</p>
        ) : (
          <ul className="divide-y divide-slate-100">
            {grants.map((grant) => (
              <li key={grant.id} className="flex flex-col justify-between gap-3 py-3 first:pt-0 last:pb-0 sm:flex-row sm:items-center">
                <div className="min-w-0 space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-slate-900">{grant.clientName}</span>
                    <span className="text-slate-400">→</span>
                    <span className="text-sm text-slate-700">{grant.integrationName}</span>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {grant.scopes.map((scope) => (
                      <Badge key={scope} tone={scope === 'mcp:write' ? 'amber' : 'blue'}>{getScopeLabel(scope)}</Badge>
                    ))}
                    <span className="ml-1 text-xs text-slate-500">Выдан: {formatDateMsk(grant.createdAt)} МСК</span>
                  </div>
                </div>
                <Button type="button" variant="secondary" onClick={() => requestRevokeGrant(grant)} className="shrink-0 border-red-200 text-red-700 hover:bg-red-50">
                  Отозвать
                </Button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section id="clients" className="admin-card space-y-4 scroll-mt-6" aria-labelledby="clients-title">
        <div>
          <h2 id="clients-title" className="admin-card-title">Клиенты OAuth</h2>
          <p className="admin-card-description">Зарегистрированные приложения: через автоматическую регистрацию (DCR) или созданные вами вручную.</p>
        </div>

        {clients.length === 0 ? (
          <p className="rounded-xl bg-slate-50 p-4 text-sm text-slate-500">Клиентов пока нет. При первом подключении ChatGPT с типом OAuth он зарегистрируется автоматически.</p>
        ) : (
          <ul className="space-y-3">
            {clients.map((client) => {
              const disabled = Boolean(client.disabledAt)
              return (
                <li key={client.id} className={`rounded-xl border p-4 ${disabled ? 'border-slate-200 bg-slate-50/60' : 'border-slate-200 bg-white'}`}>
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="break-all font-semibold text-slate-950">{client.clientName}</span>
                        <Badge tone={client.kind === 'dcr' ? 'blue' : 'slate'}>{client.kind === 'dcr' ? 'Авторегистрация (DCR)' : 'Ручной'}</Badge>
                        <Badge tone={disabled ? 'red' : 'emerald'}>{disabled ? 'Отключён' : 'Активен'}</Badge>
                        <Badge tone="slate">Активных доступов: {client.activeGrantsCount}</Badge>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <code className="break-all font-mono text-xs text-slate-600">{client.clientId}</code>
                        <CopyButton text={client.clientId} label="Копировать ID" />
                      </div>
                      <p className="text-xs text-slate-500">Метод аутентификации: <code className="font-mono">{client.tokenEndpointAuthMethod}</code> · Создан: {formatDateMsk(client.createdAt)} МСК</p>
                    </div>
                  </div>

                  <div className="mt-3 flex flex-wrap gap-2">
                    <Button type="button" variant="secondary" onClick={() => requestClientRevokeGrants(client)} disabled={clientBusy !== null || client.activeGrantsCount === 0}>
                      Отозвать доступы клиента
                    </Button>
                    <Button type="button" variant="secondary" onClick={() => void patchClient(client, !disabled)} disabled={clientBusy !== null}>
                      {clientBusy === `${client.id}:toggle` ? 'Сохраняем…' : disabled ? 'Включить' : 'Отключить'}
                    </Button>
                    {client.tokenEndpointAuthMethod !== 'none' && (
                      <Button type="button" variant="secondary" onClick={() => requestRotateSecret(client)} disabled={clientBusy !== null || confirmBusy}>
                        Перевыпустить секрет
                      </Button>
                    )}
                    <Button type="button" variant="secondary" className="border-red-200 text-red-700 hover:bg-red-50" onClick={() => requestDeleteClient(client)} disabled={clientBusy !== null || confirmBusy}>
                      Удалить
                    </Button>
                  </div>

                  <details className="mt-3 rounded-xl border border-slate-200 bg-slate-50/60 px-3 py-2">
                    <summary className="flex min-h-11 cursor-pointer items-center text-xs font-medium text-slate-700">Имя и Redirect URIs клиента</summary>
                    <ClientMetaEditor
                      client={client}
                      busy={clientBusy === `${client.id}:meta`}
                      disabled={clientBusy !== null}
                      onBusy={(isBusy) => setClientBusy(isBusy ? `${client.id}:meta` : null)}
                      onSaved={(updated) => setClients((current) => current.map((item) => (item.id === updated.id ? updated : item)))}
                    />
                  </details>
                </li>
              )
            })}
          </ul>
        )}
      </section>

      <details className="admin-card">
        <summary className="flex min-h-11 cursor-pointer items-center font-semibold text-slate-900">Создать клиента вручную (если нужен свой client_id/secret)</summary>
        <form onSubmit={(e) => void createManualClient(e)} className="mt-4 space-y-4">
          <p className="text-sm leading-6 text-slate-600">
            Для ChatGPT вставьте callback URL из его страницы подключения (вида <code className="break-all">https://chatgpt.com/connector_platform_oauth_redirect</code> или <code className="break-all">https://chatgpt.com/connector/oauth/...</code>). Обычно ручное создание не нужно — ChatGPT регистрируется сам.
          </p>
          <Input
            id="manual-client-name"
            label="Название клиента"
            value={manualClientName}
            onChange={(e) => setManualClientName(e.target.value)}
            placeholder="Например, ChatGPT Manual"
            maxLength={120}
            required
          />
          <div className="space-y-1">
            <label htmlFor="manual-client-redirects" className="text-sm font-medium text-gray-700">Redirect URIs (по одному URL на строку)</label>
            <textarea
              id="manual-client-redirects"
              className="admin-textarea font-mono text-xs"
              rows={3}
              value={manualRedirectUris}
              onChange={(e) => setManualRedirectUris(e.target.value)}
              placeholder="https://chatgpt.com/connector_platform_oauth_redirect"
            />
          </div>
          <div className="space-y-1">
            <label htmlFor="manual-client-auth-method" className="text-sm font-medium text-gray-700">Метод аутентификации</label>
            <select
              id="manual-client-auth-method"
              className="admin-select"
              value={manualAuthMethod}
              onChange={(e) => setManualAuthMethod(e.target.value as typeof manualAuthMethod)}
            >
              <option value="none">Без секрета (public client + PKCE, рекомендуется)</option>
              <option value="client_secret_basic">client_secret_basic (Authorization: Basic)</option>
              <option value="client_secret_post">client_secret_post (client_secret в теле запроса)</option>
            </select>
          </div>
          <StatusMessage message={clientFormError} tone="error" />
          <Button type="submit" variant="primary" disabled={createClientBusy}>
            {createClientBusy ? 'Создаём…' : 'Создать клиента'}
          </Button>
        </form>
      </details>

      <details className="admin-card">
        <summary className="flex min-h-11 cursor-pointer items-center font-semibold text-slate-900">Настройки OAuth-сервера прокси</summary>
        <form onSubmit={(e) => void saveSettings(e)} className="mt-4 space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <Input
              id="oauth-ttl-access"
              type="number"
              min={60}
              max={86400}
              label="Срок access-токена (секунды)"
              value={settingsDraft.accessTokenTtlSeconds}
              onChange={(e) => setSettingsDraft((prev) => ({ ...prev, accessTokenTtlSeconds: Number(e.target.value) }))}
            />
            <Input
              id="oauth-ttl-refresh"
              type="number"
              min={1}
              max={180}
              label="Срок refresh-токена (дни)"
              value={settingsDraft.refreshTokenTtlDays}
              onChange={(e) => setSettingsDraft((prev) => ({ ...prev, refreshTokenTtlDays: Number(e.target.value) }))}
            />
            <Input
              id="oauth-max-dcr"
              type="number"
              min={10}
              max={5000}
              label="Максимум активных DCR-клиентов"
              value={settingsDraft.maxDcrClients}
              onChange={(e) => setSettingsDraft((prev) => ({ ...prev, maxDcrClients: Number(e.target.value) }))}
            />
            <Input
              id="oauth-upstream-timeout"
              type="number"
              min={5000}
              max={120000}
              label="Таймаут запросов к upstream (мс)"
              value={settingsDraft.upstreamTimeoutMs}
              onChange={(e) => setSettingsDraft((prev) => ({ ...prev, upstreamTimeoutMs: Number(e.target.value) }))}
            />
          </div>
          <div className="space-y-1">
            <label htmlFor="oauth-challenge-mode" className="text-sm font-medium text-gray-700">Способ запроса недостающего scope при вызове ручки</label>
            <select
              id="oauth-challenge-mode"
              className="admin-select"
              value={settingsDraft.scopeChallengeMode}
              onChange={(e) => setSettingsDraft((prev) => ({ ...prev, scopeChallengeMode: e.target.value as McpOAuthSettings['scopeChallengeMode'] }))}
            >
              <option value="http403">HTTP 403 insufficient_scope (рекомендуется)</option>
              <option value="tool_meta">JSON-RPC ошибка с _meta mcp/www_authenticate</option>
            </select>
          </div>
          <label className="flex min-h-11 cursor-pointer items-start gap-3 rounded-xl border border-slate-200 p-3 text-sm">
            <input
              type="checkbox"
              checked={settingsDraft.dcrEnabled}
              onChange={(e) => setSettingsDraft((prev) => ({ ...prev, dcrEnabled: e.target.checked }))}
              className="mt-0.5 h-5 w-5 rounded border-slate-300 accent-blue-600"
            />
            <span>
              <span className="font-medium text-slate-900">Разрешить автоматическую регистрацию клиентов (DCR)</span>
              <span className="block text-xs text-slate-500">Нужна для автоматического подключения ChatGPT без ручного client_id. Ограничивается rate limit и лимитом клиентов.</span>
            </span>
          </label>
          {settingsNotice && settingsNotice.tone !== 'info'
            ? <StatusMessage message={settingsNotice.text} tone={settingsNotice.tone} />
            : settingsNotice ? <p className="text-sm text-slate-600">{settingsNotice.text}</p> : null}
          <Button type="submit" variant="primary" disabled={settingsBusy}>{settingsBusy ? 'Сохраняем…' : 'Сохранить настройки OAuth'}</Button>
        </form>
      </details>

      <details className="admin-card">
        <summary className="flex min-h-11 cursor-pointer items-center font-semibold text-slate-900">Журнал последних событий</summary>
        <div className="mt-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-slate-500">Последние 50 событий безопасности и вызовов. Токены, секреты и содержимое данных в журнал не записываются.</p>
            <Button type="button" variant="secondary" onClick={() => void refreshAudit()} disabled={auditBusy}>
              {auditBusy ? 'Загружаем…' : 'Обновить журнал'}
            </Button>
          </div>
          {audit.length === 0 ? (
            <p className="rounded-xl bg-slate-50 p-4 text-sm text-slate-500">Событий пока нет</p>
          ) : (
            <ul className="space-y-2">
              {audit.map((event) => {
                const outcomeBadge = getAuditOutcomeBadge(event.outcome)
                return (
                  <li key={event.id} className="rounded-xl border border-slate-100 bg-slate-50/70 px-3 py-2.5 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-slate-900">{getAuditEventLabel(event.eventType)}</span>
                        <Badge tone={outcomeBadge.tone}>{outcomeBadge.label}</Badge>
                        {event.toolName && <code className="break-all font-mono text-slate-700">{event.toolName}</code>}
                      </div>
                      <span className="text-slate-500">
                        {formatDateMsk(event.createdAt)} МСК
                        {typeof event.durationMs === 'number' ? ` · ${event.durationMs} мс` : ''}
                      </span>
                    </div>
                    <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 break-all text-[11px] text-slate-500">
                      {event.integrationSlug && <span>MCP: {event.integrationSlug}</span>}
                      {event.clientId && <span className="font-mono">client: {event.clientId}</span>}
                      {event.detailCode && <span className="font-mono">код: {event.detailCode}</span>}
                    </div>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      </details>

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

function ClientMetaEditor({
  client,
  busy,
  disabled,
  onBusy,
  onSaved,
}: {
  client: SafeClientDto
  busy: boolean
  disabled: boolean
  onBusy: (isBusy: boolean) => void
  onSaved: (client: SafeClientDto) => void
}) {
  const [clientName, setClientName] = useState(client.clientName)
  const [redirectsText, setRedirectsText] = useState(client.redirectUris.join('\n'))
  const [notice, setNotice] = useState<string | null>(null)
  const [localError, setLocalError] = useState<string | null>(null)

  const save = async () => {
    setLocalError(null)
    const redirectUris = parseRedirectUrisLines(redirectsText)
    if (!clientName.trim()) {
      setLocalError('Название клиента не может быть пустым.')
      return
    }
    if (redirectUris.length === 0) {
      setLocalError('Укажите хотя бы один Redirect URI.')
      return
    }
    onBusy(true)
    setNotice(null)
    try {
      const data = await apiFetch<{ client: Record<string, unknown> }>(`/api/admin/mcp/clients/${encodeURIComponent(client.id)}`, {
        method: 'PATCH',
        body: { clientName: clientName.trim(), redirectUris },
        fallbackMessage: 'Не удалось сохранить Redirect URIs',
      })
      const updated = normalizeClientDto(data.client, client)
      onSaved(updated)
      setClientName(updated.clientName)
      setRedirectsText(updated.redirectUris.join('\n'))
      setNotice('Сохранено — Redirect URIs клиента обновлены.')
    } catch (caught) {
      setLocalError(getErrorMessage(caught, 'Не удалось сохранить Redirect URIs'))
    } finally {
      onBusy(false)
    }
  }

  return (
    <div className="space-y-3 pt-2">
      <Input
        id={`client-name-${client.id}`}
        label="Название клиента"
        value={clientName}
        onChange={(e) => setClientName(e.target.value)}
        maxLength={120}
      />
      <div className="space-y-1">
        <label htmlFor={`client-redirects-${client.id}`} className="text-xs font-medium text-slate-700">Redirect URIs (по одному на строку)</label>
        <textarea
          id={`client-redirects-${client.id}`}
          className="admin-textarea font-mono text-xs"
          rows={3}
          value={redirectsText}
          onChange={(e) => setRedirectsText(e.target.value)}
          placeholder="https://chatgpt.com/connector_platform_oauth_redirect"
        />
      </div>
      <p className="text-xs text-slate-500">Redirect URIs сейчас: {client.redirectUris.length}. Если ChatGPT при ручном подключении показал callback URL с <code className="font-mono">callback_id</code> — добавьте его сюда отдельной строкой.</p>
      {localError && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{localError}</p>}
      {notice && <p role="status" className="text-xs text-emerald-700">{notice}</p>}
      <Button type="button" variant="secondary" size="sm" onClick={() => void save()} disabled={disabled || busy}>
        {busy ? 'Сохраняем…' : 'Сохранить имя и Redirect URIs'}
      </Button>
    </div>
  )
}
