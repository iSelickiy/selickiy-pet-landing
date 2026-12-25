'use client'

import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useState } from 'react'
import { PlugsConnected } from '@phosphor-icons/react'
import Button from '@/components/ui/Button'
import Input from '@/components/ui/Input'
import PageHeader from '@/components/admin/PageHeader'
import StatusMessage from '@/components/admin/StatusMessage'
import { OAUTH_FORM_TEMPLATES, getFormTemplateByKey } from '@/lib/mcp/formTemplates'
import type { McpIntegrationDto, UpstreamAuthScheme } from '@/lib/mcp/types'
import { ApiClientError, apiFetch, getErrorMessage } from './api'
import CopyButton from './CopyButton'
import {
  applyTemplateToFormValues,
  createBlankOAuthFormValues,
  isSafeHttpsUrl,
  type OAuthFormValues,
} from './helpers'

const secondaryLinkClass = 'focus-ring inline-flex min-h-11 items-center justify-center gap-2 rounded-xl border border-gray-300 bg-white px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50'

const SLUG_REGEX = /^[a-z0-9][a-z0-9-]{0,62}$/

const INLINE_ERROR_FIELDS = new Set([
  'name',
  'description',
  'slug',
  'upstreamUrl',
  'upstreamAuthScheme',
  'oauthClientId',
  'oauthClientSecret',
  'authorizeUrl',
  'tokenUrl',
  'upstreamScopes',
  'upstreamRedirectUri',
  'userInfoUrl',
  'extraAuthParams',
  'providerAccessUrl',
  'loginHint',
])

type DiscoverResponse = {
  found: boolean
  authorizeUrl?: string
  tokenUrl?: string
  registrationUrl?: string
  userInfoUrl?: string
  scopes?: string[]
  message?: string
}

export default function McpNewClient({ callbackUrl }: { callbackUrl: string }) {
  const router = useRouter()

  const [selectedTemplateKey, setSelectedTemplateKey] = useState('manual')
  const [form, setForm] = useState<OAuthFormValues>(() => createBlankOAuthFormValues())
  const [slug, setSlug] = useState('')

  const [busy, setBusy] = useState(false)
  const [discoverBusy, setDiscoverBusy] = useState(false)
  const [discoverNotice, setDiscoverNotice] = useState<{ text: string; tone: 'found' | 'not-found' } | null>(null)
  const [discoverError, setDiscoverError] = useState<string | null>(null)
  const [formError, setFormError] = useState<string | null>(null)
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({})

  const selectedTemplate = getFormTemplateByKey(selectedTemplateKey)
  const activeTemplate = selectedTemplate && selectedTemplate.key !== 'manual' ? selectedTemplate : null

  const clearFieldError = (key: string) => {
    setFieldErrors((prev) => {
      if (!(key in prev)) return prev
      const next = { ...prev }
      delete next[key]
      return next
    })
  }

  const setField = <K extends keyof OAuthFormValues>(key: K, value: OAuthFormValues[K]) => {
    setForm((prev) => ({ ...prev, [key]: value }))
    clearFieldError(key)
  }

  const handleTemplateChange = (key: string) => {
    setSelectedTemplateKey(key)
    setForm(applyTemplateToFormValues(key))
    setFieldErrors({})
    setFormError(null)
    setDiscoverNotice(null)
    setDiscoverError(null)
  }

  const runDiscover = async () => {
    setDiscoverNotice(null)
    setDiscoverError(null)
    if (!form.upstreamUrl.trim()) {
      setFieldErrors((prev) => ({ ...prev, upstreamUrl: 'Сначала введите MCP URL сервера' }))
      setDiscoverError('Сначала введите MCP URL сервера')
      return
    }
    clearFieldError('upstreamUrl')
    setDiscoverBusy(true)
    try {
      const data = await apiFetch<DiscoverResponse>('/api/admin/mcp/discover', {
        method: 'POST',
        body: { upstreamUrl: form.upstreamUrl.trim(), allowPrivate: form.allowPrivateUpstream },
        fallbackMessage: 'Не удалось выполнить автоматический поиск OAuth-адресов',
      })
      if (data.found) {
        const hasScopes = Array.isArray(data.scopes) && data.scopes.length > 0
        setForm((prev) => ({
          ...prev,
          ...(typeof data.authorizeUrl === 'string' && data.authorizeUrl.trim() ? { authorizeUrl: data.authorizeUrl.trim() } : {}),
          ...(typeof data.tokenUrl === 'string' && data.tokenUrl.trim() ? { tokenUrl: data.tokenUrl.trim() } : {}),
          ...(typeof data.userInfoUrl === 'string' && data.userInfoUrl.trim() ? { userInfoUrl: data.userInfoUrl.trim() } : {}),
          ...(hasScopes ? { upstreamScopes: (data.scopes as string[]).join(' ') } : {}),
        }))
        const message = data.message || 'OAuth-адреса найдены и подставлены в поля формы.'
        const scopesNote = hasScopes
          ? ''
          : ' Поле Scopes не изменялось: служебные права не подставляются, чтобы не мешать выдаче токена (пусто = все права приложения).'
        setDiscoverNotice({
          text: `${message}${scopesNote} Значения подставлены только в эту форму — проверьте их и нажмите «Создать инструмент».`,
          tone: 'found',
        })
      } else {
        setDiscoverNotice({
          text: `${data.message || 'Автоматический поиск не нашёл OAuth-метаданные по этому адресу.'} Вы можете вписать Authorization URL и Token URL вручную ниже.`,
          tone: 'not-found',
        })
      }
    } catch (caught) {
      setDiscoverError(getErrorMessage(caught, 'Не удалось подтянуть OAuth адреса автоматически — попробуйте ввести их вручную.'))
    } finally {
      setDiscoverBusy(false)
    }
  }

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault()
    setFormError(null)
    setFieldErrors({})

    const nextFieldErrors: Record<string, string> = {}
    if (!form.name.trim()) nextFieldErrors.name = 'Укажите название инструмента.'
    if (!form.upstreamUrl.trim()) nextFieldErrors.upstreamUrl = 'Укажите MCP URL внешнего сервера.'
    const trimmedSlug = slug.trim()
    if (trimmedSlug && !SLUG_REGEX.test(trimmedSlug)) {
      nextFieldErrors.slug = 'Slug должен начинаться с латинской буквы или цифры и содержать только a-z, 0-9 и дефис (до 63 символов).'
    }
    if (Object.keys(nextFieldErrors).length > 0) {
      setFieldErrors(nextFieldErrors)
      setFormError('Проверьте выделенные поля формы.')
      return
    }

    setBusy(true)
    try {
      const data = await apiFetch<{ integration: McpIntegrationDto }>('/api/admin/mcp/integrations', {
        method: 'POST',
        body: {
          name: form.name.trim(),
          description: form.description.trim(),
          ...(trimmedSlug ? { slug: trimmedSlug } : {}),
          upstreamUrl: form.upstreamUrl.trim(),
          upstreamAuthScheme: form.upstreamAuthScheme,
          oauthClientId: form.oauthClientId.trim(),
          ...(form.oauthClientSecret.trim() ? { oauthClientSecret: form.oauthClientSecret } : {}),
          authorizeUrl: form.authorizeUrl.trim(),
          tokenUrl: form.tokenUrl.trim(),
          upstreamScopes: form.upstreamScopes.trim(),
          upstreamRedirectUri: form.upstreamRedirectUri.trim(),
          userInfoUrl: form.userInfoUrl.trim(),
          extraAuthParams: form.extraAuthParams,
          providerAccessUrl: form.providerAccessUrl.trim(),
          loginHint: form.loginHint.trim(),
          forceConfirm: form.forceConfirm,
          allowPrivateUpstream: form.allowPrivateUpstream,
          enabled: false,
        },
        fallbackMessage: 'Не удалось создать инструмент',
      })
      router.push(`/admin/mcp/${encodeURIComponent(data.integration.id)}`)
    } catch (caught) {
      if (caught instanceof ApiClientError && caught.fields) {
        setFieldErrors(caught.fields)
      }
      setFormError(getErrorMessage(caught, 'Не удалось создать инструмент'))
      setBusy(false)
    }
  }

  const extraFieldErrors = Object.entries(fieldErrors).filter(([key]) => !INLINE_ERROR_FIELDS.has(key))

  return (
    <div className="space-y-6">
      <PageHeader
        title="Добавить инструмент"
        description="Подключите любой внешний MCP-сервер: заполните поля вручную или выберите подсказку — любое значение можно изменить перед созданием."
        action={<Link href="/admin/mcp" className={secondaryLinkClass}>← Все инструменты</Link>}
      />

      <section className="admin-card space-y-5" aria-labelledby="new-tool-form-title">
        <div className="flex items-center gap-3">
          <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-slate-100 text-slate-700">
            <PlugsConnected size={24} />
          </div>
          <div>
            <h2 id="new-tool-form-title" className="text-lg font-bold text-slate-950">Новый инструмент</h2>
            <p className="text-sm text-slate-500">После создания вы перейдёте на страницу подключения, где можно войти через OAuth и выбрать ручки.</p>
          </div>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-5" noValidate>
          <div className="space-y-3 rounded-xl border border-slate-200 bg-slate-50/60 p-4">
            <div className="space-y-1.5">
              <label htmlFor="oauth-form-template" className="text-sm font-medium text-gray-700">Подсказка для заполнения (необязательно)</label>
              <select
                id="oauth-form-template"
                className="admin-select"
                value={selectedTemplateKey}
                onChange={(e) => handleTemplateChange(e.target.value)}
              >
                {OAUTH_FORM_TEMPLATES.map((template) => (
                  <option key={template.key} value={template.key}>{template.label}</option>
                ))}
              </select>
            </div>

            {activeTemplate && (
              <div className="space-y-2 rounded-xl border border-blue-100 bg-blue-50 p-3.5 text-xs leading-5 text-blue-950 sm:text-sm">
                {activeTemplate.helpText && <p>{activeTemplate.helpText}</p>}
                <div className="flex flex-wrap items-center gap-x-5 gap-y-1">
                  {isSafeHttpsUrl(activeTemplate.helpUrl) && (
                    <a
                      href={activeTemplate.helpUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="focus-ring inline-flex min-h-11 items-center font-medium text-blue-700 underline underline-offset-2 sm:min-h-0"
                    >
                      Документация / где взять параметры ↗
                    </a>
                  )}
                  {isSafeHttpsUrl(activeTemplate.tokenHelpUrl) && (
                    <a
                      href={activeTemplate.tokenHelpUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="focus-ring inline-flex min-h-11 items-center font-semibold text-blue-800 underline underline-offset-2 sm:min-h-0"
                    >
                      {activeTemplate.tokenHelpLabel || 'Получить готовый токен у провайдера ↗'}
                    </a>
                  )}
                </div>
                <p className="text-xs text-slate-600">Это просто подставленные в поля значения — проверьте и поменяйте любое из них перед созданием.</p>
              </div>
            )}
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <Input
                id="new-tool-name"
                label="Название инструмента"
                value={form.name}
                onChange={(e) => setField('name', e.target.value)}
                placeholder="Например: Моя почта, Диск команды, Внутренний задачник"
                maxLength={80}
                error={fieldErrors.name}
                required
              />
              <p className="mt-1 text-xs text-slate-500">Свободное название, которое вы будете видеть в списке инструментов.</p>
            </div>
            <div>
              <Input
                id="new-tool-description"
                label="Короткое описание (необязательно)"
                value={form.description}
                onChange={(e) => setField('description', e.target.value)}
                placeholder="Например: задачи и проекты команды"
                maxLength={300}
                error={fieldErrors.description}
              />
              <p className="mt-1 text-xs text-slate-500">Пара слов о том, что делает этот инструмент.</p>
            </div>
          </div>

          <div>
            <Input
              id="new-tool-upstream-url"
              label="MCP URL внешнего сервера"
              value={form.upstreamUrl}
              onChange={(e) => setField('upstreamUrl', e.target.value)}
              placeholder="https://example.com/mcp"
              error={fieldErrors.upstreamUrl}
              required
            />
            <p className="mt-1 text-xs text-slate-500">Адрес MCP-сервера, который вы хотите подключить</p>
          </div>

          <div>
            <Input
              id="new-tool-slug"
              label="Slug в ссылке подключения (необязательно)"
              value={slug}
              onChange={(e) => {
                setSlug(e.target.value)
                clearFieldError('slug')
              }}
              placeholder="my-tool"
              maxLength={63}
              autoComplete="off"
              error={fieldErrors.slug}
            />
            <p className="mt-1 text-xs text-slate-500">Латиница, цифры и дефисы. Если оставить пустым — сформируется из названия автоматически</p>
          </div>

          <div className="space-y-1">
            <label htmlFor="new-tool-auth-scheme" className="text-sm font-medium text-gray-700">Способ передачи токена сервису</label>
            <select
              id="new-tool-auth-scheme"
              className="admin-select"
              value={form.upstreamAuthScheme}
              onChange={(e) => setField('upstreamAuthScheme', e.target.value as UpstreamAuthScheme)}
            >
              <option value="Bearer">Bearer (стандарт OAuth — для большинства сервисов)</option>
              <option value="OAuth">OAuth (формат некоторых OAuth-сервисов)</option>
              <option value="None">Без токена (публичный сервер)</option>
            </select>
            {fieldErrors.upstreamAuthScheme && <p className="text-xs text-red-600">{fieldErrors.upstreamAuthScheme}</p>}
            <p className="text-xs text-slate-500">Так заголовок Authorization уйдёт во внешний сервис при вызове ручек. Не уверены — оставьте Bearer.</p>
          </div>

          <div className="space-y-3">
            <h3 className="text-sm font-semibold text-slate-900">Данные OAuth-приложения (не токен доступа)</h3>
            <p className="text-xs leading-5 text-slate-500">Приложение у провайдера (кабинет разработчика сервиса), от имени которого будет выполняться вход.</p>
            <p className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2.5 text-xs leading-5 text-amber-900">
              <strong>Важно:</strong> сюда НЕ вставляйте токен доступа вида <code className="font-mono">y0__...</code> — ни в Client secret, ни в Client ID.
              Если у вас уже есть готовый токен сервиса, оставьте оба поля пустыми: после создания инструмента вставьте токен в открытый блок <strong>«Готовый токен доступа к сервису»</strong>.
            </p>
            <div className="grid gap-4 sm:grid-cols-2">
              <Input
                id="new-tool-client-id"
                label="Client ID"
                value={form.oauthClientId}
                onChange={(e) => setField('oauthClientId', e.target.value)}
                autoComplete="off"
                placeholder="ID приложения у провайдера"
                error={fieldErrors.oauthClientId}
              />
              <Input
                id="new-tool-client-secret"
                label="Client secret (необязательно, если вход только по PKCE)"
                type="password"
                autoComplete="off"
                value={form.oauthClientSecret}
                onChange={(e) => setField('oauthClientSecret', e.target.value)}
                placeholder="Секрет приложения, если он используется"
                error={fieldErrors.oauthClientSecret}
              />
            </div>
          </div>

          <div className="space-y-4 rounded-xl border border-slate-200 p-4">
            <div className="space-y-1">
              <h3 className="text-sm font-semibold text-slate-900">Адреса OAuth (можно найти автоматически или вписать вручную)</h3>
              <p className="text-xs text-slate-500">Адреса страницы входа и получения токена у вашего провайдера.</p>
            </div>

            <div className="space-y-2">
              <div>
                <Button type="button" variant="secondary" onClick={() => void runDiscover()} disabled={discoverBusy || busy}>
                  {discoverBusy ? 'Ищем OAuth адреса…' : 'Найти OAuth адреса автоматически'}
                </Button>
              </div>
              {discoverError && (
                <p role="alert" className="rounded-xl bg-amber-50 px-3 py-2 text-xs leading-5 text-amber-900">{discoverError}</p>
              )}
              {discoverNotice && (
                <p
                  role="status"
                  className={`rounded-xl px-3 py-2.5 text-xs leading-5 sm:text-sm ${
                    discoverNotice.tone === 'found'
                      ? 'bg-emerald-50 text-emerald-900'
                      : 'bg-amber-50 text-amber-900'
                  }`}
                >
                  {discoverNotice.text}
                </p>
              )}
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <Input
                id="new-tool-authorize-url"
                label="Authorization URL"
                value={form.authorizeUrl}
                onChange={(e) => setField('authorizeUrl', e.target.value)}
                placeholder="https://auth.example.com/authorize"
                error={fieldErrors.authorizeUrl}
              />
              <Input
                id="new-tool-token-url"
                label="Token URL"
                value={form.tokenUrl}
                onChange={(e) => setField('tokenUrl', e.target.value)}
                placeholder="https://auth.example.com/token"
                error={fieldErrors.tokenUrl}
              />
            </div>

            <div>
              <Input
                id="new-tool-upstream-scopes"
                label="Scopes — права через пробел (необязательно: пусто = все права приложения)"
                value={form.upstreamScopes}
                onChange={(e) => setField('upstreamScopes', e.target.value)}
                placeholder="scope1 scope2 (или оставьте пустым)"
                error={fieldErrors.upstreamScopes}
              />
              <p className="mt-1 text-xs text-slate-500">Если сервис сам задаёт набор прав в кабинете приложения, поле можно оставить пустым.</p>
            </div>
          </div>

          <div className="space-y-2 rounded-xl border border-slate-200 bg-slate-50 p-4">
            <p className="text-sm font-semibold text-slate-900">Автоматический возврат после входа</p>
            {callbackUrl ? (
              <>
                <div className="flex flex-wrap items-center gap-2">
                  <code className="break-all rounded-lg bg-white px-2.5 py-1.5 font-mono text-xs text-slate-900 sm:text-sm">{callbackUrl}</code>
                  <CopyButton text={callbackUrl} label="Копировать callback" />
                </div>
                <p className="text-xs leading-5 text-slate-600">
                  Укажите этот адрес в настройках Redirect URI вашего OAuth-приложения у провайдера — тогда после подтверждения доступа браузер вернётся прямо в админку автоматически.
                </p>
              </>
            ) : (
              <p className="text-xs leading-5 text-amber-800">
                Адрес обратного вызова пока не определён — проверьте настройку NEXTAUTH_URL на сервере. Создать инструмент можно и сейчас: актуальный адрес callback появится в его карточке после исправления конфигурации.
              </p>
            )}
          </div>

          <details className="rounded-xl border border-slate-200 p-4">
            <summary className="flex min-h-11 cursor-pointer items-center text-sm font-semibold text-slate-900">Дополнительные настройки OAuth (необязательно)</summary>
            <div className="space-y-4 pt-3">
              <div>
                <Input
                  id="new-tool-upstream-redirect-uri"
                  label="Redirect URI для ручного кода (необязательно)"
                  value={form.upstreamRedirectUri}
                  onChange={(e) => setField('upstreamRedirectUri', e.target.value)}
                  placeholder="https://provider.example.com/verification_code"
                  error={fieldErrors.upstreamRedirectUri}
                />
                <p className="mt-1 text-xs leading-5 text-slate-500">
                  Заполняйте только если провайдер выдаёт код на своей странице вместо возврата на наш callback — например страницу кода сервиса. На обычный автоматический вход через «Войти через OAuth» это поле не влияет.
                </p>
              </div>

              <div>
                <Input
                  id="new-tool-userinfo-url"
                  label="URL профиля пользователя (необязательно)"
                  value={form.userInfoUrl}
                  onChange={(e) => setField('userInfoUrl', e.target.value)}
                  placeholder="https://api.example.com/userinfo"
                  error={fieldErrors.userInfoUrl}
                />
                <p className="mt-1 text-xs leading-5 text-slate-500">
                  Если указать, админка покажет логин или email подключённого аккаунта. Можно оставить пустым.
                </p>
              </div>

              <div className="space-y-1">
                <label htmlFor="new-tool-extra-auth-params" className="text-sm font-medium text-gray-700">Дополнительные параметры входа (по одному ключ=значение в строке)</label>
                <textarea
                  id="new-tool-extra-auth-params"
                  className={`admin-textarea font-mono text-xs ${fieldErrors.extraAuthParams ? 'border-red-500' : ''}`}
                  rows={2}
                  value={form.extraAuthParams}
                  onChange={(e) => setField('extraAuthParams', e.target.value)}
                  placeholder="access_type=offline"
                  aria-invalid={Boolean(fieldErrors.extraAuthParams)}
                />
                {fieldErrors.extraAuthParams && <p className="text-xs text-red-600">{fieldErrors.extraAuthParams}</p>}
                <p className="text-xs leading-5 text-slate-500">
                  Нужны некоторым сервисам, чтобы выдавать refresh-токен для автопродления. Стандартные поля OAuth переопределять нельзя.
                </p>
              </div>

              <div>
                <Input
                  id="new-tool-provider-access-url"
                  label="Ссылка управления доступами у провайдера (необязательно, https://)"
                  value={form.providerAccessUrl}
                  onChange={(e) => setField('providerAccessUrl', e.target.value)}
                  placeholder="https://example.com/account/access"
                  error={fieldErrors.providerAccessUrl}
                />
                <p className="mt-1 text-xs leading-5 text-slate-500">
                  Появится кнопкой после отключения токена, чтобы быстро перейти и отозвать разрешение у самого сервиса.
                </p>
              </div>

              <Input
                id="new-tool-login-hint"
                label="Подсказка логина для входа (login_hint, необязательно)"
                value={form.loginHint}
                onChange={(e) => setField('loginHint', e.target.value)}
                placeholder="user@example.com"
                autoComplete="off"
                error={fieldErrors.loginHint}
              />

              <label className="flex min-h-11 cursor-pointer items-start gap-3 text-sm text-slate-700">
                <input
                  type="checkbox"
                  checked={form.forceConfirm}
                  onChange={(e) => setField('forceConfirm', e.target.checked)}
                  className="mt-0.5 h-5 w-5 shrink-0 rounded border-slate-300 accent-blue-600"
                />
                <span>Принудительно показывать выбор аккаунта и согласие при входе</span>
              </label>

              <label className="flex min-h-11 cursor-pointer items-start gap-3 rounded-xl border border-slate-200 p-3 text-sm">
                <input
                  type="checkbox"
                  checked={form.allowPrivateUpstream}
                  onChange={(e) => setField('allowPrivateUpstream', e.target.checked)}
                  className="mt-0.5 h-5 w-5 shrink-0 rounded border-slate-300 accent-blue-600"
                />
                <span>
                  <span className="font-medium text-slate-900">Разрешить локальный/приватный адрес сервера (только для доверенных серверов внутри вашей сети)</span>
                  <span className="mt-0.5 block text-xs text-slate-500">Включайте только если MCP-сервер работает внутри вашего доверенного контура (например, другой контейнер на этом же сервере).</span>
                </span>
              </label>
            </div>
          </details>

          <div className="space-y-2">
            <StatusMessage message={formError} tone="error" />
            {extraFieldErrors.length > 0 && (
              <ul role="alert" className="list-inside list-disc space-y-1 rounded-xl bg-red-50 p-3 text-xs text-red-700">
                {extraFieldErrors.map(([key, message]) => (
                  <li key={key}><code className="font-mono">{key}</code>: {message}</li>
                ))}
              </ul>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-3 border-t border-slate-100 pt-4">
            <Button type="submit" variant="primary" size="lg" disabled={busy}>
              {busy ? 'Создаём…' : 'Создать инструмент'}
            </Button>
            <Link href="/admin/mcp" className={secondaryLinkClass}>Отмена</Link>
          </div>
        </form>
      </section>
    </div>
  )
}
