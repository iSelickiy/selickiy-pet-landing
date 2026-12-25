import { randomBytes } from 'node:crypto'
import type { McpIntegrationDto, McpToolDto } from '@/lib/mcp/types'
import type { MockUpstreamHandle } from './mockUpstream'
import { apiRequest } from './testHttp'

export async function expectOkJson<T = Record<string, unknown>>(res: Response, label = 'API request'): Promise<T> {
  const text = await res.text()
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    throw new Error(`${label}: non-JSON response HTTP ${res.status}: ${text.slice(0, 300)}`)
  }
  if (!res.ok) {
    throw new Error(`${label} failed with HTTP ${res.status}: ${JSON.stringify(body).slice(0, 600)}`)
  }
  return body as T
}

export async function getIntegrationDetail(
  baseUrl: string,
  id: string,
): Promise<{ integration: McpIntegrationDto; tools: McpToolDto[] }> {
  const res = await apiRequest(baseUrl, `/api/admin/mcp/integrations/${encodeURIComponent(id)}`)
  return expectOkJson<{ integration: McpIntegrationDto; tools: McpToolDto[] }>(res, 'GET integration detail')
}

export async function patchIntegration(
  baseUrl: string,
  id: string,
  patch: Record<string, unknown>,
): Promise<McpIntegrationDto> {
  const res = await apiRequest(baseUrl, `/api/admin/mcp/integrations/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: patch,
  })
  const body = await expectOkJson<{ integration: McpIntegrationDto }>(res, 'PATCH integration')
  return body.integration
}

export async function patchTools(
  baseUrl: string,
  integrationId: string,
  updates: Array<{ id: string; enabled?: boolean; isReadOnly?: boolean }>,
): Promise<McpToolDto[]> {
  const res = await apiRequest(baseUrl, `/api/admin/mcp/integrations/${integrationId}/tools`, {
    method: 'PATCH',
    body: { updates },
  })
  const body = await expectOkJson<{ tools: McpToolDto[] }>(res, 'PATCH tools')
  return body.tools
}

export async function syncTools(
  baseUrl: string,
  integrationId: string,
): Promise<{ tools: McpToolDto[]; total?: number; enabled?: number }> {
  const res = await apiRequest(baseUrl, `/api/admin/mcp/integrations/${integrationId}/tools/sync`, {
    method: 'POST',
    body: {},
  })
  return expectOkJson<{ tools: McpToolDto[]; total?: number; enabled?: number }>(res, 'Sync tools')
}

export async function saveManualToken(
  baseUrl: string,
  integrationId: string,
  accessToken: string,
  options?: { refreshToken?: string; skipToolCheck?: boolean },
): Promise<McpIntegrationDto> {
  const res = await apiRequest(baseUrl, `/api/admin/mcp/integrations/${integrationId}/upstream/token`, {
    method: 'POST',
    body: {
      accessToken,
      ...(options?.refreshToken !== undefined ? { refreshToken: options.refreshToken } : {}),
      ...(options?.skipToolCheck !== undefined ? { skipToolCheck: options.skipToolCheck } : {}),
    },
  })
  const body = await expectOkJson<{ integration: McpIntegrationDto }>(res, 'Save manual upstream token')
  return body.integration
}

export type CreateTestIntegrationOptions = {
  name?: string
  slug?: string
  scheme?: 'OAuth' | 'Bearer' | 'None'
  defaultScopes?: string
  enabled?: boolean
  upstreamToken?: string | null
  sync?: boolean
  overrides?: Record<string, unknown>
}

/**
 * Universal integration factory: creates a plain McpIntegration via POST /api/admin/mcp/integrations
 * with explicit OAuth fields (NO preset), optionally saves a manual upstream token and syncs tools.
 */
export async function createTestIntegration(
  baseUrl: string,
  mock: MockUpstreamHandle,
  opts: CreateTestIntegrationOptions = {},
): Promise<{ integration: McpIntegrationDto; tools: McpToolDto[]; upstreamToken: string | null }> {
  const scheme = opts.scheme ?? 'Bearer'
  mock.control.expectedScheme = scheme

  const overrides = { ...(opts.overrides ?? {}) }
  delete overrides.preset // never send preset by default

  const createBody: Record<string, unknown> = {
    name: opts.name ?? 'Тестовый сервис OAuth-схемы',
    upstreamUrl: mock.mcpUrl,
    upstreamAuthScheme: scheme,
    oauthClientId: scheme === 'None' ? '' : 'test-oauth-client-id',
    authorizeUrl: mock.authorizeUrl,
    tokenUrl: mock.tokenUrl,
    allowPrivateUpstream: true,
    ...(opts.slug !== undefined ? { slug: opts.slug } : {}),
    ...(opts.defaultScopes !== undefined ? { defaultScopes: opts.defaultScopes } : {}),
    ...overrides,
  }

  const createRes = await apiRequest(baseUrl, '/api/admin/mcp/integrations', {
    method: 'POST',
    body: createBody,
  })
  const created = await expectOkJson<{ integration: McpIntegrationDto }>(createRes, 'Create test integration')

  // Ensure `enabled` and any overrides are applied (POST may restrict `enabled` to PATCH).
  const patchBody: Record<string, unknown> = {
    enabled: opts.enabled ?? true,
    ...overrides,
  }
  delete patchBody.slug
  await patchIntegration(baseUrl, created.integration.id, patchBody)

  let upstreamToken: string | null = null
  if (scheme !== 'None' && opts.upstreamToken !== null) {
    upstreamToken = opts.upstreamToken ?? 'test-upstream-' + randomBytes(12).toString('hex')
    mock.control.validTokens.add(upstreamToken)
    await saveManualToken(baseUrl, created.integration.id, upstreamToken)
  }

  if (opts.sync !== false) {
    await syncTools(baseUrl, created.integration.id)
  }

  const detail = await getIntegrationDetail(baseUrl, created.integration.id)
  return { ...detail, upstreamToken }
}

/**
 * Backwards-compatible wrapper for an OAuth-scheme ('Authorization: OAuth <token>') upstream.
 * Internally uses the exact same universal creation path as every other integration.
 */
export async function createYandexIntegration(
  baseUrl: string,
  mock: MockUpstreamHandle,
  opts: { defaultScopes?: string; enabled?: boolean; upstreamToken?: string; slug?: string; name?: string } = {},
): Promise<{ integration: McpIntegrationDto; tools: McpToolDto[]; upstreamToken: string }> {
  const result = await createTestIntegration(baseUrl, mock, {
    name: opts.name ?? 'Тестовый сервис OAuth-схемы',
    ...(opts.slug !== undefined ? { slug: opts.slug } : {}),
    scheme: 'OAuth',
    ...(opts.defaultScopes !== undefined ? { defaultScopes: opts.defaultScopes } : {}),
    ...(opts.enabled !== undefined ? { enabled: opts.enabled } : {}),
    ...(opts.upstreamToken !== undefined ? { upstreamToken: opts.upstreamToken } : {}),
  })
  return { ...result, upstreamToken: result.upstreamToken! }
}

export async function createOAuthSchemeIntegration(
  baseUrl: string,
  mock: MockUpstreamHandle,
  opts: CreateTestIntegrationOptions = {},
): Promise<{ integration: McpIntegrationDto; tools: McpToolDto[]; upstreamToken: string | null }> {
  return createTestIntegration(baseUrl, mock, {
    name: 'Тестовый сервис OAuth-схемы',
    ...opts,
    scheme: 'OAuth',
  })
}

export async function createBearerIntegration(
  baseUrl: string,
  mock: MockUpstreamHandle,
  opts: CreateTestIntegrationOptions = {},
): Promise<{ integration: McpIntegrationDto; tools: McpToolDto[]; upstreamToken: string | null }> {
  return createTestIntegration(baseUrl, mock, {
    name: 'Тестовый Bearer сервис',
    ...opts,
    scheme: 'Bearer',
  })
}

export async function createGenericIntegration(
  baseUrl: string,
  mock: MockUpstreamHandle,
  opts: {
    slug?: string
    name?: string
    scheme?: 'OAuth' | 'Bearer' | 'None'
    defaultScopes?: string
    enabled?: boolean
    upstreamToken?: string
  } = {},
): Promise<{ integration: McpIntegrationDto; tools: McpToolDto[]; upstreamToken: string | null }> {
  const scheme = opts.scheme ?? 'Bearer'
  return createTestIntegration(baseUrl, mock, {
    name: opts.name ?? 'Custom Upstream',
    ...(opts.slug !== undefined ? { slug: opts.slug } : {}),
    scheme,
    ...(opts.defaultScopes !== undefined ? { defaultScopes: opts.defaultScopes } : {}),
    ...(opts.enabled !== undefined ? { enabled: opts.enabled } : {}),
    ...(opts.upstreamToken !== undefined ? { upstreamToken: opts.upstreamToken } : {}),
  })
}

export async function connectUpstreamViaCallback(
  baseUrl: string,
  integrationId: string,
  mock: MockUpstreamHandle,
  flowMode: 'callback' | 'verification_code' = 'callback',
): Promise<{ authorizeUrl: string; code: string; state: string }> {
  const startRes = await apiRequest(baseUrl, `/api/admin/mcp/integrations/${integrationId}/upstream/start`, {
    method: 'POST',
    body: { flowMode },
  })
  const started = await expectOkJson<{ authorizeUrl: string; attemptId: string; redirectUri: string }>(
    startRes,
    'Start upstream OAuth',
  )

  const authorizeUrl = new URL(started.authorizeUrl)
  const state = authorizeUrl.searchParams.get('state') || ''
  const codeChallenge = authorizeUrl.searchParams.get('code_challenge') || undefined
  const redirectUri = authorizeUrl.searchParams.get('redirect_uri') || started.redirectUri
  if (!state) throw new Error('authorizeUrl missing state parameter')

  const code = mock.issueCode({ codeChallenge, redirectUri })

  if (flowMode === 'verification_code') {
    const completeRes = await apiRequest(
      baseUrl,
      `/api/admin/mcp/integrations/${integrationId}/upstream/complete-code`,
      { method: 'POST', body: { code } },
    )
    await expectOkJson(completeRes, 'Complete upstream manual code')
    return { authorizeUrl: started.authorizeUrl, code, state }
  }

  const cbRes = await apiRequest(
    baseUrl,
    `/api/admin/mcp/oauth-callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`,
  )
  const location = cbRes.headers.get('location') || ''
  if (cbRes.status !== 302 || !location.includes('upstream=connected')) {
    throw new Error(`Upstream callback expected 302 upstream=connected, got HTTP ${cbRes.status} -> ${location}`)
  }

  return { authorizeUrl: started.authorizeUrl, code, state }
}

export function findTool(tools: McpToolDto[], name: string): McpToolDto {
  const found = tools.find((t) => t.name === name)
  if (!found) throw new Error(`Tool not found in synced list: ${name}`)
  return found
}
