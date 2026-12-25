import { AsyncLocalStorage } from 'node:async_hooks'
import { getActiveMockUpstream } from './mockState'

// Must run before Next.js server modules initialize their AsyncLocalStorage singletons.
const globalRef = globalThis as Record<string | symbol, unknown>
if (typeof globalRef.AsyncLocalStorage !== 'function') {
  globalRef.AsyncLocalStorage = AsyncLocalStorage
}

const dbUrl = process.env.TEST_DATABASE_URL || 'postgresql://selickiy@127.0.0.1:5432/portfolio_test'
const parsedDbUrl = new URL(dbUrl)
const dbName = parsedDbUrl.pathname.replace(/^\//, '')

if (!dbName.endsWith('_test')) {
  throw new Error('REFUSING to run integration tests against non-test database: ' + dbName)
}
if (parsedDbUrl.hostname !== '127.0.0.1' && parsedDbUrl.hostname !== 'localhost') {
  throw new Error('REFUSING to run integration tests against non-local database host: ' + parsedDbUrl.hostname)
}

process.env.DATABASE_URL = dbUrl
process.env.TEST_DATABASE_URL = dbUrl
// Zero-config encryption: crypto.ts derives AES-256-GCM key from NEXTAUTH_SECRET via HKDF-SHA256.
delete process.env.MCP_SECRETS_KEY
process.env.NEXTAUTH_SECRET = 'integration-test-nextauth-secret-key-32bytes'
process.env.ADMIN_EMAILS = 'admin@example.com'
process.env.MCP_OAUTH_ADMIN_EMAILS = ''
delete process.env.MCP_OAUTH_ISSUER
// Loopback fallbacks only — never fall back to production https://selickiy.space in tests.
// startAppBridge overwrites NEXTAUTH_URL with the live bridge URL.
process.env.NEXT_PUBLIC_SITE_URL = 'http://127.0.0.1:3000'
process.env.NEXTAUTH_URL = process.env.NEXT_PUBLIC_SITE_URL || 'http://127.0.0.1:3000'
process.env.GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || 'test-google-client'
process.env.GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || 'test-google-secret'

// Offline fetch guard: tests never touch the real internet. Legacy external endpoints
// are only ever redirected to the active loopback mockUpstream (never real internet).
const realFetch = globalThis.fetch.bind(globalThis)
const FETCH_GUARD_FLAG = Symbol.for('mcp-integration-offline-fetch-guard')

if (!globalRef[FETCH_GUARD_FLAG]) {
  globalRef[FETCH_GUARD_FLAG] = true

  const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

  function localUnavailable(message: string): Response {
    return new Response(JSON.stringify({ error: 'offline_test_guard', message }), {
      status: 503,
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    })
  }

  async function forwardTo(targetUrl: string, input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
    const headers = new Headers(input instanceof Request ? input.headers : undefined)
    if (init?.headers) {
      new Headers(init.headers).forEach((value, key) => headers.set(key, value))
    }
    let body: BodyInit | null | undefined = init?.body
    if (body == null && input instanceof Request && method !== 'GET' && method !== 'HEAD') {
      body = await input.clone().text()
    }
    return realFetch(targetUrl, {
      method,
      headers,
      body: method === 'GET' || method === 'HEAD' ? undefined : body,
      redirect: 'manual',
    })
  }

  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    let url: URL
    try {
      url = new URL(rawUrl)
    } catch {
      return realFetch(input, init)
    }

    const hostname = url.hostname.toLowerCase()
    if (LOOPBACK_HOSTS.has(hostname)) {
      return realFetch(input, init)
    }

    const mockBase = getActiveMockUpstream()
    if (hostname === 'login.yandex.ru') {
      if (!mockBase) return localUnavailable('login.yandex.ru called without active mockUpstream')
      return forwardTo(`${mockBase}/login-info`, input, init)
    }
    if (hostname === 'oauth.yandex.ru') {
      if (!mockBase) return localUnavailable('oauth.yandex.ru called without active mockUpstream')
      if (url.pathname.includes('token')) return forwardTo(`${mockBase}/token`, input, init)
      if (url.pathname.includes('authorize')) return forwardTo(`${mockBase}/authorize`, input, init)
      return localUnavailable('oauth.yandex.ru path not mocked: ' + url.pathname)
    }
    if (hostname === 'mcp.360.yandex.net') {
      if (!mockBase) return localUnavailable('mcp.360.yandex.net called without active mockUpstream')
      return forwardTo(`${mockBase}/mcp`, input, init)
    }

    throw new Error(`[integrationSetup] Offline guard blocked external fetch to ${url.origin}${url.pathname}`)
  }) as typeof fetch
}
