import { z } from 'zod'
import { prisma } from '@/lib/prisma'
import { getCanonicalIssuer } from '@/lib/mcp/config'
import { sameResource } from '@/lib/mcp/serialization'
import type { SelfCheckDeps } from './deps'

export type SelfCheckItem = { name: string; ok: boolean; detail: string }

const selfCheckSchema = z.object({
  integrationId: z.string().trim().min(1).max(64).optional(),
})

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

const NETWORK_ERROR_DETAIL =
  'Не удалось выполнить HTTPS-запрос из контейнера к внешнему адресу (сетевая ошибка или таймаут 10 с).'

export async function runMcpOAuthSelfCheck(
  input: unknown,
  deps: SelfCheckDeps = {},
): Promise<{ ok: boolean; checks: SelfCheckItem[] }> {
  const parsed = selfCheckSchema.parse(input ?? {})
  const checks: SelfCheckItem[] = []

  let issuer: string
  try {
    issuer = getCanonicalIssuer()
  } catch {
    return {
      ok: false,
      checks: [
        {
          name: 'as_metadata',
          ok: false,
          detail: 'Адрес OAuth-сервера (issuer) не задан или настроен некорректно. Проверьте NEXTAUTH_URL.',
        },
      ],
    }
  }

  const doFetch: typeof fetch =
    deps.fetchImpl ?? ((url, init) => fetch(url, init))

  const safeFetch = (url: string, init: RequestInit): Promise<Response> =>
    doFetch(url, {
      ...init,
      redirect: 'manual',
      signal: AbortSignal.timeout(10000),
    })

  let slug: string | null = null
  let integrationError: string | null = null

  if (parsed.integrationId) {
    const row = await prisma.mcpIntegration.findUnique({
      where: { id: parsed.integrationId },
      select: { slug: true },
    })
    if (row) {
      slug = row.slug
    } else {
      integrationError = 'Указанная интеграция не найдена в базе.'
    }
  } else {
    const chosen = await prisma.mcpIntegration.findFirst({
      orderBy: { slug: 'asc' },
      select: { slug: true },
    })
    slug = chosen?.slug ?? null
  }

  // 1. OAuth Authorization Server metadata (RFC 8414)
  const asUrl = `${issuer}/.well-known/oauth-authorization-server`
  try {
    const res = await safeFetch(asUrl, {
      method: 'GET',
      headers: { accept: 'application/json' },
    })
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => undefined)
      checks.push({
        name: 'as_metadata',
        ok: false,
        detail: `Метаданные OAuth-сервера вернули HTTP ${res.status} вместо 200 (${asUrl}).`,
      })
    } else {
      const text = await res.text()
      let json: unknown = null
      try {
        json = JSON.parse(text)
      } catch {
        json = null
      }
      if (!isPlainObject(json)) {
        checks.push({
          name: 'as_metadata',
          ok: false,
          detail: 'Метаданные OAuth-сервера не являются валидным JSON-объектом.',
        })
      } else {
        const issuerOk = json.issuer === issuer
        const s256Ok =
          Array.isArray(json.code_challenge_methods_supported) &&
          json.code_challenge_methods_supported.includes('S256')
        checks.push({
          name: 'as_metadata',
          ok: issuerOk && s256Ok,
          detail:
            issuerOk && s256Ok
              ? 'Документ метаданных доступен, issuer совпадает, поддержка PKCE S256 подтверждена.'
              : `Метаданные не прошли проверку: совпадение issuer — ${issuerOk ? 'да' : 'нет'}, поддержка S256 — ${s256Ok ? 'да' : 'нет'}.`,
        })
      }
    }
  } catch {
    checks.push({ name: 'as_metadata', ok: false, detail: NETWORK_ERROR_DETAIL })
  }

  // 2. Protected Resource Metadata (RFC 9728)
  const prmUrl = slug
    ? `${issuer}/.well-known/oauth-protected-resource/mcp/${encodeURIComponent(slug)}`
    : `${issuer}/.well-known/oauth-protected-resource`
  const expectedResource = slug
    ? `${issuer}/mcp/${encodeURIComponent(slug)}`
    : `${issuer}/mcp`

  if (integrationError) {
    checks.push({ name: 'protected_resource_metadata', ok: false, detail: integrationError })
  } else {
    try {
      const res = await safeFetch(prmUrl, {
        method: 'GET',
        headers: { accept: 'application/json' },
      })
      if (res.status !== 200) {
        await res.body?.cancel().catch(() => undefined)
        checks.push({
          name: 'protected_resource_metadata',
          ok: false,
          detail: `PRM вернул HTTP ${res.status} вместо 200 (${prmUrl}).`,
        })
      } else {
        const text = await res.text()
        let json: unknown = null
        try {
          json = JSON.parse(text)
        } catch {
          json = null
        }
        if (!isPlainObject(json)) {
          checks.push({
            name: 'protected_resource_metadata',
            ok: false,
            detail: 'PRM не является валидным JSON-объектом.',
          })
        } else {
          const serversOk =
            Array.isArray(json.authorization_servers) &&
            json.authorization_servers.includes(issuer)
          const resourceValue = typeof json.resource === 'string' ? json.resource : ''
          const resourceOk = slug
            ? sameResource(resourceValue, expectedResource)
            : sameResource(resourceValue, expectedResource) ||
              resourceValue.startsWith(`${issuer}/mcp/`)
          checks.push({
            name: 'protected_resource_metadata',
            ok: serversOk && resourceOk,
            detail:
              serversOk && resourceOk
                ? 'PRM доступен, resource и authorization_servers указывают на правильные адреса.'
                : `PRM не прошёл проверку: корректный resource — ${resourceOk ? 'да' : 'нет'}, authorization_servers содержит issuer — ${serversOk ? 'да' : 'нет'}.`,
          })
        }
      }
    } catch {
      checks.push({ name: 'protected_resource_metadata', ok: false, detail: NETWORK_ERROR_DETAIL })
    }
  }

  // 3. Unauthenticated POST to MCP resource must return 401 + WWW-Authenticate
  if (integrationError) {
    checks.push({ name: 'mcp_unauthorized_challenge', ok: false, detail: integrationError })
  } else if (!slug) {
    checks.push({
      name: 'mcp_unauthorized_challenge',
      ok: false,
      detail: 'В базе нет интеграций — создайте интеграцию, чтобы проверить ответ 401 и заголовок WWW-Authenticate на /mcp/<slug>.',
    })
  } else {
    const mcpUrl = `${issuer}/mcp/${encodeURIComponent(slug)}`
    const expectedPrm = `${issuer}/.well-known/oauth-protected-resource/mcp/${encodeURIComponent(slug)}`
    try {
      const res = await safeFetch(mcpUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}',
      })
      const wwwAuth = res.headers.get('www-authenticate') || ''
      await res.body?.cancel().catch(() => undefined)

      const statusOk = res.status === 401
      const challengeOk =
        wwwAuth.includes('resource_metadata=') && wwwAuth.includes(expectedPrm)
      checks.push({
        name: 'mcp_unauthorized_challenge',
        ok: statusOk && challengeOk,
        detail:
          statusOk && challengeOk
            ? 'Без токена /mcp корректно отвечает HTTP 401 с WWW-Authenticate и адресом PRM.'
            : `Ожидался HTTP 401 и WWW-Authenticate с resource_metadata="${expectedPrm}". Получено: HTTP ${res.status}, заголовок ${wwwAuth ? (challengeOk ? 'с корректным resource_metadata' : 'без ожидаемого resource_metadata') : 'отсутствует'}.`,
      })
    } catch {
      checks.push({ name: 'mcp_unauthorized_challenge', ok: false, detail: NETWORK_ERROR_DETAIL })
    }
  }

  return { ok: checks.every((item) => item.ok), checks }
}
