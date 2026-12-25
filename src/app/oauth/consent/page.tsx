import type { Metadata } from 'next'
import Link from 'next/link'
import { getServerSession } from 'next-auth'
import { redirect } from 'next/navigation'
import { connection } from 'next/server'
import { Suspense } from 'react'
import { ShieldCheck, Warning } from '@phosphor-icons/react/dist/ssr'
import { authOptions } from '@/lib/auth'
import { prisma } from '@/lib/prisma'
import { getMcpAdminSession } from '@/lib/mcp/adminAuth'
import { getCanonicalIssuer } from '@/lib/mcp/config'
import { getPreselectedConsentScopes, getScopeInfo } from '@/lib/mcp/scopes'
import { splitScopes } from '@/lib/mcp/serialization'

export const metadata: Metadata = {
  title: 'Подтверждение доступа',
  robots: { index: false, follow: false },
}

const secondaryButtonLinkClass = 'focus-ring inline-flex min-h-12 items-center justify-center rounded-xl border border-gray-300 bg-white px-4 text-sm font-medium text-gray-700 hover:bg-gray-50'

function PageShell({ children }: { children: React.ReactNode }) {
  return (
    <main className="sidebar-bg min-h-screen px-5 py-8">
      <div className="mx-auto flex min-h-[calc(100vh-4rem)] w-full max-w-lg flex-col justify-center">
        {children}
      </div>
    </main>
  )
}

function ExpiredRequestCard() {
  return (
    <PageShell>
      <div className="w-full rounded-3xl bg-white p-7 shadow-2xl sm:p-9">
        <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-amber-50 text-amber-700">
          <Warning size={26} />
        </div>
        <h1 className="mt-5 text-2xl font-bold tracking-tight text-slate-950">Запрос устарел или уже обработан</h1>
        <p className="mt-3 text-sm leading-6 text-slate-600">
          Вернитесь в приложение и начните подключение заново. Возможно, этот запрос уже был подтверждён или отклонён, либо прошло больше 10 минут с момента его создания.
        </p>
        <Link
          href="/admin/mcp"
          className="focus-ring mt-6 inline-flex min-h-12 w-full items-center justify-center rounded-xl bg-slate-950 px-4 text-sm font-semibold text-white hover:bg-slate-800"
        >
          Открыть админку MCP
        </Link>
      </div>
    </PageShell>
  )
}

function McpAdminRestrictedCard() {
  return (
    <PageShell>
      <div className="w-full rounded-3xl bg-white p-7 shadow-2xl sm:p-9">
        <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-amber-50 text-amber-700">
          <Warning size={26} />
        </div>
        <h1 className="mt-5 text-2xl font-bold tracking-tight text-slate-950">Доступ к подтверждению ограничен</h1>
        <p className="mt-3 text-sm leading-6 text-slate-600">
          Ваш email входит в админку, но не включён в список разрешённых подтверждать MCP OAuth доступы (<code className="break-all font-mono text-xs">MCP_OAUTH_ADMIN_EMAILS</code>). Обратитесь к владельцу сервера или проверьте настройку окружения.
        </p>
        <div className="mt-6 flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
          <Link href="/" className={secondaryButtonLinkClass}>На главную</Link>
          <Link href="/admin/mcp" className={secondaryButtonLinkClass}>Открыть админку MCP</Link>
        </div>
      </div>
    </PageShell>
  )
}

async function ConsentContent({ searchParams }: { searchParams: Promise<{ req?: string | string[] }> }) {
  await connection()
  const session = await getMcpAdminSession()
  const sp = await searchParams
  const req = typeof sp.req === 'string' && sp.req.trim().length > 0 && sp.req.length <= 128 ? sp.req.trim() : undefined

  if (!session) {
    const nextAuthSession = await getServerSession(authOptions)
    if (nextAuthSession) {
      return <McpAdminRestrictedCard />
    }
    const loginUrl = req
      ? `/admin/login?callbackUrl=${encodeURIComponent(`/oauth/consent?req=${encodeURIComponent(req)}`)}`
      : '/admin/login'
    redirect(loginUrl)
  }

  if (!req) return <ExpiredRequestCard />

  const record = await prisma.mcpOAuthRequest.findUnique({
    where: { id: req },
    include: {
      client: { select: { clientName: true, clientId: true, kind: true, redirectUris: true } },
      integration: {
        select: {
          name: true,
          slug: true,
          subjectLogin: true,
          upstreamUrl: true,
          upstreamAuthScheme: true,
          accessTokenEnc: true,
          defaultScopes: true,
        },
      },
    },
  })

  if (!record || record.consumedAt !== null || record.expiresAt <= new Date() || record.subjectEmail !== session.email) {
    return <ExpiredRequestCard />
  }

  let redirectHost = record.redirectUri
  let isLoopback = false
  try {
    const parsed = new URL(record.redirectUri)
    redirectHost = parsed.host
    isLoopback = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(parsed.hostname)
  } catch {
    // Значение уже проверено на этапе authorize; выводится только как React-текст
  }

  const scopes = splitScopes(record.scopes)
  const preselectedScopes = new Set(getPreselectedConsentScopes(scopes, record.integration.defaultScopes))

  let issuerHost = ''
  try {
    issuerHost = new URL(getCanonicalIssuer()).host
  } catch {
    issuerHost = ''
  }

  return (
    <main className="sidebar-bg min-h-screen px-5 py-8">
      <div className="mx-auto flex min-h-[calc(100vh-4rem)] w-full max-w-lg flex-col justify-center">
        <Link href="/admin/mcp" className="focus-ring mb-6 inline-flex min-h-11 items-center gap-2 self-start rounded-xl text-sm text-white/70 hover:text-white">
          ← В админку MCP
        </Link>
        <div className="w-full rounded-3xl bg-white p-7 shadow-2xl sm:p-9">
          <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-emerald-50 text-emerald-700">
            <ShieldCheck size={26} />
          </div>
          <h1 className="mt-5 break-words text-2xl font-bold tracking-tight text-slate-950">
            Подключение инструмента к «{record.integration.name}»
          </h1>
          <p className="mt-2 text-sm leading-6 text-slate-500">
            Приложение запрашивает доступ к MCP-серверу через защищённый шлюз{issuerHost ? ` (${issuerHost})` : ''} на этом сайте.
          </p>

          {record.integration.upstreamAuthScheme !== 'None' && !record.integration.accessTokenEnc && (
            <div className="mt-4 rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs leading-5 text-amber-900">
              <p className="font-semibold">Внимание: сам сервис ещё не подключён к шлюзу.</p>
              <p className="mt-1">
                Эта кнопка разрешает приложению доступ только к шлюзу на нашем сайте, но токен внешнего сервиса для «{record.integration.name}» ещё не сохранён. Чтобы данные пошли, владельцу нужно открыть «1. Авторизация» в карточке инструмента в админке и вставить токен сервиса (или войти через OAuth со своим Client ID).
              </p>
            </div>
          )}

          <div className="mt-6 rounded-2xl border border-slate-200 p-4">
            <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">Приложение</p>
            <p className="mt-1.5 break-words text-base font-semibold text-slate-950">{record.client.clientName}</p>
            <p className="mt-1 break-all font-mono text-[11px] text-slate-500">client_id: {record.client.clientId}</p>
            <p className="mt-2 inline-flex rounded-full bg-blue-50 px-2.5 py-1 text-xs font-medium text-blue-700">
              {record.client.kind === 'dcr' ? 'Клиент зарегистрирован автоматически' : 'Клиент создан вручную'}
            </p>
            {record.client.kind === 'dcr' && (
              <p className="mt-2 text-xs leading-5 text-slate-600">
                client_id этого приложения создан автоматически при регистрации (DCR). Подтверждайте, только если вы сами только что добавили его в своё приложение.
              </p>
            )}
          </div>

          <div className="mt-4 rounded-2xl border border-slate-200 p-4">
            <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">Куда будут отправлены токены</p>
            <p className="mt-2 text-sm text-slate-600">Домен получателя: <strong className="break-all font-semibold text-slate-950">{redirectHost}</strong></p>
            <code className="mt-2 block break-all rounded-lg bg-slate-50 p-2 text-xs text-slate-700">{record.redirectUri}</code>
            {isLoopback ? (
              <p className="mt-3 rounded-xl bg-amber-50 px-3 py-2.5 text-xs leading-5 text-amber-900">
                Это локальный адрес (на вашем компьютере). Разрешайте, только если вы сами сейчас подключаете приложение на этом устройстве.
              </p>
            ) : (
              <p className="mt-2.5 text-xs leading-5 text-slate-600">
                Токены получит только этот адрес — проверьте, что вы узнаёте приложение и домен.
              </p>
            )}
          </div>

          <div className="mt-4 space-y-2 rounded-2xl border border-slate-200 p-4 text-sm text-slate-700">
            <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">Аккаунт и сервис</p>
            <p className="flex flex-wrap justify-between gap-2">
              <span className="text-slate-500">Вы вошли как</span>
              <span className="break-all font-medium text-slate-900">{session.email}</span>
            </p>
            <p className="flex flex-wrap justify-between gap-2">
              <span className="text-slate-500">Подключение</span>
              <span className="break-words font-medium text-slate-900">{record.integration.name}</span>
            </p>
            {record.integration.subjectLogin && (
              <p className="flex flex-wrap justify-between gap-2">
                <span className="text-slate-500">Аккаунт сервиса</span>
                <span className="break-all font-medium text-slate-900">{record.integration.subjectLogin}</span>
              </p>
            )}
            <p className="break-all font-mono text-[11px] text-slate-500">{record.integration.upstreamUrl}</p>
          </div>

          <form method="post" action="/oauth/consent/decision">
            <input type="hidden" name="req" value={record.id} />
            <fieldset className="mt-5 space-y-3 rounded-2xl border border-slate-200 p-4">
              <legend className="px-1 text-sm font-semibold text-slate-900">Разрешить приложению:</legend>
              {scopes.map((scope) => {
                const info = getScopeInfo(scope)
                return (
                  <label key={scope} className="flex min-h-11 cursor-pointer items-start gap-3 rounded-xl p-1.5 transition-colors hover:bg-slate-50">
                    <input
                      type="checkbox"
                      name="scope"
                      value={scope}
                      defaultChecked={preselectedScopes.has(scope)}
                      className="mt-0.5 h-5 w-5 shrink-0 rounded border-slate-300 accent-blue-600"
                    />
                    <span className="min-w-0">
                      <span className="font-medium text-slate-900">{info.label}</span>
                      {info.description && info.description !== info.label && (
                        <span className="mt-0.5 block text-sm text-slate-600">{info.description}</span>
                      )}
                      {scope === 'mcp:write' && (
                        <span className="mt-1.5 block text-sm leading-6 text-amber-700">
                          Изменение данных: приложение сможет менять или удалять данные в подключённом сервисе в рамках включённых владельцем ручек. Разрешайте это право, только если доверяете приложению и адресу получения токенов выше.
                        </span>
                      )}
                    </span>
                  </label>
                )
              })}
              {scopes.length === 0 && (
                <p className="text-xs text-slate-600">В запросе нет доступных прав — при подтверждении приложению не будет выдан доступ.</p>
              )}
            </fieldset>
            <p className="mt-3 text-xs leading-5 text-slate-600">
              По умолчанию отмечены базовые права из настроек подключения (обычно только чтение). Вы можете снять или добавить галочки из запрошенных — приложение получит только отмеченные права. Отозвать доступ можно в любой момент в разделе «MCP и OAuth» в админке.
            </p>
            <div className="mt-6 flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
              <button
                type="submit"
                name="decision"
                value="deny"
                className="focus-ring inline-flex min-h-12 items-center justify-center rounded-xl border border-gray-300 bg-white px-4 text-sm font-medium text-gray-700 hover:bg-gray-50"
              >
                Отклонить
              </button>
              <button
                type="submit"
                name="decision"
                value="allow"
                className="focus-ring inline-flex min-h-12 items-center justify-center rounded-xl bg-slate-950 px-5 text-sm font-semibold text-white hover:bg-slate-800"
              >
                Разрешить доступ
              </button>
            </div>
          </form>
        </div>
      </div>
    </main>
  )
}

export default function ConsentPage({ searchParams }: { searchParams: Promise<{ req?: string | string[] }> }) {
  return (
    <Suspense
      fallback={
        <main className="sidebar-bg flex min-h-screen items-center justify-center px-5 text-white/70">
          <p role="status">Загрузка страницы подтверждения…</p>
        </main>
      }
    >
      <ConsentContent searchParams={searchParams} />
    </Suspense>
  )
}
