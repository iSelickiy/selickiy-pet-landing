'use client'

import { useRef, useState } from 'react'
import { ArrowClockwise, ArrowSquareOut, Key } from '@phosphor-icons/react'
import Button from '@/components/ui/Button'
import Input from '@/components/ui/Input'
import ConfirmDialog from '@/components/admin/ConfirmDialog'
import StatusMessage from '@/components/admin/StatusMessage'
import type { McpIntegrationDto, UpstreamAuthScheme } from '@/lib/mcp/types'
import {
  apiFetch,
  closeTabSafely,
  getErrorMessage,
  isSafeExternalAuthorizeUrl,
  navigateTabSafely,
  openBlankTabSafely,
} from './api'
import Badge from './Badge'
import CopyButton from './CopyButton'
import {
  formatDateMsk,
  formatTokenExpiresLabel,
  getIntegrationAccountLabel,
  getTokenExpiryNotice,
  isSafeHttpsUrl,
} from './helpers'

type SectionNotice = { text: string; tone: 'success' | 'error' | 'info' }

function InlineNotice({ notice }: { notice: SectionNotice | null }) {
  if (!notice) return null
  if (notice.tone === 'info') {
    return <p role="status" className="rounded-xl bg-blue-50/80 px-3.5 py-2.5 text-xs leading-5 text-blue-950 sm:text-sm">{notice.text}</p>
  }
  return <StatusMessage message={notice.text} tone={notice.tone} />
}

const secondaryLinkClass = 'focus-ring inline-flex min-h-11 items-center justify-center gap-2 rounded-xl border border-gray-300 bg-white px-3.5 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50'

export default function IntegrationOAuthSection({
  integration,
  onIntegrationChange,
  onRefreshDetail,
  onAutoSyncTools,
}: {
  integration: McpIntegrationDto
  onIntegrationChange: (next: McpIntegrationDto) => void
  onRefreshDetail: () => Promise<void>
  onAutoSyncTools: () => Promise<{ ok: boolean; message: string }>
}) {
  const [oauthClientId, setOauthClientId] = useState(integration.oauthClientId)
  const [oauthClientSecret, setOauthClientSecret] = useState('')
  const [clearClientSecret, setClearClientSecret] = useState(false)
  const [upstreamUrl, setUpstreamUrl] = useState(integration.upstreamUrl)
  const [upstreamAuthScheme, setUpstreamAuthScheme] = useState<UpstreamAuthScheme>(integration.upstreamAuthScheme)
  const [authorizeUrl, setAuthorizeUrl] = useState(integration.authorizeUrl)
  const [tokenUrl, setTokenUrl] = useState(integration.tokenUrl)
  const [upstreamScopes, setUpstreamScopes] = useState(integration.upstreamScopes)
  const [upstreamRedirectUri, setUpstreamRedirectUri] = useState(integration.upstreamRedirectUri)
  const [userInfoUrl, setUserInfoUrl] = useState(integration.userInfoUrl)
  const [extraAuthParams, setExtraAuthParams] = useState(integration.extraAuthParams)
  const [providerAccessUrl, setProviderAccessUrl] = useState(integration.providerAccessUrl)
  const [loginHint, setLoginHint] = useState(integration.loginHint)
  const [forceConfirm, setForceConfirm] = useState(integration.forceConfirm)
  const [allowPrivateUpstream, setAllowPrivateUpstream] = useState(integration.allowPrivateUpstream)

  const [settingsBusy, setSettingsBusy] = useState(false)
  const [settingsNotice, setSettingsNotice] = useState<SectionNotice | null>(null)
  const [discoverBusy, setDiscoverBusy] = useState(false)
  const [discoverNotice, setDiscoverNotice] = useState<SectionNotice | null>(null)

  const [startBusyMode, setStartBusyMode] = useState<'callback' | 'verification_code' | null>(null)
  const [pendingAuthorize, setPendingAuthorize] = useState<{ url: string; mode: 'callback' | 'verification_code' } | null>(null)
  const [startedAttempt, setStartedAttempt] = useState<{
    attemptId: string
    flowMode: 'callback' | 'verification_code'
    authorizeUrl: string
  } | null>(null)
  const [tokenNotice, setTokenNotice] = useState<SectionNotice | null>(null)

  const [callbackCode, setCallbackCode] = useState('')
  const [callbackCodeBusy, setCallbackCodeBusy] = useState(false)
  const [code, setCode] = useState('')
  const [codeBusy, setCodeBusy] = useState(false)
  const manualCodeDetailsRef = useRef<HTMLDetailsElement>(null)

  const [manualToken, setManualToken] = useState('')
  const [manualRefreshToken, setManualRefreshToken] = useState('')
  const [skipToolCheck, setSkipToolCheck] = useState(false)
  const [manualTokenBusy, setManualTokenBusy] = useState(false)

  const [tokenActionBusy, setTokenActionBusy] = useState<'check' | 'refresh' | 'disconnect' | null>(null)
  const [disconnectOpen, setDisconnectOpen] = useState(false)
  const [disconnectError, setDisconnectError] = useState<string | null>(null)
  const [showRevokeServiceLink, setShowRevokeServiceLink] = useState(false)

  const [nowMs] = useState(() => Date.now())
  const expiryNotice = getTokenExpiryNotice(integration.tokenExpiresAt, nowMs)

  const applyIntegrationUpdate = (next: McpIntegrationDto) => {
    onIntegrationChange(next)
  }

  const saveOAuthSettings = async (options?: { silent?: boolean }): Promise<McpIntegrationDto | null> => {
    if (!options?.silent) setSettingsNotice(null)
    setSettingsBusy(true)
    const body: Record<string, unknown> = {
      oauthClientId: oauthClientId.trim(),
      upstreamUrl: upstreamUrl.trim(),
      upstreamAuthScheme,
      authorizeUrl: authorizeUrl.trim(),
      tokenUrl: tokenUrl.trim(),
      upstreamScopes: upstreamScopes.trim(),
      upstreamRedirectUri: upstreamRedirectUri.trim(),
      userInfoUrl: userInfoUrl.trim(),
      extraAuthParams: extraAuthParams.trim(),
      providerAccessUrl: providerAccessUrl.trim(),
      loginHint: loginHint.trim(),
      forceConfirm,
      allowPrivateUpstream,
    }
    if (clearClientSecret) body.clearClientSecret = true
    else if (oauthClientSecret.trim()) body.oauthClientSecret = oauthClientSecret

    try {
      const data = await apiFetch<{ integration: McpIntegrationDto }>(`/api/admin/mcp/integrations/${encodeURIComponent(integration.id)}`, {
        method: 'PATCH',
        body,
        fallbackMessage: 'Не удалось сохранить параметры OAuth',
      })
      applyIntegrationUpdate(data.integration)
      setOauthClientId(data.integration.oauthClientId)
      setUpstreamUrl(data.integration.upstreamUrl)
      setUpstreamAuthScheme(data.integration.upstreamAuthScheme)
      setAuthorizeUrl(data.integration.authorizeUrl)
      setTokenUrl(data.integration.tokenUrl)
      setUpstreamScopes(data.integration.upstreamScopes)
      setUpstreamRedirectUri(data.integration.upstreamRedirectUri)
      setUserInfoUrl(data.integration.userInfoUrl)
      setExtraAuthParams(data.integration.extraAuthParams)
      setProviderAccessUrl(data.integration.providerAccessUrl)
      setLoginHint(data.integration.loginHint)
      setForceConfirm(data.integration.forceConfirm)
      setAllowPrivateUpstream(data.integration.allowPrivateUpstream)
      setOauthClientSecret('')
      setClearClientSecret(false)
      if (!options?.silent) setSettingsNotice({ text: 'Параметры OAuth сохранены.', tone: 'success' })
      return data.integration
    } catch (caught) {
      setSettingsNotice({ text: getErrorMessage(caught, 'Не удалось сохранить параметры OAuth'), tone: 'error' })
      return null
    } finally {
      setSettingsBusy(false)
    }
  }

  const runDiscover = async () => {
    if (!upstreamUrl.trim()) {
      setDiscoverNotice({ text: 'Сначала укажите MCP URL внешнего сервера выше.', tone: 'info' })
      return
    }
    setDiscoverBusy(true)
    setDiscoverNotice(null)
    try {
      const data = await apiFetch<{
        found: boolean
        authorizeUrl?: string
        tokenUrl?: string
        registrationUrl?: string
        userInfoUrl?: string
        scopes?: string[]
        message?: string
      }>('/api/admin/mcp/discover', {
        method: 'POST',
        body: { upstreamUrl: upstreamUrl.trim(), allowPrivate: allowPrivateUpstream },
        fallbackMessage: 'Не удалось выполнить автоопределение OAuth',
      })
      if (data.found) {
        if (typeof data.authorizeUrl === 'string' && data.authorizeUrl.trim()) setAuthorizeUrl(data.authorizeUrl.trim())
        if (typeof data.tokenUrl === 'string' && data.tokenUrl.trim()) setTokenUrl(data.tokenUrl.trim())
        if (typeof data.userInfoUrl === 'string' && data.userInfoUrl.trim()) setUserInfoUrl(data.userInfoUrl.trim())
        const hasScopes = Array.isArray(data.scopes) && data.scopes.length > 0
        if (hasScopes) setUpstreamScopes((data.scopes as string[]).join(' '))
        const scopesNote = hasScopes
          ? ''
          : ' Поле Scopes оставлено без изменений: служебные права (openid, profile, email) и пустой список не подставляются, чтобы не мешать выдаче токена.'
        setDiscoverNotice({
          text: `${data.message || 'OAuth-настройки найдены.'}${scopesNote} Поля формы обновлены локально — нажмите «Сохранить параметры OAuth» или «Войти через OAuth» (оно сохранит форму автоматически).`,
          tone: 'success',
        })
      } else {
        setDiscoverNotice({
          text: data.message || 'Автоматическое обнаружение OAuth не нашло метаданные по этому адресу — укажите Authorization URL и Token URL вручную ниже.',
          tone: 'info',
        })
      }
    } catch (caught) {
      setDiscoverNotice({
        text: getErrorMessage(caught, 'Не удалось подтянуть OAuth настройки автоматически — попробуйте ввести адреса вручную.'),
        tone: 'error',
      })
    } finally {
      setDiscoverBusy(false)
    }
  }

  const startOAuth = async (flowMode: 'callback' | 'verification_code') => {
    const tab = openBlankTabSafely()
    setStartBusyMode(flowMode)
    setTokenNotice(null)
    setStartedAttempt(null)
    setShowRevokeServiceLink(false)

    const saved = await saveOAuthSettings({ silent: true })
    if (!saved) {
      closeTabSafely(tab)
      setStartBusyMode(null)
      setTokenNotice({ text: 'Не удалось сохранить параметры OAuth перед входом — проверьте поля выше и исправьте ошибку. Вкладка входа не открывалась.', tone: 'error' })
      return
    }

    try {
      const data = await apiFetch<{ ok?: boolean; authorizeUrl?: string; attemptId?: string; message?: string }>(
        `/api/admin/mcp/integrations/${encodeURIComponent(integration.id)}/upstream/start`,
        {
          method: 'POST',
          body: { flowMode },
          fallbackMessage: 'Не удалось подготовить вход через OAuth',
        },
      )
      if (data.ok === false || !isSafeExternalAuthorizeUrl(data.authorizeUrl)) {
        throw new Error(data.message || 'Сервер не вернул корректный адрес страницы OAuth — проверьте Authorization URL и client_id.')
      }
      const targetUrl = data.authorizeUrl.trim()
      setPendingAuthorize({ url: targetUrl, mode: flowMode })
      if (typeof data.attemptId === 'string' && data.attemptId) {
        setStartedAttempt({ attemptId: data.attemptId, flowMode, authorizeUrl: targetUrl })
      }
      if (flowMode === 'verification_code' && manualCodeDetailsRef.current) {
        manualCodeDetailsRef.current.open = true
      }

      const moved = navigateTabSafely(tab, targetUrl)
      setTokenNotice({
        text: moved
          ? (flowMode === 'verification_code'
            ? 'Страница входа открыта в новой вкладке. После разрешения скопируйте код подтверждения со страницы провайдера и вставьте его в поле «2. Код подтверждения» ниже.'
            : 'Страница входа открыта в новой вкладке. После подтверждения вернитесь в эту вкладку. Если вместо возврата открылся код — вставьте его в блок «Ожидаем возврат от провайдера» ниже.')
          : 'Автоматическое открытие вкладки заблокировано браузером. Перейдите на страницу входа по кнопке-ссылке ниже.',
        tone: 'info',
      })
    } catch (caught) {
      closeTabSafely(tab)
      setTokenNotice({ text: getErrorMessage(caught, 'Не удалось начать вход через OAuth'), tone: 'error' })
    } finally {
      setStartBusyMode(null)
    }
  }

  const finishSuccessfulTokenExchange = async (successPrefix: string) => {
    setCode('')
    setCallbackCode('')
    setStartedAttempt(null)
    setPendingAuthorize(null)
    setShowRevokeServiceLink(false)
    await onRefreshDetail()
    const syncResult = await onAutoSyncTools()
    setTokenNotice(
      syncResult.ok
        ? { text: `${successPrefix} Список ручек уже обновлён ниже в разделе «2. Ручки» (ваши несохранённые галочки при этом сохранены) — можно включать нужные ручки.`, tone: 'success' }
        : { text: `${successPrefix} Список ручек пока не загрузился: ${syncResult.message} Нажмите «Синхронизировать список» в разделе 2 чуть позже.`, tone: 'info' },
    )
  }

  const exchangeCallbackCode = async (event: React.FormEvent) => {
    event.preventDefault()
    const trimmedCode = callbackCode.trim()
    if (!trimmedCode) {
      setTokenNotice({ text: 'Вставьте код с открытой страницы провайдера в поле блока ожидания.', tone: 'error' })
      return
    }
    if (!startedAttempt || startedAttempt.flowMode !== 'callback') {
      setTokenNotice({ text: 'Попытка входа уже завершена или сброшена — нажмите «Войти через OAuth» ещё раз и вставьте код из новой попытки.', tone: 'error' })
      return
    }

    setCallbackCodeBusy(true)
    setTokenNotice(null)
    try {
      const data = await apiFetch<{ ok?: boolean; message?: string }>(
        `/api/admin/mcp/integrations/${encodeURIComponent(integration.id)}/upstream/complete-code`,
        {
          method: 'POST',
          body: { code: trimmedCode, attemptId: startedAttempt.attemptId },
          fallbackMessage: 'Не удалось обменять код подтверждения',
        },
      )
      if (data.ok === false) throw new Error(data.message || 'Не удалось обменять код подтверждения')
      await finishSuccessfulTokenExchange('Токен получен и проверен! Код этой попытки входа обменян.')
    } catch (caught) {
      setTokenNotice({ text: getErrorMessage(caught, 'Не удалось обменять код — попробуйте получить новый код, если этот уже использован.'), tone: 'error' })
    } finally {
      setCallbackCodeBusy(false)
    }
  }

  const completeManualCode = async () => {
    const trimmedCode = code.trim()
    if (!trimmedCode) {
      setTokenNotice({ text: 'Вставьте код подтверждения в поле «2. Код подтверждения».', tone: 'error' })
      return
    }
    const matchingAttemptId = startedAttempt?.flowMode === 'verification_code' ? startedAttempt.attemptId : undefined

    setCodeBusy(true)
    setTokenNotice(null)
    try {
      const data = await apiFetch<{ ok?: boolean; message?: string }>(
        `/api/admin/mcp/integrations/${encodeURIComponent(integration.id)}/upstream/complete-code`,
        {
          method: 'POST',
          body: { code: trimmedCode, attemptId: matchingAttemptId, flowMode: 'verification_code' },
          fallbackMessage: 'Не удалось обменять код подтверждения',
        },
      )
      if (data.ok === false) throw new Error(data.message || 'Не удалось обменять код подтверждения')
      await finishSuccessfulTokenExchange('Токен получен и проверен! Код подтверждения обменян.')
    } catch (caught) {
      setTokenNotice({ text: getErrorMessage(caught, 'Не удалось обменять код подтверждения — получите новый код, если этот истёк.'), tone: 'error' })
    } finally {
      setCodeBusy(false)
    }
  }

  const saveManualToken = async () => {
    const trimmedToken = manualToken.trim()
    if (!trimmedToken) {
      setTokenNotice({ text: 'Вставьте токен в поле «Готовый токен доступа (access token)» в блоке «Готовый токен доступа к сервису».', tone: 'error' })
      return
    }
    setManualTokenBusy(true)
    setTokenNotice(null)
    try {
      const data = await apiFetch<{ ok?: boolean; message?: string; integration?: McpIntegrationDto }>(
        `/api/admin/mcp/integrations/${encodeURIComponent(integration.id)}/upstream/token`,
        {
          method: 'POST',
          body: {
            accessToken: trimmedToken,
            refreshToken: manualRefreshToken.trim() || undefined,
            skipToolCheck,
          },
          fallbackMessage: 'Не удалось сохранить токен',
        },
      )
      if (data.ok === false) throw new Error(data.message || 'Токен не прошёл проверку')
      if (data.integration) applyIntegrationUpdate(data.integration)
      setManualToken('')
      setManualRefreshToken('')
      setSkipToolCheck(false)
      setShowRevokeServiceLink(false)
      setStartedAttempt(null)
      setPendingAuthorize(null)
      await onRefreshDetail()
      const syncResult = await onAutoSyncTools()
      setTokenNotice(
        syncResult.ok
          ? { text: 'Токен проверен и сохранён! Ручки внешнего сервиса уже обновлены в разделе 2.', tone: 'success' }
          : { text: `Токен сохранён${skipToolCheck ? ' (проверка была пропущена по вашему запросу)' : ''}, но ручки не синхронизировались: ${syncResult.message}`, tone: 'info' },
      )
    } catch (caught) {
      setTokenNotice({ text: getErrorMessage(caught, 'Не удалось проверить или сохранить токен'), tone: 'error' })
    } finally {
      setManualTokenBusy(false)
    }
  }

  const checkTokenNow = async () => {
    setTokenActionBusy('check')
    setTokenNotice(null)
    try {
      const data = await apiFetch<{
        integration: McpIntegrationDto
        sync: { ok: boolean; message?: string; total?: number; enabled?: number }
      }>(`/api/admin/mcp/integrations/${encodeURIComponent(integration.id)}/upstream/check`, {
        method: 'POST',
        body: {},
        fallbackMessage: 'Не удалось проверить связь с внешним сервисом',
      })
      applyIntegrationUpdate(data.integration)
      await onRefreshDetail()
      if (data.sync.ok) {
        const detail = data.sync.message || `внешний MCP отвечает, ручек: ${data.sync.total ?? '—'} (включено ${data.sync.enabled ?? '—'}).`
        setTokenNotice({ text: `Связь успешна: ${detail}`, tone: 'success' })
      } else {
        setTokenNotice({ text: data.sync.message || 'Внешний сервис не ответил на проверку — проверьте токен.', tone: 'error' })
      }
    } catch (caught) {
      setTokenNotice({ text: getErrorMessage(caught, 'Не удалось проверить связь'), tone: 'error' })
    } finally {
      setTokenActionBusy(null)
    }
  }

  const refreshTokenNow = async () => {
    setTokenActionBusy('refresh')
    setTokenNotice(null)
    try {
      await apiFetch<{ ok?: boolean; tokenExpiresAt?: string }>(
        `/api/admin/mcp/integrations/${encodeURIComponent(integration.id)}/upstream/refresh`,
        { method: 'POST', body: {}, fallbackMessage: 'Не удалось обновить токен через refresh_token' },
      )
      await onRefreshDetail()
      setTokenNotice({ text: 'Токен успешно обновлён через провайдера.', tone: 'success' })
    } catch (caught) {
      setTokenNotice({ text: getErrorMessage(caught, 'Не удалось обновить токен — возможно, потребуется войти через OAuth заново.'), tone: 'error' })
      await onRefreshDetail()
    } finally {
      setTokenActionBusy(null)
    }
  }

  const disconnectToken = async () => {
    setTokenActionBusy('disconnect')
    setTokenNotice(null)
    setDisconnectError(null)
    try {
      const data = await apiFetch<{ integration: McpIntegrationDto }>(
        `/api/admin/mcp/integrations/${encodeURIComponent(integration.id)}/upstream/disconnect`,
        { method: 'POST', body: {}, fallbackMessage: 'Не удалось отключить токен' },
      )
      applyIntegrationUpdate(data.integration)
      await onRefreshDetail()
      setDisconnectOpen(false)
      setDisconnectError(null)
      setShowRevokeServiceLink(true)
      setPendingAuthorize(null)
      setStartedAttempt(null)
      setTokenNotice({ text: 'Токен удалён с нашего сервера — прокси больше не может обращаться к внешнему сервису от вашего имени.', tone: 'success' })
    } catch (caught) {
      setDisconnectError(getErrorMessage(caught, 'Не удалось отключить токен'))
    } finally {
      setTokenActionBusy(null)
    }
  }

  const anyExchangeBusy = codeBusy || callbackCodeBusy
  const safeProviderAccessUrl = isSafeHttpsUrl(integration.providerAccessUrl)

  return (
    <section id="oauth" className="admin-card scroll-mt-6 space-y-5" aria-labelledby="oauth-title">
      <div>
        <h2 id="oauth-title" className="text-lg font-bold text-slate-950">1. Авторизация во внешнем сервисе</h2>
        <p className="admin-card-description">Укажите параметры OAuth провайдера и подключите токен внешнего сервиса. Клиенты этого инструмента никогда его не увидят.</p>
      </div>

      <div className="space-y-3 rounded-2xl bg-slate-50 p-4">
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div>
            <p className="text-xs text-slate-500">Аккаунт сервиса</p>
            <p className="mt-1 break-all text-sm font-semibold text-slate-900">{getIntegrationAccountLabel(integration)}</p>
          </div>
          <div>
            <p className="text-xs text-slate-500">Access-токен</p>
            <div className="mt-1 flex flex-wrap gap-1.5">
              {integration.upstreamAuthScheme === 'None'
                ? <Badge tone="slate">Токен не требуется</Badge>
                : integration.hasAccessToken
                  ? <Badge tone="emerald">Токен сохранён</Badge>
                  : <Badge tone="amber">Токен не подключён</Badge>}
            </div>
          </div>
          <div>
            <p className="text-xs text-slate-500">Обновление токена</p>
            <p className="mt-1 text-xs font-medium leading-5 text-slate-800">
              {integration.hasRefreshToken ? 'Авто-обновление включено' : 'Ручное обновление — авто-refresh недоступен'}
            </p>
          </div>
          <div>
            <p className="text-xs text-slate-500">Срок токена / проверка</p>
            <p className="mt-1 text-xs font-medium leading-5 text-slate-800">{formatTokenExpiresLabel(integration)}</p>
            <p className="text-[11px] text-slate-500">Проверялся: {integration.lastCheckedAt ? `${formatDateMsk(integration.lastCheckedAt)} МСК` : 'ещё не проверялся'}</p>
          </div>
        </div>
        {expiryNotice && (
          <p className="rounded-xl bg-amber-50 px-3 py-2 text-xs text-amber-900">{expiryNotice}</p>
        )}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 pt-3 text-xs">
          <div className="min-w-0">
            <span className="text-slate-500">Redirect URI для вашего OAuth-приложения у провайдера: </span>
            <code className="break-all font-mono text-slate-800">{integration.upstreamCallbackUrl}</code>
          </div>
          <CopyButton text={integration.upstreamCallbackUrl} label="Копировать callback" />
        </div>
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault()
          void saveOAuthSettings()
        }}
        className="space-y-4"
      >
        <div className="grid gap-4 lg:grid-cols-2">
          <div>
            <Input
              id="integration-oauth-client-id"
              label="Client ID (приложение OAuth)"
              value={oauthClientId}
              onChange={(e) => setOauthClientId(e.target.value)}
              autoComplete="off"
              placeholder="client_id OAuth-приложения"
            />
            <p className="mt-1 text-xs leading-5 text-slate-500">Нужен только для кнопки «Войти через OAuth». Если вставляете готовый токен ниже — можно оставить пустым.</p>
          </div>
          <div>
            <Input
              id="integration-oauth-client-secret"
              label="Client secret (необязательно, если секрет уже сохранён)"
              type="password"
              autoComplete="off"
              value={oauthClientSecret}
              disabled={clearClientSecret}
              onChange={(e) => setOauthClientSecret(e.target.value)}
              placeholder={integration.hasClientSecret ? 'Сохранён — оставьте пустым, чтобы не менять' : 'Не задан'}
            />
            <p className="mt-1 text-xs leading-5 text-slate-500">Секрет OAuth-приложения, а <strong>не токен доступа</strong> вида y0__... При вставке готового токена оставьте пустым.</p>
            {integration.hasClientSecret && (
              <label className="mt-1.5 flex min-h-11 cursor-pointer items-center gap-2 text-xs text-slate-600">
                <input
                  type="checkbox"
                  checked={clearClientSecret}
                  onChange={(e) => setClearClientSecret(e.target.checked)}
                  className="h-4 w-4 rounded border-slate-300 accent-blue-600"
                />
                Удалить сохранённый секрет (применится при сохранении)
              </label>
            )}
          </div>
          <Input
            id="integration-upstream-url"
            label="MCP URL внешнего сервера"
            value={upstreamUrl}
            onChange={(e) => setUpstreamUrl(e.target.value)}
            placeholder="https://mcp.example.com/mcp"
          />
          <div className="space-y-1">
            <label htmlFor="integration-auth-scheme" className="text-sm font-medium text-gray-700">Способ передачи токена сервису</label>
            <select
              id="integration-auth-scheme"
              className="admin-select"
              value={upstreamAuthScheme}
              onChange={(e) => setUpstreamAuthScheme(e.target.value as UpstreamAuthScheme)}
            >
              <option value="Bearer">Bearer — стандарт OAuth (большинство сервисов)</option>
              <option value="OAuth">OAuth — формат некоторых OAuth-сервисов</option>
              <option value="None">Без токена</option>
            </select>
          </div>
          <Input
            id="integration-authorize-url"
            label="Authorization URL"
            value={authorizeUrl}
            onChange={(e) => setAuthorizeUrl(e.target.value)}
            placeholder="https://auth.example.com/authorize"
          />
          <Input
            id="integration-token-url"
            label="Token URL"
            value={tokenUrl}
            onChange={(e) => setTokenUrl(e.target.value)}
            placeholder="https://auth.example.com/token"
          />
        </div>

        <div>
          <Input
            id="integration-upstream-scopes"
            label="Scopes — права через пробел (необязательно: пусто = все права приложения)"
            value={upstreamScopes}
            onChange={(e) => setUpstreamScopes(e.target.value)}
            placeholder="scope1 scope2 (или оставьте пустым)"
          />
          <p className="mt-1 text-xs leading-5 text-slate-500">Оставьте пустым, чтобы запросить все права приложения, настроенные в OAuth провайдере. Или укажите scopes через пробел.</p>
        </div>

        <details className="rounded-xl border border-slate-200 p-4">
          <summary className="flex min-h-11 cursor-pointer items-center text-sm font-semibold text-slate-900">Дополнительные настройки OAuth</summary>
          <div className="space-y-4 pt-3">
            <div>
              <Input
                id="integration-upstream-redirect-uri"
                label="Redirect URI для ручного кода (необязательно)"
                value={upstreamRedirectUri}
                onChange={(e) => setUpstreamRedirectUri(e.target.value)}
                placeholder="https://provider.example.com/verification_code"
              />
              <p className="mt-1 text-xs leading-5 text-slate-500">
                Заполняйте только если провайдер выдаёт код на своей странице вместо возврата на наш callback — например страницу кода сервиса. На обычный автоматический вход через «Войти через OAuth» это поле не влияет.
              </p>
            </div>

            <div>
              <Input
                id="integration-userinfo-url"
                label="URL профиля пользователя (необязательно)"
                value={userInfoUrl}
                onChange={(e) => setUserInfoUrl(e.target.value)}
                placeholder="https://api.example.com/userinfo"
              />
              <p className="mt-1 text-xs leading-5 text-slate-500">
                Если указать, админка покажет логин или email подключённого аккаунта. Можно оставить пустым.
              </p>
            </div>

            <div className="space-y-1">
              <label htmlFor="integration-extra-auth-params" className="text-sm font-medium text-gray-700">Дополнительные параметры входа (по одному ключ=значение в строке)</label>
              <textarea
                id="integration-extra-auth-params"
                className="admin-textarea font-mono text-xs"
                rows={2}
                value={extraAuthParams}
                onChange={(e) => setExtraAuthParams(e.target.value)}
                placeholder="access_type=offline"
              />
              <p className="text-xs leading-5 text-slate-500">
                Нужны некоторым сервисам, чтобы выдавать refresh-токен для автопродления. Стандартные поля OAuth переопределять нельзя.
              </p>
            </div>

            <div>
              <Input
                id="integration-provider-access-url"
                label="Ссылка управления доступами у провайдера (необязательно, https://)"
                value={providerAccessUrl}
                onChange={(e) => setProviderAccessUrl(e.target.value)}
                placeholder="https://example.com/account/access"
              />
              <p className="mt-1 text-xs leading-5 text-slate-500">
                Появится кнопкой после отключения токена, чтобы быстро перейти и отозвать разрешение у самого сервиса.
              </p>
            </div>

            <div>
              <Input
                id="integration-login-hint"
                label="Подсказка логина для входа (login_hint, необязательно)"
                value={loginHint}
                onChange={(e) => setLoginHint(e.target.value)}
                placeholder="user@example.com"
              />
              <p className="mt-1 text-xs leading-5 text-slate-500">Необязательно: логин или email нужного аккаунта у провайдера, чтобы сразу попасть в нужный профиль.</p>
            </div>

            <label className="flex min-h-11 cursor-pointer items-start gap-3 text-xs text-slate-700 sm:text-sm">
              <input
                type="checkbox"
                checked={forceConfirm}
                onChange={(e) => setForceConfirm(e.target.checked)}
                className="mt-0.5 h-4 w-4 shrink-0 rounded border-slate-300 accent-blue-600"
              />
              <span>Принудительно показывать выбор аккаунта и согласие при входе</span>
            </label>
            <label className="flex min-h-11 cursor-pointer items-start gap-3 text-xs text-slate-700 sm:text-sm">
              <input
                type="checkbox"
                checked={allowPrivateUpstream}
                onChange={(e) => setAllowPrivateUpstream(e.target.checked)}
                className="mt-0.5 h-4 w-4 shrink-0 rounded border-slate-300 accent-blue-600"
              />
              <span>Разрешить локальный/приватный адрес сервера (только для доверенных серверов внутри вашей сети)</span>
            </label>
          </div>
        </details>

        <div className="flex flex-wrap items-center gap-3">
          <Button type="button" variant="secondary" className="w-full sm:w-auto" onClick={() => void runDiscover()} disabled={discoverBusy || settingsBusy}>
            {discoverBusy ? 'Ищем OAuth…' : 'Подтянуть OAuth настройки автоматически'}
          </Button>
          <Button type="submit" variant="secondary" className="w-full sm:w-auto" disabled={settingsBusy}>
            {settingsBusy ? 'Сохраняем…' : 'Сохранить параметры OAuth'}
          </Button>
        </div>
        <InlineNotice notice={discoverNotice} />
        <InlineNotice notice={settingsNotice} />
      </form>

      <div className="space-y-4 rounded-2xl border border-blue-100 bg-blue-50/40 p-4 sm:p-5">
        <div>
          <h3 className="flex items-center gap-2 text-base font-semibold text-slate-950"><Key size={20} /> Подключение токена сервиса</h3>
          <p className="mt-1 text-xs leading-5 text-slate-600">
            Этот шаг подключает <strong>наш прокси к внешнему сервису</strong>. Без него ссылка для ChatGPT не вернёт данные — даже если ChatGPT уже прошёл OAuth на нашем сайте.
          </p>
        </div>

        {integration.upstreamAuthScheme === 'None' && (
          <p className="rounded-xl bg-white p-3 text-xs leading-5 text-slate-700">
            Выбран формат «Без токена» — внешний MCP вызывается без Authorization. Можно сразу перейти к блоку «2. Ручки» и нажать «Синхронизировать список».
          </p>
        )}

        <div className="grid items-start gap-4 lg:grid-cols-2">
          <div className="space-y-3 rounded-xl border border-emerald-200 bg-white p-4">
            <p className="text-sm font-semibold text-slate-950">Готовый токен доступа к сервису</p>
            <p className="text-xs leading-5 text-slate-600">
              Самый простой способ, если токен у вас уже есть. Вставьте токен доступа сервиса (например токен Яндекса вида <code className="font-mono">y0__...</code>) — <strong>это не Client secret</strong> из настроек OAuth выше.
            </p>
            <Input
              id="manual-upstream-token"
              label="Готовый токен доступа (access token)"
              type="password"
              autoComplete="off"
              value={manualToken}
              onChange={(e) => setManualToken(e.target.value)}
              placeholder="Вставьте токен — поле очистится после сохранения"
            />
            <div>
              <Input
                id="manual-upstream-refresh-token"
                label="Refresh token (необязательно — включит авто-обновление)"
                type="password"
                autoComplete="off"
                value={manualRefreshToken}
                onChange={(e) => setManualRefreshToken(e.target.value)}
                placeholder="Refresh token сервиса, если он у вас есть"
              />
              <p className="mt-1 text-xs leading-5 text-slate-500">
                Если указан — сервис получит авто-продление доступа. Если пусто — токен проработает до истечения, затем его нужно будет вставить заново.
              </p>
            </div>
            <label className="flex min-h-11 cursor-pointer items-center gap-2 text-xs text-slate-600">
              <input
                type="checkbox"
                checked={skipToolCheck}
                onChange={(e) => setSkipToolCheck(e.target.checked)}
                className="h-4 w-4 shrink-0 rounded border-slate-300 accent-blue-600"
              />
              Пропустить проверку вызовом ручки (только если сервис временно недоступен)
            </label>
            <div>
              <Button type="button" variant="primary" className="w-full sm:w-auto" onClick={() => void saveManualToken()} disabled={manualTokenBusy}>
                {manualTokenBusy ? 'Проверяем и сохраняем…' : 'Проверить и сохранить токен'}
              </Button>
            </div>
            <p className="text-xs leading-5 text-slate-500">Токен хранится в зашифрованном виде на сервере и никогда не отдаётся клиентам.</p>
          </div>

          <div className="space-y-3 rounded-xl border border-slate-200 bg-white p-4">
            <p className="text-sm font-semibold text-slate-950">Или войти через OAuth (с авто-продлением)</p>
            <p className="text-xs leading-5 text-slate-600">
              Стандартный вход OAuth с PKCE: откроется страница провайдера в новой вкладке, перед этим форма выше сохраняется автоматически. Для этого нужен <strong>свой Client ID</strong> своего OAuth-приложения и зарегистрированный в нём наш callback-адрес (показан выше под полями формы).
            </p>
            <div>
              <Button type="button" variant="primary" size="lg" className="w-full sm:w-auto" onClick={() => void startOAuth('callback')} disabled={Boolean(startBusyMode) || settingsBusy}>
                {startBusyMode === 'callback' ? 'Готовим вход…' : 'Войти через OAuth'}
              </Button>
            </div>
            <p className="text-xs leading-5 text-slate-500">
              Если провайдер вместо возврата на наш сайт покажет страницу с кодом — вставьте его в поле «Если вместо автоматического возврата…» в блоке ожидания, который появится ниже.
            </p>
          </div>
        </div>

        <InlineNotice notice={tokenNotice} />

        {pendingAuthorize && pendingAuthorize.mode === 'callback' && (
          <div className="space-y-4 rounded-xl border-2 border-blue-200 bg-white p-4">
            <div className="space-y-1">
              <p className="text-sm font-semibold text-slate-950">Ожидаем возврат от провайдера</p>
              <p className="text-xs leading-5 text-slate-600">Страница входа открыта для текущей попытки OAuth. Обычно после «Разрешить» вы вернётесь на этот сайт автоматически.</p>
            </div>

            <div className="flex flex-wrap gap-2">
              <a href={pendingAuthorize.url} target="_blank" rel="noopener noreferrer" className="focus-ring inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-xl bg-accent px-4 text-sm font-semibold text-white hover:opacity-90 sm:w-auto">
                Перейти на страницу входа провайдера → <ArrowSquareOut size={17} />
              </a>
              <Button type="button" variant="secondary" onClick={() => void checkTokenNow()} disabled={tokenActionBusy !== null || anyExchangeBusy}>
                {tokenActionBusy === 'check' ? 'Проверяем…' : 'Я вернулся — проверить подключение'}
              </Button>
            </div>

            <form onSubmit={(e) => void exchangeCallbackCode(e)} className="space-y-2.5 rounded-xl bg-slate-50 p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600">
                <span>Если вместо автоматического возврата открылась страница с кодом — вставьте его здесь (для этой ссылки входа).</span>
                <a href={pendingAuthorize.url} target="_blank" rel="noopener noreferrer" className="focus-ring inline-flex min-h-11 items-center gap-1 font-medium text-blue-700 underline underline-offset-2 sm:min-h-0">
                  Открыть страницу входа ещё раз ↗
                </a>
              </div>
              <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
                <div className="min-w-0 flex-1">
                  <Input
                    id="callback-inline-code"
                    label="Если вместо автоматического возврата открылась страница с кодом — вставьте код сюда"
                    value={callbackCode}
                    onChange={(e) => setCallbackCode(e.target.value)}
                    placeholder="Код подтверждения"
                    autoComplete="off"
                  />
                </div>
                <Button type="submit" variant="primary" className="w-full shrink-0 sm:w-auto" disabled={callbackCodeBusy || anyExchangeBusy}>
                  {callbackCodeBusy ? 'Обмениваем…' : 'Обменять этот код'}
                </Button>
              </div>
              <p className="text-xs leading-5 text-slate-500">Если вместо возврата на сайт сервис показал страницу с кодом подтверждения — вставьте его в это поле (обменяется именно текущая попытка с её параметрами PKCE).</p>
            </form>

            <Button type="button" variant="secondary" size="sm" onClick={() => { setPendingAuthorize(null); setStartedAttempt(null) }}>
              Скрыть блок ожидания
            </Button>
          </div>
        )}

        {pendingAuthorize && pendingAuthorize.mode === 'verification_code' && (
          <div className="space-y-3 rounded-xl border border-blue-200 bg-white p-4">
            <p className="text-sm font-semibold text-slate-950">Ждём код подтверждения от провайдера</p>
            <div className="flex flex-wrap gap-2">
              <a href={pendingAuthorize.url} target="_blank" rel="noopener noreferrer" className="focus-ring inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-xl bg-accent px-4 text-sm font-semibold text-white hover:opacity-90 sm:w-auto">
                Перейти на страницу входа провайдера → <ArrowSquareOut size={17} />
              </a>
              <a
                href="#manual-verification-code"
                className={secondaryLinkClass}
                onClick={() => {
                  if (manualCodeDetailsRef.current) manualCodeDetailsRef.current.open = true
                }}
              >
                Перейти к полю «2. Код подтверждения» ниже
              </a>
            </div>
            <p className="text-xs leading-5 text-slate-600">
              Скопируйте код на странице провайдера и вставьте его в блоке «Вход по коду подтверждения» ниже → «2. Код подтверждения».
            </p>
            <Button type="button" variant="secondary" size="sm" onClick={() => setPendingAuthorize(null)}>Скрыть подсказку</Button>
          </div>
        )}

        <details ref={manualCodeDetailsRef} className="rounded-xl border border-slate-200 bg-white px-4 py-2">
          <summary className="flex min-h-11 cursor-pointer items-center text-sm font-medium text-slate-900">
            Вход по коду подтверждения вручную (если сервис показывает код на своей странице)
          </summary>
          <div className="space-y-3 pb-4 pt-3">
            <p className="text-xs leading-5 text-slate-600">
              Откроется страница входа провайдера (с Redirect URI из дополнительных настроек, если оно заполнено, иначе со стандартным callback сервера). Если провайдер выдаёт код на своей странице — скопируйте его и вставьте ниже.
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <Button type="button" variant="secondary" className="w-full sm:w-auto" onClick={() => void startOAuth('verification_code')} disabled={Boolean(startBusyMode) || settingsBusy}>
                {startBusyMode === 'verification_code' ? 'Открываем…' : '1. Получить код у провайдера'}
              </Button>
              {startedAttempt && startedAttempt.flowMode === 'verification_code' && (
                <a
                  href={startedAttempt.authorizeUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="focus-ring inline-flex min-h-11 items-center gap-1.5 rounded-xl px-2 text-xs font-medium text-blue-700 underline underline-offset-2"
                >
                  Страница входа этой попытки ↗
                </a>
              )}
            </div>
            <div className="flex flex-col gap-3 pt-1 sm:flex-row sm:items-end">
              <div className="min-w-0 flex-1">
                <Input
                  id="manual-verification-code"
                  label="2. Код подтверждения"
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                  placeholder="Вставьте код подтверждения"
                  autoComplete="off"
                />
              </div>
              <Button type="button" variant="primary" className="w-full shrink-0 sm:w-auto" onClick={() => void completeManualCode()} disabled={anyExchangeBusy}>
                {codeBusy ? 'Проверяем…' : '2. Обменять код и проверить'}
              </Button>
            </div>
          </div>
        </details>

        {showRevokeServiceLink && (
          <div className="rounded-xl border border-slate-200 bg-white p-3 text-xs leading-5 text-slate-700">
            {safeProviderAccessUrl ? (
              <>
                <p>Локальные токены удалены с сервера. Полный отзыв выданного провайдеру разрешения выполняется в настройках доступа самого сервиса:</p>
                <a
                  href={integration.providerAccessUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="focus-ring mt-2 inline-flex min-h-11 items-center gap-1.5 font-medium text-blue-700 underline underline-offset-2"
                >
                  Открыть управление доступами у провайдера ↗
                </a>
              </>
            ) : (
              <p>Локальные токены удалены с сервера. Полный отзыв разрешения выполняется в настройках доступа самого сервиса.</p>
            )}
          </div>
        )}

        {integration.hasAccessToken && (
          <div className="space-y-2 border-t border-blue-100 pt-4">
            <div className="flex flex-wrap gap-2">
              <Button type="button" variant="secondary" className="w-full sm:w-auto" onClick={() => void checkTokenNow()} disabled={tokenActionBusy !== null}>
                {tokenActionBusy === 'check' ? 'Проверяем…' : 'Проверить связь сейчас'}
              </Button>
              <Button type="button" variant="secondary" className="w-full sm:w-auto" onClick={() => void refreshTokenNow()} disabled={tokenActionBusy !== null || !integration.hasRefreshToken}>
                <ArrowClockwise size={17} /> {tokenActionBusy === 'refresh' ? 'Обновляем…' : 'Обновить токен'}
              </Button>
              <Button type="button" variant="secondary" className="w-full border-red-200 text-red-700 hover:bg-red-50 sm:w-auto" onClick={() => { setDisconnectError(null); setDisconnectOpen(true) }} disabled={tokenActionBusy !== null}>
                Отключить токен
              </Button>
            </div>
            {!integration.hasRefreshToken && (
              <p className="text-xs text-slate-500">Авто-обновление доступно, когда провайдер выдал refresh token. Сейчас refresh token не сохранён — когда access token истечёт, вставьте новый токен вручную (можно сразу с refresh token) или войдите через OAuth.</p>
            )}
          </div>
        )}
      </div>

      <ConfirmDialog
        open={disconnectOpen}
        title="Отключить токен внешнего сервиса?"
        description="Сохранённые access_token и refresh_token будут удалены с сервера. Подключённые клиенты перестанут получать данные от этого внешнего сервиса, пока вы снова не подключите токен."
        confirmLabel="Отключить токен"
        busy={tokenActionBusy === 'disconnect'}
        error={disconnectError}
        onClose={() => { if (tokenActionBusy !== 'disconnect') { setDisconnectOpen(false); setDisconnectError(null) } }}
        onConfirm={() => void disconnectToken()}
      />
    </section>
  )
}
