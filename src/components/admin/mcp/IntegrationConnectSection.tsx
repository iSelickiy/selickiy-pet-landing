'use client'

import Link from 'next/link'
import { useEffect, useRef, useState } from 'react'
import { ArrowSquareOut, Eye, EyeSlash, Key } from '@phosphor-icons/react'
import Button from '@/components/ui/Button'
import StatusMessage from '@/components/admin/StatusMessage'
import type { McpIntegrationDto } from '@/lib/mcp/types'
import { apiFetch, copyTextToClipboard, getErrorMessage } from './api'
import CopyButton from './CopyButton'
import { buildCurlExample, formatDateMsk } from './helpers'
import type { PublicOAuthConfig } from './types'

export default function IntegrationConnectSection({
  integration,
  oauthConfig,
}: {
  integration: McpIntegrationDto
  oauthConfig: PublicOAuthConfig
}) {
  const [scopeRead, setScopeRead] = useState(true)
  const [scopeWrite, setScopeWrite] = useState(false)
  const scopesValue = [scopeRead ? 'mcp:read' : null, scopeWrite ? 'mcp:write' : null].filter(Boolean).join(' ')

  const [tempToken, setTempToken] = useState<{ accessToken: string; expiresAt: string } | null>(null)
  const [tempBusy, setTempBusy] = useState(false)
  const [tempShowValue, setTempShowValue] = useState(false)
  const [curlCopied, setCurlCopied] = useState(false)
  const [tempError, setTempError] = useState<string | null>(null)
  const curlTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const [manualClient, setManualClient] = useState<{ clientId: string; clientName: string; redirectUris: string[] } | null>(null)
  const [manualClientBusy, setManualClientBusy] = useState(false)
  const [manualClientError, setManualClientError] = useState<string | null>(null)

  useEffect(() => {
    return () => {
      if (curlTimerRef.current) clearTimeout(curlTimerRef.current)
    }
  }, [])

  const mintTempToken = async () => {
    setTempBusy(true)
    setTempError(null)
    setCurlCopied(false)
    try {
      const data = await apiFetch<{ accessToken: string; expiresAt: string }>('/api/admin/mcp/test-token', {
        method: 'POST',
        body: { integrationId: integration.id, scopes: ['mcp:read'], ttlSeconds: 900 },
        fallbackMessage: 'Не удалось создать временный токен',
      })
      setTempToken({ accessToken: data.accessToken, expiresAt: data.expiresAt })
      setTempShowValue(false)
    } catch (caught) {
      setTempError(getErrorMessage(caught, 'Не удалось создать временный токен'))
    } finally {
      setTempBusy(false)
    }
  }

  const copyCommandWithToken = async () => {
    if (!tempToken) return
    const ok = await copyTextToClipboard(buildCurlExample(integration.mcpUrl, tempToken.accessToken))
    if (ok) {
      setCurlCopied(true)
      if (curlTimerRef.current) clearTimeout(curlTimerRef.current)
      curlTimerRef.current = setTimeout(() => setCurlCopied(false), 3000)
    } else {
      setTempError('Не удалось скопировать автоматически — выделите команду и скопируйте вручную.')
    }
  }

  const createChatGptClient = async () => {
    setManualClientBusy(true)
    setManualClientError(null)
    try {
      const data = await apiFetch<{ client: { clientId: string; clientName: string; redirectUris: string[] } }>('/api/admin/mcp/clients', {
        method: 'POST',
        body: {
          clientName: `ChatGPT (${integration.name})`,
          redirectUris: ['https://chatgpt.com/connector_platform_oauth_redirect'],
          tokenEndpointAuthMethod: 'none',
        },
        fallbackMessage: 'Не удалось создать клиента для ChatGPT',
      })
      setManualClient({
        clientId: data.client.clientId,
        clientName: data.client.clientName,
        redirectUris: Array.isArray(data.client.redirectUris) ? data.client.redirectUris : ['https://chatgpt.com/connector_platform_oauth_redirect'],
      })
    } catch (caught) {
      setManualClientError(getErrorMessage(caught, 'Не удалось создать клиента для ChatGPT'))
    } finally {
      setManualClientBusy(false)
    }
  }

  const oauthRows = [
    { label: 'Authorization URL', value: oauthConfig.authorizationUrl },
    { label: 'Token URL', value: oauthConfig.tokenUrl },
    ...(oauthConfig.registrationUrl ? [{ label: 'Registration URL (DCR)', value: oauthConfig.registrationUrl }] : []),
    { label: 'Token endpoint auth method', value: 'none' },
    { label: 'Resource', value: integration.mcpUrl },
    ...(scopesValue ? [{ label: 'Scopes', value: scopesValue }] : []),
  ]

  return (
    <section id="connect" className="admin-card scroll-mt-6 space-y-5" aria-labelledby="connect-title">
      <div>
        <h2 id="connect-title" className="text-lg font-bold text-slate-950">3. Ссылка для ChatGPT и клиентов</h2>
        <p className="admin-card-description">Добавьте этот адрес в ChatGPT или другой MCP-клиент — клиент получит собственный OAuth-токен и никогда не увидит токен подключённого сервиса.</p>
      </div>

      {integration.upstreamAuthScheme !== 'None' && !integration.hasAccessToken && (
        <div role="alert" className="rounded-2xl border border-amber-300 bg-amber-50 p-4 text-sm leading-6 text-amber-950">
          <p className="font-semibold">Токен внешнего сервиса ещё не подключён — ссылка для ChatGPT пока не отдаст данные.</p>
          <p className="mt-1 text-xs leading-5 text-amber-900 sm:text-sm">
            OAuth в ChatGPT авторизует приложение только на нашем прокси, но сам прокси пока не может обратиться к сервису без его токена.
            Сначала откройте блок <a href="#oauth" className="font-semibold text-blue-800 underline underline-offset-2">«1. Авторизация во внешнем сервисе»</a> выше и вставьте готовый токен в открытое поле «Готовый токен доступа к сервису» (или нажмите «Войти через OAuth» со своим Client ID).
          </p>
        </div>
      )}

      <div className="space-y-3 rounded-2xl border border-blue-100 bg-blue-50/50 p-4">
        <code className="block break-all font-mono text-sm font-semibold text-slate-950 sm:text-base">{integration.mcpUrl}</code>
        <div className="flex flex-wrap items-center gap-3">
          <CopyButton text={integration.mcpUrl} label="Скопировать ссылку MCP" variant="primary" size="md" />
          {!integration.enabled && (
            <span className="text-xs font-medium text-amber-800">Внимание: прокси сейчас выключен — клиенты получат ошибку, пока вы не включите его в шапке страницы.</span>
          )}
        </div>
        <p className="text-xs text-slate-500">Используйте именно этот адрес без <code className="font-mono">www</code> и без слеша в конце.</p>
      </div>

      <div>
        <h3 className="text-sm font-semibold text-slate-900">Как добавить в ChatGPT</h3>
        <ol className="mt-3 space-y-2.5">
          {[
            <>Откройте <a href="https://chatgpt.com/plugins" target="_blank" rel="noopener noreferrer" className="focus-ring inline-flex items-center gap-1 font-medium text-blue-700 underline underline-offset-2">ChatGPT Plugins <ArrowSquareOut size={13} /></a>.</>,
            <>Нажмите <strong>«+» → «Add custom MCP server»</strong>.</>,
            <>Введите удобное имя (например название вашего инструмента) и вставьте URL выше.</>,
            <>В поле авторизации выберите строго <strong>OAuth</strong> (не «No authentication» и не «OAuth or no authentication»).</>,
            <>Подтвердите создание («I understand and want to continue» → «Create as a plugin»), затем в окне нашего сайта нажмите <strong>«Разрешить доступ»</strong> (если вы уже вошли в админку — вводить пароль повторно не придётся). В новом чате упомяните плагин через <code className="font-mono">@</code>. <span className="mt-1 block text-xs leading-5 text-slate-600">По умолчанию выдаётся только чтение данных. Если вам нужны изменения — на нашем экране согласия перед нажатием «Разрешить доступ» отметьте галочку «Изменение данных» (<code className="font-mono">mcp:write</code>). Либо заранее укажите оба права в блоке «Расширенные настройки OAuth» ниже.</span></>,
          ].map((content, index) => (
            <li key={index} className="flex items-start gap-3 text-sm leading-6 text-slate-700">
              <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-slate-100 text-xs font-semibold text-slate-700">{index + 1}</span>
              <span className="min-w-0">{content}</span>
            </li>
          ))}
        </ol>
      </div>

      <details className="rounded-xl border border-slate-200 bg-slate-50/50 px-4 py-2">
        <summary className="flex min-h-11 cursor-pointer items-center text-sm font-medium text-slate-900">Расширенные настройки OAuth в ChatGPT (если форма попросит вручную)</summary>
        <div className="space-y-4 pb-3 pt-2">
          <div className="flex flex-wrap gap-4 rounded-xl bg-white p-3">
            <label className="flex min-h-11 cursor-pointer items-center gap-2 text-xs font-medium text-slate-800">
              <input
                type="checkbox"
                checked={scopeRead}
                onChange={(e) => setScopeRead(e.target.checked)}
                className="h-4 w-4 rounded border-slate-300 accent-blue-600"
              />
              Чтение (<code className="font-mono">mcp:read</code>)
            </label>
            <label className="flex min-h-11 cursor-pointer items-center gap-2 text-xs font-medium text-slate-800">
              <input
                type="checkbox"
                checked={scopeWrite}
                onChange={(e) => setScopeWrite(e.target.checked)}
                className="h-4 w-4 rounded border-slate-300 accent-blue-600"
              />
              Изменения (<code className="font-mono">mcp:write</code>)
            </label>
          </div>

          {!scopesValue && (
            <p role="status" className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs font-medium text-amber-900">
              Выберите хотя бы одно право. Строка Scopes сейчас скрыта, чтобы вы случайно не скопировали неверное значение. Если клиент при подключении не передаст scope, наш экран согласия предложит чтение (<code className="font-mono">mcp:read</code>).
            </p>
          )}

          <ul className="space-y-2">
            {oauthRows.map((row) => (
              <li key={row.label} className="flex flex-col justify-between gap-2 rounded-xl bg-white p-3 sm:flex-row sm:items-center">
                <div className="min-w-0">
                  <p className="text-xs font-medium text-slate-500">{row.label}</p>
                  <code className="mt-0.5 block break-all font-mono text-xs text-slate-900">{row.value}</code>
                </div>
                <CopyButton text={row.value} />
              </li>
            ))}
          </ul>

          <p className="text-xs leading-5 text-slate-600">
            При автоматической регистрации (OAuth + DCR) ничего дополнительно настраивать не нужно. Если вы выбрали ручную регистрацию клиента (provided) в ChatGPT — скопируйте callback URL со страницы подключения ChatGPT (обычно <code className="break-all font-mono">https://chatgpt.com/connector_platform_oauth_redirect</code> или <code className="break-all font-mono">https://chatgpt.com/connector/oauth/...</code>) и добавьте его в Redirect URIs вашего клиента на главной <Link href="/admin/mcp#clients" className="font-medium text-blue-700 underline underline-offset-2">/admin/mcp#clients</Link>.
          </p>

          <div className="space-y-3 rounded-xl border border-slate-200 bg-white p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs font-medium text-slate-800">Ручное подключение без секрета (Client ID + PKCE):</p>
              <Button type="button" variant="secondary" size="sm" className="w-full sm:w-auto" onClick={() => void createChatGptClient()} disabled={manualClientBusy}>
                {manualClientBusy ? 'Создаём…' : 'Создать готового клиента для ChatGPT'}
              </Button>
            </div>
            <StatusMessage message={manualClientError} tone="error" />
            {manualClient && (
              <div className="space-y-2 rounded-xl bg-emerald-50/70 p-3 text-xs">
                <p className="font-medium text-emerald-900">Клиент «{manualClient.clientName}» готов (public client без секрета + PKCE)</p>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-slate-600">Client ID:</span>
                  <code className="break-all font-mono text-slate-900">{manualClient.clientId}</code>
                  <CopyButton text={manualClient.clientId} label="Копировать client_id" />
                </div>
                <p className="rounded-lg bg-white p-2.5 leading-5 text-slate-700">
                  Client Secret в ChatGPT оставьте пустым и выберите метод авторизации <code className="font-mono">none</code> (без секрета) — этот клиент создан как публичный с PKCE. Не вставляйте сюда любой случайный секрет: сервер его отклонит (<code className="font-mono">invalid_client</code>).
                </p>
                <p className="leading-5 text-slate-600">
                  Уже зарегистрирован Redirect URI: <code className="break-all font-mono">{manualClient.redirectUris.join(', ')}</code>. Если ChatGPT в форме показал другой callback с <code className="font-mono">callback_id</code> — добавьте его в Redirect URIs этого клиента на странице <Link href="/admin/mcp#clients" className="font-medium text-blue-700 underline underline-offset-2">/admin/mcp#clients</Link> («Имя и Redirect URIs клиента»).
                </p>
              </div>
            )}
          </div>
        </div>
      </details>

      <div className="space-y-3 border-t border-slate-100 pt-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="text-sm font-medium text-slate-900">Проверка через терминал (curl)</p>
            <p className="text-xs text-slate-500">Создаст отдельный временный токен только с правом чтения <code className="font-mono">mcp:read</code> на 15 минут.</p>
          </div>
          <Button type="button" variant="secondary" className="w-full sm:w-auto" onClick={() => void mintTempToken()} disabled={tempBusy}>
            <Key size={17} /> {tempBusy ? 'Выпускаем…' : 'Временный токен для проверки через curl (15 минут)'}
          </Button>
        </div>
        <StatusMessage message={tempError} tone="error" />

        {tempToken && (
          <div className="space-y-3 rounded-2xl border border-amber-300 bg-amber-50/50 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-sm font-semibold text-slate-900">Временный токен (истечёт в {formatDateMsk(tempToken.expiresAt)} МСК) — показывается один раз</p>
              <Button type="button" variant="secondary" size="sm" className="shrink-0" onClick={() => setTempToken(null)}>Скрыть токен</Button>
            </div>
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <input
                type={tempShowValue ? 'text' : 'password'}
                value={tempToken.accessToken}
                readOnly
                autoComplete="off"
                aria-label="Временный токен доступа"
                className="min-h-11 min-w-0 flex-1 rounded-xl border border-gray-300 bg-white px-3 py-2 font-mono text-xs text-slate-900"
              />
              <div className="flex flex-wrap gap-2">
                <Button type="button" variant="secondary" size="sm" onClick={() => setTempShowValue((v) => !v)}>
                  {tempShowValue ? <EyeSlash size={15} /> : <Eye size={15} />} {tempShowValue ? 'Скрыть' : 'Показать'}
                </Button>
                <CopyButton text={tempToken.accessToken} label="Копировать токен" />
              </div>
            </div>
            <div>
              <p className="mb-1.5 text-xs font-medium text-slate-700">Команда проверки (на экране с переменной <code className="font-mono">$MCP_TOKEN</code>, без токена в открытом виде):</p>
              <pre className="overflow-x-auto whitespace-pre rounded-xl bg-slate-950 p-3 text-xs text-slate-100">{buildCurlExample(integration.mcpUrl)}</pre>
              <p className="mt-2 text-xs leading-5 text-slate-600">
                Чтобы запустить в терминале: задайте переменную <code className="font-mono">export MCP_TOKEN=&apos;сюда_вставьте_токен&apos;</code> и выполните команду выше — либо нажмите кнопку ниже, чтобы скопировать готовую команду с подставленным токеном.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <Button type="button" variant="primary" size="sm" onClick={() => void copyCommandWithToken()}>Скопировать команду с токеном</Button>
              {curlCopied && <span role="status" className="text-xs font-medium text-emerald-700">Готовая команда скопирована. Не пересылайте её третьим лицам — она содержит токен.</span>}
            </div>
          </div>
        )}
      </div>
    </section>
  )
}
