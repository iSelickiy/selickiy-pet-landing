import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getCanonicalIssuer } from '@/lib/mcp/config'
import { hashToken } from '@/lib/mcp/crypto'
import { safeAdminCallbackUrl } from '@/lib/authRedirect'
import {
  escapeHtml,
  parseAuthorizeParams,
  parseConsentFormBody,
  redirectUriMatches,
  renderOAuthErrorHtml,
  resolveAuthorizeRequest,
  submitConsentDecision,
  validateConsentSecurityHeaders,
  type AuthorizeFlowResult,
  type AuthorizeHtmlError,
} from './authorizeFlow'
import { GET as authorizeGet } from '@/app/oauth/authorize/route'
import { POST as consentDecisionPost } from '@/app/oauth/consent/decision/route'

const prismaMock = vi.hoisted(() => ({
  mcpOAuthClient: { findUnique: vi.fn() },
  mcpIntegration: { findMany: vi.fn(), findUnique: vi.fn() },
  mcpOAuthRequest: { create: vi.fn(), findUnique: vi.fn(), updateMany: vi.fn() },
  mcpOAuthGrant: { findFirst: vi.fn(), create: vi.fn(), update: vi.fn() },
  mcpAuthorizationCode: { create: vi.fn() },
  mcpAuditEvent: { create: vi.fn() },
  siteSetting: { findUnique: vi.fn() },
}))

const auditMock = vi.hoisted(() => ({
  recordAuditEvent: vi.fn(),
}))

const adminAuthMock = vi.hoisted(() => ({
  getMcpAdminSession: vi.fn(),
}))

const nextAuthMock = vi.hoisted(() => ({
  getServerSession: vi.fn(),
}))

vi.mock('@/lib/prisma', () => ({ prisma: prismaMock }))
vi.mock('@/lib/mcp/audit', () => ({ recordAuditEvent: auditMock.recordAuditEvent }))
vi.mock('@/lib/mcp/adminAuth', () => ({ getMcpAdminSession: adminAuthMock.getMcpAdminSession }))
vi.mock('next-auth', () => ({ getServerSession: nextAuthMock.getServerSession }))
vi.mock('next-auth/providers/google', () => ({
  default: () => ({ id: 'google', name: 'Google', type: 'oauth' }),
}))
vi.mock('next/server', () => ({ connection: vi.fn(async () => undefined) }))

const ISSUER = 'https://selickiy.space'
const REDIRECT_URI = 'https://client.example.com/callback'
const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM'
const ADMIN_EMAIL = 'admin@example.com'

function makeClient(overrides: Record<string, unknown> = {}) {
  return {
    id: 'client-pk-1',
    clientId: 'pub-client-1',
    kind: 'dcr',
    clientName: 'Test MCP Client',
    redirectUris: JSON.stringify([REDIRECT_URI]),
    tokenEndpointAuthMethod: 'none',
    clientSecretHash: null,
    clientIdIssuedAt: new Date('2026-12-01T00:00:00.000Z'),
    disabledAt: null,
    createdAt: new Date('2026-12-01T00:00:00.000Z'),
    updatedAt: new Date('2026-12-01T00:00:00.000Z'),
    ...overrides,
  }
}

function makeIntegration(overrides: Record<string, unknown> = {}) {
  return {
    id: 'int-pk-1',
    slug: 'yandex-mail',
    name: 'Яндекс Почта',
    enabled: true,
    defaultScopes: 'mcp:read',
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  }
}

function makeRequestRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'req-1',
    clientRefId: 'client-pk-1',
    integrationId: 'int-pk-1',
    subjectEmail: ADMIN_EMAIL,
    redirectUri: REDIRECT_URI,
    codeChallenge: CHALLENGE,
    scopes: 'mcp:read',
    state: 'state-123',
    resource: `${ISSUER}/mcp/yandex-mail`,
    expiresAt: new Date(Date.now() + 10 * 60 * 1000),
    consumedAt: null as Date | null,
    createdAt: new Date('2026-12-25T00:00:00.000Z'),
    ...overrides,
  }
}

function buildAuthorizeUrl(overrides: Record<string, string | undefined> = {}): URL {
  const base: Record<string, string | undefined> = {
    client_id: 'pub-client-1',
    redirect_uri: REDIRECT_URI,
    response_type: 'code',
    code_challenge: CHALLENGE,
    code_challenge_method: 'S256',
  }
  const merged = { ...base, ...overrides }
  const qs = new URLSearchParams()
  for (const [key, value] of Object.entries(merged)) {
    if (value !== undefined) qs.set(key, value)
  }
  return new URL(`${ISSUER}/oauth/authorize?${qs.toString()}`)
}

function expectHtmlError(result: AuthorizeFlowResult, status: number): AuthorizeHtmlError {
  expect(result.kind).toBe('html_error')
  if (result.kind !== 'html_error') throw new Error('Expected html_error result')
  expect(result.status).toBe(status)
  expect('location' in result).toBe(false)
  return result
}

function expectRedirectUrl(result: AuthorizeFlowResult): URL {
  expect(result.kind).toBe('redirect')
  if (result.kind !== 'redirect') throw new Error('Expected redirect result')
  expect(result.status).toBe(302)
  return new URL(result.location)
}

let savedIssuer: string | undefined

beforeEach(() => {
  savedIssuer = process.env.MCP_OAUTH_ISSUER
  process.env.MCP_OAUTH_ISSUER = ISSUER

  vi.clearAllMocks()
  for (const model of Object.values(prismaMock)) {
    for (const fn of Object.values(model)) {
      fn.mockReset()
    }
  }
  auditMock.recordAuditEvent.mockReset().mockResolvedValue(undefined)
  adminAuthMock.getMcpAdminSession.mockReset().mockResolvedValue({ email: ADMIN_EMAIL })
  nextAuthMock.getServerSession.mockReset().mockResolvedValue({ user: { email: ADMIN_EMAIL } })

  prismaMock.mcpOAuthClient.findUnique.mockResolvedValue(makeClient())
  prismaMock.mcpIntegration.findMany.mockResolvedValue([makeIntegration()])
  prismaMock.mcpOAuthRequest.create.mockImplementation(async ({ data }) => ({
    ...makeRequestRow(),
    ...data,
  }))
  prismaMock.mcpOAuthRequest.findUnique.mockResolvedValue(makeRequestRow())
  prismaMock.mcpOAuthRequest.updateMany.mockResolvedValue({ count: 1 })
  prismaMock.mcpOAuthGrant.findFirst.mockResolvedValue(null)
  prismaMock.mcpOAuthGrant.create.mockImplementation(async ({ data }) => ({
    id: 'grant-new-1',
    ...data,
  }))
  prismaMock.mcpOAuthGrant.update.mockImplementation(async ({ where, data }) => ({
    id: where.id,
    ...data,
  }))
  prismaMock.mcpAuthorizationCode.create.mockImplementation(async ({ data }) => ({
    id: 'code-pk-1',
    ...data,
  }))
  prismaMock.siteSetting.findUnique.mockResolvedValue(null)
})

afterEach(() => {
  if (savedIssuer === undefined) delete process.env.MCP_OAUTH_ISSUER
  else process.env.MCP_OAUTH_ISSUER = savedIssuer
})

describe('redirectUriMatches', () => {
  it('matches exact strings', () => {
    expect(redirectUriMatches(REDIRECT_URI, REDIRECT_URI)).toBe(true)
    expect(redirectUriMatches(REDIRECT_URI + '?x=1', REDIRECT_URI + '?x=1')).toBe(true)
  })

  it('allows only port difference for the exact same http loopback host', () => {
    expect(redirectUriMatches('http://localhost:5173/cb', 'http://localhost:3000/cb')).toBe(true)
    expect(redirectUriMatches('http://127.0.0.1:1/cb', 'http://127.0.0.1:65535/cb')).toBe(true)
    expect(redirectUriMatches('http://[::1]:4000/cb?a=1', 'http://[::1]:5000/cb?a=1')).toBe(true)
    expect(
      redirectUriMatches('http://localhost/cb', 'http://localhost:8080/cb'),
    ).toBe(true)
  })

  it('does not equate different loopback hostnames (localhost vs 127.0.0.1)', () => {
    expect(redirectUriMatches('http://localhost:3000/cb', 'http://127.0.0.1:3000/cb')).toBe(false)
    expect(redirectUriMatches('http://127.0.0.1:3000/cb', 'http://localhost:3000/cb')).toBe(false)
    expect(redirectUriMatches('http://[::1]:3000/cb', 'http://localhost:3000/cb')).toBe(false)
  })

  it('requires exact pathname and search on loopback', () => {
    expect(redirectUriMatches('http://localhost:1111/cb1', 'http://localhost:2222/cb2')).toBe(false)
    expect(redirectUriMatches('http://localhost:1111/cb?a=1', 'http://localhost:2222/cb?a=2')).toBe(false)
    expect(redirectUriMatches('http://localhost:1111/cb?a=1', 'http://localhost:2222/cb')).toBe(false)
  })

  it('rejects fragments (#) even on exact string match or loopback', () => {
    expect(redirectUriMatches('http://localhost:1111/cb#frag', 'http://localhost:2222/cb')).toBe(false)
    expect(redirectUriMatches('https://client.example.com/cb#frag', 'https://client.example.com/cb')).toBe(false)
    expect(
      redirectUriMatches('https://client.example.com/cb#x', 'https://client.example.com/cb#x'),
    ).toBe(false)
  })

  it('rejects non-loopback port differences, non-http(s) schemes and invalid URLs', () => {
    expect(redirectUriMatches('https://client.example.com:8443/cb', 'https://client.example.com/cb')).toBe(false)
    expect(redirectUriMatches('http://evil.example:1111/cb', 'http://evil.example:2222/cb')).toBe(false)
    expect(redirectUriMatches('javascript:alert(1)', 'javascript:alert(1)')).toBe(false)
    expect(redirectUriMatches('not-a-url', REDIRECT_URI)).toBe(false)
    expect(redirectUriMatches('', '')).toBe(false)
  })
})

describe('parseAuthorizeParams', () => {
  it('parses known keys and builds cleanSearchParams without unknown keys', () => {
    const url = buildAuthorizeUrl({ scope: 'mcp:read mcp:write', state: 'st', resource: `${ISSUER}/mcp/yandex-mail` })
    url.searchParams.set('unknown_param', 'should-be-dropped')

    const parsed = parseAuthorizeParams(url)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.params.client_id).toBe('pub-client-1')
    expect(parsed.params.redirect_uri).toBe(REDIRECT_URI)
    expect(parsed.params.scope).toBe('mcp:read mcp:write')
    expect(parsed.params.state).toBe('st')
    expect(parsed.cleanSearchParams.get('scope')).toBe('mcp:read mcp:write')
    expect(parsed.cleanSearchParams.has('unknown_param')).toBe(false)
    expect(parsed.cleanSearchParams.has('state')).toBe(true)
  })

  it('rejects duplicate known keys', () => {
    const url = buildAuthorizeUrl()
    url.searchParams.append('client_id', 'other-client')
    const parsed = parseAuthorizeParams(url)
    expect(parsed.ok).toBe(false)
    if (parsed.ok) return
    expect(parsed.error.kind).toBe('html_error')
    expect(parsed.error.status).toBe(400)
  })

  it('rejects duplicate unknown query keys too', () => {
    const url = buildAuthorizeUrl()
    url.searchParams.append('extra', '1')
    url.searchParams.append('extra', '2')
    const parsed = parseAuthorizeParams(url)
    expect(parsed.ok).toBe(false)
  })
})

describe('resolveAuthorizeRequest — Phase 1 errors (never redirect)', () => {
  it('returns 400 html_error for unknown client_id', async () => {
    prismaMock.mcpOAuthClient.findUnique.mockResolvedValue(null)
    const result = await resolveAuthorizeRequest(buildAuthorizeUrl(), { sessionEmail: ADMIN_EMAIL })
    expectHtmlError(result, 400)
  })

  it('returns 400 html_error for disabled client (disabledAt !== null)', async () => {
    prismaMock.mcpOAuthClient.findUnique.mockResolvedValue(makeClient({ disabledAt: new Date() }))
    const result = await resolveAuthorizeRequest(buildAuthorizeUrl(), { sessionEmail: ADMIN_EMAIL })
    expectHtmlError(result, 400)
  })

  it('returns 400 html_error for missing client_id', async () => {
    const result = await resolveAuthorizeRequest(buildAuthorizeUrl({ client_id: undefined }), {
      sessionEmail: ADMIN_EMAIL,
    })
    expectHtmlError(result, 400)
    expect(prismaMock.mcpOAuthClient.findUnique).not.toHaveBeenCalled()
  })

  it('rejects foreign redirect_uri without redirecting to it', async () => {
    const evil = 'https://evil.example.com/steal'
    const result = await resolveAuthorizeRequest(buildAuthorizeUrl({ redirect_uri: evil }), {
      sessionEmail: ADMIN_EMAIL,
    })
    const err = expectHtmlError(result, 400)
    expect(err.message.length).toBeGreaterThan(0)
  })

  it('rejects loopback localhost vs 127.0.0.1 swap without redirecting', async () => {
    prismaMock.mcpOAuthClient.findUnique.mockResolvedValue(
      makeClient({ redirectUris: JSON.stringify(['http://localhost:3000/cb']) }),
    )
    const result = await resolveAuthorizeRequest(
      buildAuthorizeUrl({ redirect_uri: 'http://127.0.0.1:3000/cb' }),
      { sessionEmail: ADMIN_EMAIL },
    )
    expectHtmlError(result, 400)
  })

  it('accepts different loopback port on authorize', async () => {
    prismaMock.mcpOAuthClient.findUnique.mockResolvedValue(
      makeClient({ redirectUris: JSON.stringify(['http://localhost:3000/cb']) }),
    )
    const requested = 'http://localhost:59123/cb'
    const result = await resolveAuthorizeRequest(buildAuthorizeUrl({ redirect_uri: requested }), {
      sessionEmail: ADMIN_EMAIL,
    })
    const loc = expectRedirectUrl(result)
    expect(loc.origin).toBe(ISSUER)
    expect(loc.pathname).toBe('/oauth/consent')
    expect(prismaMock.mcpOAuthRequest.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ redirectUri: requested }) }),
    )
  })

  it('rejects redirect_uri containing # without redirecting', async () => {
    const result = await resolveAuthorizeRequest(
      buildAuthorizeUrl({ redirect_uri: REDIRECT_URI + '#frag' }),
      { sessionEmail: ADMIN_EMAIL },
    )
    expectHtmlError(result, 400)
  })

  it('rejects missing redirect_uri when client has multiple or zero registered URIs', async () => {
    prismaMock.mcpOAuthClient.findUnique.mockResolvedValue(
      makeClient({ redirectUris: JSON.stringify(['https://a.example/cb', 'https://b.example/cb']) }),
    )
    const multi = await resolveAuthorizeRequest(buildAuthorizeUrl({ redirect_uri: undefined }), {
      sessionEmail: ADMIN_EMAIL,
    })
    const multiErr = expectHtmlError(multi, 400)
    expect(multiErr.message).toContain('redirect_uri')

    prismaMock.mcpOAuthClient.findUnique.mockResolvedValue(makeClient({ redirectUris: '[]' }))
    const zero = await resolveAuthorizeRequest(buildAuthorizeUrl({ redirect_uri: undefined }), {
      sessionEmail: ADMIN_EMAIL,
    })
    expectHtmlError(zero, 400)
  })

  it('uses the single registered redirect_uri when redirect_uri is omitted', async () => {
    const result = await resolveAuthorizeRequest(buildAuthorizeUrl({ redirect_uri: undefined }), {
      sessionEmail: ADMIN_EMAIL,
    })
    expectRedirectUrl(result)
    expect(prismaMock.mcpOAuthRequest.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ redirectUri: REDIRECT_URI }) }),
    )
  })

  it('rejects duplicate query parameters with 400 html_error even when logged in', async () => {
    const url = buildAuthorizeUrl({ state: 'first-state' })
    url.searchParams.append('state', 'second-state')
    const result = await resolveAuthorizeRequest(url, { sessionEmail: ADMIN_EMAIL })
    expectHtmlError(result, 400)

    const url2 = buildAuthorizeUrl()
    url2.searchParams.append('client_id', 'pub-client-1')
    const result2 = await resolveAuthorizeRequest(url2, { sessionEmail: ADMIN_EMAIL })
    expectHtmlError(result2, 400)
    expect(prismaMock.mcpOAuthRequest.create).not.toHaveBeenCalled()
  })
})

describe('resolveAuthorizeRequest — Phase 2 errors (redirect to verified redirect_uri)', () => {
  it('rejects response_type != code via redirect with invalid_request and iss', async () => {
    const result = await resolveAuthorizeRequest(
      buildAuthorizeUrl({ response_type: 'token', state: 'keep-me' }),
      { sessionEmail: ADMIN_EMAIL },
    )
    const u = expectRedirectUrl(result)
    expect(u.origin + u.pathname).toBe(REDIRECT_URI)
    expect(u.searchParams.get('error')).toBe('invalid_request')
    expect(u.searchParams.get('error_description')).toBeTruthy()
    expect(u.searchParams.get('state')).toBe('keep-me')
    expect(u.searchParams.get('iss')).toBe(getCanonicalIssuer())
    expect(prismaMock.mcpOAuthRequest.create).not.toHaveBeenCalled()
  })

  it('rejects code_challenge_method plain (and missing method) with invalid_request + iss', async () => {
    for (const method of ['plain', undefined, 'S512']) {
      const result = await resolveAuthorizeRequest(
        buildAuthorizeUrl({ code_challenge_method: method, state: 'st' }),
        { sessionEmail: ADMIN_EMAIL },
      )
      const u = expectRedirectUrl(result)
      expect(u.searchParams.get('error')).toBe('invalid_request')
      expect(u.searchParams.get('state')).toBe('st')
      expect(u.searchParams.get('iss')).toBe(ISSUER)
    }
    expect(prismaMock.mcpOAuthRequest.create).not.toHaveBeenCalled()
  })

  it('rejects invalid code_challenge (wrong length or characters)', async () => {
    for (const challenge of ['short', 'a'.repeat(42), 'a'.repeat(44), 'a'.repeat(42) + '+']) {
      const result = await resolveAuthorizeRequest(
        buildAuthorizeUrl({ code_challenge: challenge }),
        { sessionEmail: ADMIN_EMAIL },
      )
      const u = expectRedirectUrl(result)
      expect(u.searchParams.get('error')).toBe('invalid_request')
      expect(u.searchParams.get('iss')).toBe(ISSUER)
    }
  })

  it('rejects state longer than 1024 chars via invalid_request redirect', async () => {
    const longState = 'x'.repeat(1025)
    const result = await resolveAuthorizeRequest(buildAuthorizeUrl({ state: longState }), {
      sessionEmail: ADMIN_EMAIL,
    })
    const u = expectRedirectUrl(result)
    expect(u.searchParams.get('error')).toBe('invalid_request')
    expect(u.searchParams.get('iss')).toBe(ISSUER)
  })

  it('accepts state of exactly 1024 chars', async () => {
    const state = 's'.repeat(1024)
    const result = await resolveAuthorizeRequest(buildAuthorizeUrl({ state }), {
      sessionEmail: ADMIN_EMAIL,
    })
    expectRedirectUrl(result)
    expect(prismaMock.mcpOAuthRequest.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ state }) }),
    )
  })

  it('returns invalid_target redirect when resource does not match any DB integration', async () => {
    const result = await resolveAuthorizeRequest(
      buildAuthorizeUrl({ resource: 'https://unrelated.example.com/mcp/other', state: 'st-res' }),
      { sessionEmail: ADMIN_EMAIL },
    )
    const u = expectRedirectUrl(result)
    expect(u.origin + u.pathname).toBe(REDIRECT_URI)
    expect(u.searchParams.get('error')).toBe('invalid_target')
    expect(u.searchParams.get('state')).toBe('st-res')
    expect(u.searchParams.get('iss')).toBe(getCanonicalIssuer())
    expect(prismaMock.mcpOAuthRequest.create).not.toHaveBeenCalled()
  })

  it('selects the integration matching resource (via sameResource)', async () => {
    const second = makeIntegration({ id: 'int-2', slug: 'other-mcp', name: 'Other' })
    prismaMock.mcpIntegration.findMany.mockResolvedValue([makeIntegration(), second])

    const result = await resolveAuthorizeRequest(
      buildAuthorizeUrl({ resource: `${ISSUER}/mcp/other-mcp/`, state: 'st-ok' }),
      { sessionEmail: ADMIN_EMAIL },
    )
    const u = expectRedirectUrl(result)
    expect(u.pathname).toBe('/oauth/consent')
    expect(prismaMock.mcpOAuthRequest.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          integrationId: 'int-2',
          resource: `${ISSUER}/mcp/other-mcp`,
          state: 'st-ok',
        }),
      }),
    )
  })

  it('returns invalid_scope when non-empty scope filters down to nothing', async () => {
    const result = await resolveAuthorizeRequest(
      buildAuthorizeUrl({ scope: 'openid email profile', state: 'sc-st' }),
      { sessionEmail: ADMIN_EMAIL },
    )
    const u = expectRedirectUrl(result)
    expect(u.searchParams.get('error')).toBe('invalid_scope')
    expect(u.searchParams.get('state')).toBe('sc-st')
    expect(u.searchParams.get('iss')).toBe(ISSUER)
  })

  it('filters mixed scope down to downstream scopes and joins them', async () => {
    const result = await resolveAuthorizeRequest(
      buildAuthorizeUrl({ scope: 'openid mcp:write mcp:read unknown' }),
      { sessionEmail: ADMIN_EMAIL },
    )
    expectRedirectUrl(result)
    expect(prismaMock.mcpOAuthRequest.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ scopes: 'mcp:write mcp:read' }) }),
    )
  })

  it('stores both downstream scopes when scope omitted or blank, and only explicit scopes when given', async () => {
    prismaMock.mcpIntegration.findMany.mockResolvedValue([
      makeIntegration({ defaultScopes: 'mcp:read' }),
    ])
    await resolveAuthorizeRequest(buildAuthorizeUrl({ scope: undefined }), {
      sessionEmail: ADMIN_EMAIL,
    })
    expect(prismaMock.mcpOAuthRequest.create).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ scopes: 'mcp:read mcp:write' }) }),
    )

    await resolveAuthorizeRequest(buildAuthorizeUrl({ scope: '   ' }), {
      sessionEmail: ADMIN_EMAIL,
    })
    expect(prismaMock.mcpOAuthRequest.create).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ scopes: 'mcp:read mcp:write' }) }),
    )

    await resolveAuthorizeRequest(buildAuthorizeUrl({ scope: '' }), {
      sessionEmail: ADMIN_EMAIL,
    })
    expect(prismaMock.mcpOAuthRequest.create).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ scopes: 'mcp:read mcp:write' }) }),
    )

    await resolveAuthorizeRequest(buildAuthorizeUrl({ scope: 'mcp:read' }), {
      sessionEmail: ADMIN_EMAIL,
    })
    expect(prismaMock.mcpOAuthRequest.create).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ scopes: 'mcp:read' }) }),
    )
  })

  it('after omitted scope (record has both), consent selection narrows granted code scopes', async () => {
    prismaMock.mcpOAuthRequest.findUnique.mockResolvedValue(
      makeRequestRow({ scopes: 'mcp:read mcp:write' }),
    )
    const result = await submitConsentDecision({
      reqId: 'req-1',
      decision: 'allow',
      selectedScopes: ['mcp:read'],
      sessionEmail: ADMIN_EMAIL,
    })
    expectRedirectUrl(result)
    const codeData = (
      prismaMock.mcpAuthorizationCode.create.mock.calls[0][0] as { data: Record<string, unknown> }
    ).data
    expect(codeData.scopes).toBe('mcp:read')
  })

  it('returns 503 html_error when there are no integrations in DB', async () => {
    prismaMock.mcpIntegration.findMany.mockResolvedValue([])
    const result = await resolveAuthorizeRequest(buildAuthorizeUrl(), { sessionEmail: ADMIN_EMAIL })
    const err = expectHtmlError(result, 503)
    expect(err.message).toBe('Прокси ещё не настроен владельцем')
  })

  it('returns 503 html_error when default target integration is disabled (all integrations disabled)', async () => {
    const disabled = makeIntegration({ id: 'int-a', slug: 'disabled-one', enabled: false })
    prismaMock.mcpIntegration.findMany.mockResolvedValue([disabled])

    const result = await resolveAuthorizeRequest(buildAuthorizeUrl(), { sessionEmail: ADMIN_EMAIL })
    const err = expectHtmlError(result, 503)
    expect(err.message).toBe('Интеграция выключена владельцем в админке.')
    expect(prismaMock.mcpOAuthRequest.create).not.toHaveBeenCalled()
  })

  it('defaults neutrally to first enabled integration by createdAt when resource omitted', async () => {
    const disabledEarly = makeIntegration({
      id: 'int-disabled-early',
      slug: 'disabled-early',
      enabled: false,
      createdAt: new Date('2026-01-01T00:00:00Z'),
    })
    const enabledLater = makeIntegration({
      id: 'int-enabled-later',
      slug: 'enabled-later',
      enabled: true,
      createdAt: new Date('2026-02-01T00:00:00Z'),
    })
    prismaMock.mcpIntegration.findMany.mockResolvedValue([disabledEarly, enabledLater])

    await resolveAuthorizeRequest(buildAuthorizeUrl(), { sessionEmail: ADMIN_EMAIL })
    expect(prismaMock.mcpOAuthRequest.create).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ integrationId: 'int-enabled-later' }) }),
    )
    expect(prismaMock.mcpIntegration.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ orderBy: { createdAt: 'asc' } }),
    )
  })
})

describe('resolveAuthorizeRequest — owner session & consent request', () => {
  it('returns 403 html_error (no login redirect loop) when NextAuth session exists but sessionEmail is null', async () => {
    const result = await resolveAuthorizeRequest(buildAuthorizeUrl(), {
      sessionEmail: null,
      sessionExists: true,
    })
    const err = expectHtmlError(result, 403)
    expect(err.message).toContain('MCP_OAUTH_ADMIN_EMAILS')
    expect(prismaMock.mcpOAuthRequest.create).not.toHaveBeenCalled()
  })

  it('redirects to login when sessionEmail is null and sessionExists is explicitly false', async () => {
    const result = await resolveAuthorizeRequest(buildAuthorizeUrl(), {
      sessionEmail: null,
      sessionExists: false,
    })
    const u = expectRedirectUrl(result)
    expect(u.pathname).toBe('/admin/login')
  })

  it('redirects unauthenticated user to /admin/login with clean callbackUrl of known params only', async () => {
    const url = buildAuthorizeUrl({
      scope: 'mcp:read mcp:write',
      state: 'state with spaces & symbols',
      resource: `${ISSUER}/mcp/yandex-mail`,
    })
    url.searchParams.set('evil_extra', 'https://evil.example')
    url.searchParams.set('response_type', 'code')

    const result = await resolveAuthorizeRequest(url, { sessionEmail: null })
    const loc = expectRedirectUrl(result)

    expect(loc.origin).toBe(ISSUER)
    expect(loc.pathname).toBe('/admin/login')
    const callbackUrl = loc.searchParams.get('callbackUrl')
    expect(callbackUrl).toBeTruthy()
    expect(callbackUrl!.startsWith('/oauth/authorize?')).toBe(true)
    expect(safeAdminCallbackUrl(callbackUrl)).toBe(callbackUrl)

    const inner = new URLSearchParams(callbackUrl!.slice('/oauth/authorize?'.length))
    expect(inner.get('client_id')).toBe('pub-client-1')
    expect(inner.get('redirect_uri')).toBe(REDIRECT_URI)
    expect(inner.get('response_type')).toBe('code')
    expect(inner.get('code_challenge')).toBe(CHALLENGE)
    expect(inner.get('code_challenge_method')).toBe('S256')
    expect(inner.get('scope')).toBe('mcp:read mcp:write')
    expect(inner.get('state')).toBe('state with spaces & symbols')
    expect(inner.get('resource')).toBe(`${ISSUER}/mcp/yandex-mail`)
    expect(inner.has('evil_extra')).toBe(false)
    expect(prismaMock.mcpOAuthRequest.create).not.toHaveBeenCalled()
  })

  it('creates McpOAuthRequest and redirects to /oauth/consent?req=... with audit when session exists', async () => {
    const before = Date.now()
    const result = await resolveAuthorizeRequest(
      buildAuthorizeUrl({ scope: 'mcp:read mcp:write', state: 'my-state' }),
      { sessionEmail: ADMIN_EMAIL },
    )
    const after = Date.now()

    const loc = expectRedirectUrl(result)
    expect(loc.origin).toBe(ISSUER)
    expect(loc.pathname).toBe('/oauth/consent')
    const reqId = loc.searchParams.get('req')
    expect(reqId).toBeTruthy()

    expect(prismaMock.mcpOAuthRequest.create).toHaveBeenCalledTimes(1)
    const createArg = prismaMock.mcpOAuthRequest.create.mock.calls[0][0] as {
      data: Record<string, unknown>
    }
    expect(createArg.data).toMatchObject({
      id: reqId,
      clientRefId: 'client-pk-1',
      integrationId: 'int-pk-1',
      subjectEmail: ADMIN_EMAIL,
      redirectUri: REDIRECT_URI,
      codeChallenge: CHALLENGE,
      scopes: 'mcp:read mcp:write',
      state: 'my-state',
      resource: `${ISSUER}/mcp/yandex-mail`,
    })
    const expiresAt = createArg.data.expiresAt as Date
    expect(expiresAt.getTime()).toBeGreaterThanOrEqual(before + 10 * 60 * 1000)
    expect(expiresAt.getTime()).toBeLessThanOrEqual(after + 10 * 60 * 1000 + 1000)

    expect(auditMock.recordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'authorize_requested',
        clientId: 'pub-client-1',
        integrationId: 'int-pk-1',
        integrationSlug: 'yandex-mail',
        outcome: 'ok',
      }),
    )
  })

  it('stores state as null when state parameter is omitted', async () => {
    await resolveAuthorizeRequest(buildAuthorizeUrl({ state: undefined }), {
      sessionEmail: ADMIN_EMAIL,
    })
    expect(prismaMock.mcpOAuthRequest.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ state: null }) }),
    )
  })
})

describe('validateConsentSecurityHeaders and parseConsentFormBody', () => {
  const baseHeaders = {
    contentType: 'application/x-www-form-urlencoded',
    origin: null as string | null,
    host: 'selickiy.space',
    secFetchSite: 'same-origin' as string | null,
  }

  it('requires application/x-www-form-urlencoded Content-Type', () => {
    expect(validateConsentSecurityHeaders({ ...baseHeaders }).ok).toBe(true)
    expect(
      validateConsentSecurityHeaders({ ...baseHeaders, contentType: 'application/x-www-form-urlencoded; charset=UTF-8' }).ok,
    ).toBe(true)
    const bad = validateConsentSecurityHeaders({ ...baseHeaders, contentType: 'application/json' })
    expect(bad.ok).toBe(false)
    if (!bad.ok) expect(bad.status).toBe(400)
    const missing = validateConsentSecurityHeaders({ ...baseHeaders, contentType: null })
    expect(missing.ok).toBe(false)
  })

  it('validates Origin against request host or canonical issuer host and enforces HTTPS outside loopback', () => {
    expect(validateConsentSecurityHeaders({ ...baseHeaders, origin: ISSUER }).ok).toBe(true)
    expect(
      validateConsentSecurityHeaders({ ...baseHeaders, origin: 'http://127.0.0.1:4321', host: '127.0.0.1:4321' }).ok,
    ).toBe(true)
    expect(
      validateConsentSecurityHeaders({
        ...baseHeaders,
        origin: 'http://localhost:3000',
        host: 'localhost:3000',
        secFetchSite: null,
      }).ok,
    ).toBe(true)

    const insecureProd = validateConsentSecurityHeaders({
      ...baseHeaders,
      origin: 'http://selickiy.space',
      host: 'selickiy.space',
    })
    expect(insecureProd.ok).toBe(false)
    if (!insecureProd.ok) expect(insecureProd.status).toBe(403)

    const evil = validateConsentSecurityHeaders({ ...baseHeaders, origin: 'https://evil.example' })
    expect(evil.ok).toBe(false)
    if (!evil.ok) expect(evil.status).toBe(403)

    const badUrl = validateConsentSecurityHeaders({ ...baseHeaders, origin: 'not a url' })
    expect(badUrl.ok).toBe(false)
    if (!badUrl.ok) expect(badUrl.status).toBe(403)
  })

  it('checks Sec-Fetch-Site even when Origin is valid, while allowing Origin without Sec-Fetch-Site', () => {
    const crossSiteWithOrigin = validateConsentSecurityHeaders({
      ...baseHeaders,
      origin: ISSUER,
      secFetchSite: 'cross-site',
    })
    expect(crossSiteWithOrigin.ok).toBe(false)
    if (!crossSiteWithOrigin.ok) expect(crossSiteWithOrigin.status).toBe(403)

    expect(
      validateConsentSecurityHeaders({ ...baseHeaders, origin: ISSUER, secFetchSite: 'same-site' }).ok,
    ).toBe(false)
    expect(
      validateConsentSecurityHeaders({ ...baseHeaders, origin: ISSUER, secFetchSite: 'same-origin' }).ok,
    ).toBe(true)
    expect(
      validateConsentSecurityHeaders({ ...baseHeaders, origin: ISSUER, secFetchSite: null }).ok,
    ).toBe(true)
    expect(
      validateConsentSecurityHeaders({ ...baseHeaders, origin: ISSUER, secFetchSite: '' }).ok,
    ).toBe(true)
  })

  it('requires sec-fetch-site same-origin/none when Origin is absent', () => {
    expect(validateConsentSecurityHeaders({ ...baseHeaders, origin: null, secFetchSite: 'same-origin' }).ok).toBe(true)
    expect(validateConsentSecurityHeaders({ ...baseHeaders, origin: null, secFetchSite: 'none' }).ok).toBe(true)
    for (const sfs of ['cross-site', 'same-site', null, '']) {
      const res = validateConsentSecurityHeaders({ ...baseHeaders, origin: null, secFetchSite: sfs })
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.status).toBe(403)
    }
  })

  it('rejects bodies over 32 KB', () => {
    const huge = 'req=' + 'a'.repeat(32 * 1024) + '&decision=allow'
    const res = parseConsentFormBody(huge)
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.status).toBe(400)
  })

  it('rejects repeated req or decision, missing req, and unknown decision', () => {
    for (const body of [
      'req=r1&req=r2&decision=allow',
      'req=r1&decision=allow&decision=deny',
      'decision=allow',
      'req=&decision=allow',
      'req=r1',
      'req=r1&decision=maybe',
      '',
    ]) {
      const res = parseConsentFormBody(body)
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.status).toBe(400)
    }
  })

  it('parses single req, decision and repeated scope values', () => {
    const res = parseConsentFormBody('req=abc-123&decision=allow&scope=mcp%3Aread&scope=mcp%3Awrite&scope=mcp%3Aread')
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.value.reqId).toBe('abc-123')
    expect(res.value.decision).toBe('allow')
    expect(res.value.selectedScopes).toEqual(['mcp:read', 'mcp:write', 'mcp:read'])
  })
})

describe('submitConsentDecision', () => {
  it('redirects unauthenticated user to /admin/login with safe callbackUrl and does not consume req', async () => {
    const result = await submitConsentDecision({
      reqId: 'req-xyz',
      decision: 'allow',
      selectedScopes: ['mcp:read'],
      sessionEmail: null,
    })
    const u = expectRedirectUrl(result)
    expect(u.origin).toBe(ISSUER)
    expect(u.pathname).toBe('/admin/login')
    const callbackUrl = u.searchParams.get('callbackUrl')
    expect(callbackUrl).toBe('/oauth/consent?req=' + encodeURIComponent('req-xyz'))
    expect(safeAdminCallbackUrl(callbackUrl)).toBe(callbackUrl)
    expect(prismaMock.mcpOAuthRequest.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.mcpAuthorizationCode.create).not.toHaveBeenCalled()
  })

  it('prevents path traversal in callbackUrl for malicious reqId values', async () => {
    const evilReqId = '../../admin/settings?x=1'
    const result = await submitConsentDecision({
      reqId: evilReqId,
      decision: 'deny',
      selectedScopes: [],
      sessionEmail: null,
    })
    const u = expectRedirectUrl(result)
    const callbackUrl = u.searchParams.get('callbackUrl')
    expect(callbackUrl).toBeTruthy()
    expect(callbackUrl!.startsWith('/oauth/consent?req=')).toBe(true)
    expect(safeAdminCallbackUrl(callbackUrl)).toBe(callbackUrl)
    expect(u.searchParams.get('x')).toBeNull()
  })

  it('rejects nonexistent req with 400 HTML without calling updateMany', async () => {
    prismaMock.mcpOAuthRequest.findUnique.mockResolvedValue(null)
    const result = await submitConsentDecision({
      reqId: 'missing-req',
      decision: 'allow',
      selectedScopes: ['mcp:read'],
      sessionEmail: ADMIN_EMAIL,
    })
    const err = expectHtmlError(result, 400)
    expect(err.message).toContain('чужой')
    expect(prismaMock.mcpOAuthRequest.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.mcpAuthorizationCode.create).not.toHaveBeenCalled()
  })

  it('rejects someone else\'s req (subjectEmail mismatch) without consuming it', async () => {
    prismaMock.mcpOAuthRequest.findUnique.mockResolvedValue(
      makeRequestRow({ subjectEmail: 'someone-else@example.com' }),
    )
    const result = await submitConsentDecision({
      reqId: 'req-1',
      decision: 'allow',
      selectedScopes: ['mcp:read'],
      sessionEmail: ADMIN_EMAIL,
    })
    expectHtmlError(result, 400)
    expect(prismaMock.mcpOAuthRequest.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.mcpAuthorizationCode.create).not.toHaveBeenCalled()
  })

  it('rejects already consumed or expired req when updateMany count !== 1', async () => {
    prismaMock.mcpOAuthRequest.updateMany.mockResolvedValue({ count: 0 })
    const result = await submitConsentDecision({
      reqId: 'req-1',
      decision: 'allow',
      selectedScopes: ['mcp:read'],
      sessionEmail: ADMIN_EMAIL,
    })
    const err = expectHtmlError(result, 400)
    expect(err.message).toBe('Запрос устарел или уже обработан.')
    expect(prismaMock.mcpAuthorizationCode.create).not.toHaveBeenCalled()

    const whereArg = (prismaMock.mcpOAuthRequest.updateMany.mock.calls[0][0] as { where: Record<string, unknown> }).where
    expect(whereArg.id).toBe('req-1')
    expect(whereArg.consumedAt).toBeNull()
    expect(whereArg.subjectEmail).toBe(ADMIN_EMAIL)
    expect(whereArg.expiresAt).toEqual({ gt: expect.any(Date) })
  })

  it('allows first submission and rejects replay of the same req (atomic consume)', async () => {
    const row = makeRequestRow({ scopes: 'mcp:read' })
    prismaMock.mcpOAuthRequest.findUnique.mockImplementation(async () => ({ ...row }))
    prismaMock.mcpOAuthRequest.updateMany.mockImplementation(async () => {
      if (row.consumedAt !== null) return { count: 0 }
      row.consumedAt = new Date()
      return { count: 1 }
    })

    const first = await submitConsentDecision({
      reqId: row.id,
      decision: 'allow',
      selectedScopes: ['mcp:read'],
      sessionEmail: ADMIN_EMAIL,
    })
    expectRedirectUrl(first)
    expect(prismaMock.mcpAuthorizationCode.create).toHaveBeenCalledTimes(1)

    const second = await submitConsentDecision({
      reqId: row.id,
      decision: 'allow',
      selectedScopes: ['mcp:read'],
      sessionEmail: ADMIN_EMAIL,
    })
    expectHtmlError(second, 400)
    expect(prismaMock.mcpAuthorizationCode.create).toHaveBeenCalledTimes(1)
  })

  it('decision=deny redirects with access_denied, state and exact iss, creates no code, writes audit', async () => {
    const customRedirect = 'https://client.example.com/callback?existing=1'
    prismaMock.mcpOAuthRequest.findUnique.mockResolvedValue(
      makeRequestRow({ redirectUri: customRedirect, state: 'deny-state' }),
    )

    const result = await submitConsentDecision({
      reqId: 'req-1',
      decision: 'deny',
      selectedScopes: ['mcp:read', 'mcp:write'],
      sessionEmail: ADMIN_EMAIL,
    })
    const u = expectRedirectUrl(result)
    expect(u.origin + u.pathname).toBe('https://client.example.com/callback')
    expect(u.searchParams.get('existing')).toBe('1')
    expect(u.searchParams.get('error')).toBe('access_denied')
    expect(u.searchParams.get('code')).toBeNull()
    expect(u.searchParams.get('state')).toBe('deny-state')
    expect(u.searchParams.get('iss')).toBe(getCanonicalIssuer())
    expect(u.searchParams.get('iss')).toBe(ISSUER)

    expect(prismaMock.mcpAuthorizationCode.create).not.toHaveBeenCalled()
    expect(prismaMock.mcpOAuthGrant.create).not.toHaveBeenCalled()
    expect(auditMock.recordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: 'consent_denied', outcome: 'denied' }),
    )
  })

  it('decision=allow issues code with narrowed scope: injected mcp:write is dropped when client asked only mcp:read', async () => {
    prismaMock.mcpOAuthRequest.findUnique.mockResolvedValue(
      makeRequestRow({ scopes: 'mcp:read', state: null }),
    )

    const result = await submitConsentDecision({
      reqId: 'req-1',
      decision: 'allow',
      selectedScopes: ['mcp:read', 'mcp:write', 'admin:root'],
      sessionEmail: ADMIN_EMAIL,
    })
    const u = expectRedirectUrl(result)

    expect(u.origin + u.pathname).toBe(REDIRECT_URI)
    expect(u.searchParams.get('state')).toBeNull()
    expect(u.searchParams.has('state')).toBe(false)
    expect(u.searchParams.get('iss')).toBe(getCanonicalIssuer())
    expect(getCanonicalIssuer().endsWith('/')).toBe(false)
    expect(result.kind === 'redirect' && result.location.includes('iss=https%3A%2F%2Fselickiy.space')).toBe(true)

    const code = u.searchParams.get('code')
    expect(code).toBeTruthy()
    expect(code!.startsWith('mcp_ac_')).toBe(true)

    expect(prismaMock.mcpAuthorizationCode.create).toHaveBeenCalledTimes(1)
    const codeData = (prismaMock.mcpAuthorizationCode.create.mock.calls[0][0] as { data: Record<string, unknown> }).data
    expect(codeData.scopes).toBe('mcp:read')
    expect(codeData.codeHash).toBe(hashToken(code!))
    expect(codeData.codeHash).not.toBe(code)
    expect(codeData.redirectUri).toBe(REDIRECT_URI)
    expect(codeData.codeChallenge).toBe(CHALLENGE)
    expect(codeData.clientRefId).toBe('client-pk-1')
    expect(codeData.subjectEmail).toBe(ADMIN_EMAIL)
    expect(codeData.resource).toBe(`${ISSUER}/mcp/yandex-mail`)

    const grantData = (prismaMock.mcpOAuthGrant.create.mock.calls[0][0] as { data: Record<string, unknown> }).data
    expect(grantData.scopes).toBe('mcp:read')
    expect(codeData.grantId).toBe('grant-new-1')

    expect(auditMock.recordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: 'consent_allowed', outcome: 'ok' }),
    )
  })

  it('decision=allow updates existing active grant instead of creating a new one and respects codeTtlSeconds', async () => {
    prismaMock.mcpOAuthGrant.findFirst.mockResolvedValue({ id: 'grant-existing-9' })
    prismaMock.siteSetting.findUnique.mockResolvedValue({
      key: 'mcp.oauthSettings',
      value: JSON.stringify({ codeTtlSeconds: 120 }),
    })

    const before = Date.now()
    const result = await submitConsentDecision({
      reqId: 'req-1',
      decision: 'allow',
      selectedScopes: ['mcp:read'],
      sessionEmail: ADMIN_EMAIL,
    })
    const after = Date.now()

    expectRedirectUrl(result)
    expect(prismaMock.mcpOAuthGrant.findFirst).toHaveBeenCalledWith({
      where: {
        clientRefId: 'client-pk-1',
        integrationId: 'int-pk-1',
        subjectEmail: ADMIN_EMAIL,
        resource: `${ISSUER}/mcp/yandex-mail`,
        revokedAt: null,
      },
    })
    expect(prismaMock.mcpOAuthGrant.create).not.toHaveBeenCalled()
    expect(prismaMock.mcpOAuthGrant.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'grant-existing-9' },
        data: expect.objectContaining({ scopes: 'mcp:read', redirectUri: REDIRECT_URI }),
      }),
    )
    const codeData = (prismaMock.mcpAuthorizationCode.create.mock.calls[0][0] as { data: Record<string, unknown> }).data
    expect(codeData.grantId).toBe('grant-existing-9')
    const expiresAt = codeData.expiresAt as Date
    expect(expiresAt.getTime()).toBeGreaterThanOrEqual(before + 120 * 1000)
    expect(expiresAt.getTime()).toBeLessThanOrEqual(after + 120 * 1000 + 1000)
  })

  it('rejects when selected scopes produce empty intersection with record.scopes (access_denied, no code)', async () => {
    prismaMock.mcpOAuthRequest.findUnique.mockResolvedValue(
      makeRequestRow({ scopes: 'mcp:read', state: 'keep-s' }),
    )

    for (const selectedScopes of [[], ['mcp:write'], ['unknown:scope']]) {
      prismaMock.mcpAuthorizationCode.create.mockClear()
      const result = await submitConsentDecision({
        reqId: 'req-1',
        decision: 'allow',
        selectedScopes,
        sessionEmail: ADMIN_EMAIL,
      })
      const u = expectRedirectUrl(result)
      expect(u.searchParams.get('error')).toBe('access_denied')
      expect(u.searchParams.get('code')).toBeNull()
      expect(u.searchParams.get('state')).toBe('keep-s')
      expect(u.searchParams.get('iss')).toBe(ISSUER)
      expect(prismaMock.mcpAuthorizationCode.create).not.toHaveBeenCalled()
    }
  })

  it('rejects unknown decision with 400 HTML and does not consume req', async () => {
    const result = await submitConsentDecision({
      reqId: 'req-1',
      decision: 'maybe',
      selectedScopes: ['mcp:read'],
      sessionEmail: ADMIN_EMAIL,
    })
    expectHtmlError(result, 400)
    expect(prismaMock.mcpOAuthRequest.updateMany).not.toHaveBeenCalled()
  })
})

describe('escapeHtml and renderOAuthErrorHtml', () => {
  it('escapeHtml escapes &, <, >, ", \' and neutralizes <script>', () => {
    const escaped = escapeHtml('<script>alert("x")</script> & \'')
    expect(escaped).not.toContain('<script>')
    expect(escaped).not.toContain('</script>')
    expect(escaped).not.toContain('<')
    expect(escaped).not.toContain('>')
    expect(escaped).not.toContain('"')
    expect(escaped).not.toContain("'")
    expect(escaped).toBe('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;')
  })

  it('renderOAuthErrorHtml returns full Russian HTML document with escaped message and no external resources', () => {
    const html = renderOAuthErrorHtml(503, 'Ошибка: <script>alert(1)</script> & "тест"')
    expect(html.startsWith('<!doctype html>')).toBe(true)
    expect(html).toContain('<html lang="ru">')
    expect(html).toContain('<meta charset="utf-8">')
    expect(html).toContain('<style>')
    expect(html).toContain('Ошибка: &lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;тест&quot;')
    expect(html).not.toContain('<script>')
    expect(html).not.toMatch(/src=["']https?:/i)
    expect(html).not.toMatch(/href=["']https?:/i)
    expect(html).toContain('<a class="btn" href="/admin/mcp">Вернуться в админку MCP</a>')
    expect(html).not.toContain('>На главную</a>')
  })
})

describe('route handlers: GET /oauth/authorize and POST /oauth/consent/decision', () => {
  it('GET returns HTML error with security headers and NO Location header on Phase 1 failure', async () => {
    prismaMock.mcpOAuthClient.findUnique.mockResolvedValue(null)
    const req = new Request(buildAuthorizeUrl().toString(), { method: 'GET' })
    const res = await authorizeGet(req)

    expect(res.status).toBe(400)
    expect(res.headers.get('location')).toBeNull()
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(res.headers.get('x-frame-options')).toBe('DENY')
    expect(res.headers.get('content-security-policy')).toBe("frame-ancestors 'none'")
    // no-referrer makes browsers send Origin: null on form POST (breaks CSRF Origin check).
    expect(res.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin')
    const body = await res.text()
    expect(body).toContain('<!doctype html>')
  })

  it('GET uses getMcpAdminSession and returns 302 redirect with Cache-Control: no-store', async () => {
    adminAuthMock.getMcpAdminSession.mockResolvedValue({ email: ADMIN_EMAIL })
    const req = new Request(buildAuthorizeUrl().toString(), { method: 'GET' })
    const res = await authorizeGet(req)

    expect(adminAuthMock.getMcpAdminSession).toHaveBeenCalled()
    expect(res.status).toBe(302)
    expect(res.headers.get('cache-control')).toBe('no-store')
    // no-referrer makes browsers send Origin: null on form POST (breaks CSRF Origin check).
    expect(res.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin')
    const loc = res.headers.get('location')
    expect(loc).toBeTruthy()
    expect(loc!.startsWith(`${ISSUER}/oauth/consent?req=`)).toBe(true)
  })

  it('GET redirects unauthenticated user (no NextAuth session) to login', async () => {
    adminAuthMock.getMcpAdminSession.mockResolvedValue(null)
    nextAuthMock.getServerSession.mockResolvedValue(null)
    const req = new Request(buildAuthorizeUrl().toString(), { method: 'GET' })
    const res = await authorizeGet(req)
    expect(res.status).toBe(302)
    const loc = res.headers.get('location')
    expect(loc).toBeTruthy()
    expect(new URL(loc!).pathname).toBe('/admin/login')
    expect(nextAuthMock.getServerSession).toHaveBeenCalledTimes(1)
    expect(prismaMock.mcpOAuthRequest.create).not.toHaveBeenCalled()
  })

  it('GET returns 403 HTML instead of login loop when NextAuth session exists but MCP admin session is null', async () => {
    adminAuthMock.getMcpAdminSession.mockResolvedValue(null)
    nextAuthMock.getServerSession.mockResolvedValue({ user: { email: ADMIN_EMAIL } })
    const req = new Request(buildAuthorizeUrl().toString(), { method: 'GET' })
    const res = await authorizeGet(req)

    expect(res.status).toBe(403)
    expect(res.headers.get('location')).toBeNull()
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(res.headers.get('x-frame-options')).toBe('DENY')
    expect(res.headers.get('content-security-policy')).toBe("frame-ancestors 'none'")
    // no-referrer makes browsers send Origin: null on form POST (breaks CSRF Origin check).
    expect(res.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin')
    const body = await res.text()
    expect(body).toContain('MCP_OAUTH_ADMIN_EMAILS')
    expect(body).toContain('href="/admin/mcp"')
    expect(prismaMock.mcpOAuthRequest.create).not.toHaveBeenCalled()
  })

  function makeDecisionRequest(options: {
    body?: string
    contentType?: string | null
    origin?: string | null
    host?: string
    secFetchSite?: string
  } = {}): Request {
    const headers = new Headers()
    const contentType = options.contentType === undefined ? 'application/x-www-form-urlencoded' : options.contentType
    if (contentType !== null) headers.set('content-type', contentType)
    if (options.origin !== undefined && options.origin !== null) headers.set('origin', options.origin)
    if (options.host !== undefined) headers.set('host', options.host)
    if (options.secFetchSite !== undefined) headers.set('sec-fetch-site', options.secFetchSite)

    const body =
      options.body !== undefined
        ? options.body
        : 'req=req-1&decision=allow&scope=mcp%3Aread'
    return new Request(`${ISSUER}/oauth/consent/decision`, {
      method: 'POST',
      headers,
      body,
    })
  }

  it('POST issues code redirect with code, state, exact iss and required headers', async () => {
    const req = makeDecisionRequest({
      origin: ISSUER,
      body: 'req=req-1&decision=allow&scope=mcp%3Aread&scope=mcp%3Awrite',
    })
    const res = await consentDecisionPost(req)

    expect(res.status).toBe(302)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(res.headers.get('pragma')).toBe('no-cache')
    // no-referrer makes browsers send Origin: null on form POST (breaks CSRF Origin check).
    expect(res.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin')
    const loc = res.headers.get('location')
    expect(loc).toBeTruthy()
    const u = new URL(loc!)
    expect(u.searchParams.get('code')).toBeTruthy()
    expect(u.searchParams.get('state')).toBe('state-123')
    expect(u.searchParams.get('iss')).toBe(getCanonicalIssuer())
  })

  it('POST returns 403 HTML on bad Origin or missing Sec-Fetch-Site without Origin', async () => {
    const badOrigin = await consentDecisionPost(
      makeDecisionRequest({ origin: 'https://evil.example', host: ISSUER.replace('https://', '') }),
    )
    expect(badOrigin.status).toBe(403)
    expect(badOrigin.headers.get('location')).toBeNull()
    expect(badOrigin.headers.get('content-type')).toContain('text/html')

    const noOriginNoSfs = await consentDecisionPost(
      makeDecisionRequest({ origin: null, host: 'selickiy.space', contentType: 'application/x-www-form-urlencoded' }),
    )
    expect(noOriginNoSfs.status).toBe(403)

    const withSfs = await consentDecisionPost(
      makeDecisionRequest({
        origin: null,
        host: 'selickiy.space',
        secFetchSite: 'same-origin',
      }),
    )
    expect(withSfs.status).toBe(302)
  })

  it('POST returns 400 HTML on non-urlencoded content-type and duplicate req', async () => {
    const jsonReq = await consentDecisionPost(
      makeDecisionRequest({ contentType: 'application/json', origin: ISSUER, body: '{"req":"req-1"}' }),
    )
    expect(jsonReq.status).toBe(400)
    expect(jsonReq.headers.get('location')).toBeNull()

    const dup = await consentDecisionPost(
      makeDecisionRequest({ origin: ISSUER, body: 'req=req-1&req=req-2&decision=allow' }),
    )
    expect(dup.status).toBe(400)
    expect(prismaMock.mcpOAuthRequest.updateMany).not.toHaveBeenCalled()
  })

  it('POST returns 413 immediately on oversized Content-Length without reading the stream', async () => {
    let pullCount = 0
    const tinyChunk = new Uint8Array(64).fill(97)
    // Endless stream of tiny chunks: without the early Content-Length guard it would pull >300 times.
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pullCount += 1
        controller.enqueue(tinyChunk)
      },
    })
    const headers = new Headers({
      'content-type': 'application/x-www-form-urlencoded',
      origin: ISSUER,
      'content-length': String(40 * 1024),
    })
    const req = new Request(`${ISSUER}/oauth/consent/decision`, {
      method: 'POST',
      headers,
      body: stream,
      duplex: 'half',
    } as RequestInit)
    req.headers.set('content-length', String(40 * 1024))

    const res = await consentDecisionPost(req)
    expect(res.status).toBe(413)
    expect(res.headers.get('location')).toBeNull()
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(res.headers.get('x-frame-options')).toBe('DENY')
    expect(await res.text()).toContain('Тело запроса слишком большое')
    expect(pullCount).toBeLessThan(50)
    expect(prismaMock.mcpOAuthRequest.updateMany).not.toHaveBeenCalled()
  })

  it('POST returns 413 for streaming body > 32 KB without Content-Length (bounded stream read)', async () => {
    const chunkSize = 16 * 1024
    const totalChunks = 10 // 160 KB total
    let chunksEnqueued = 0
    const chunk = new Uint8Array(chunkSize).fill(97) // 'a'

    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (chunksEnqueued >= totalChunks) {
          controller.close()
          return
        }
        chunksEnqueued += 1
        controller.enqueue(chunk)
      },
    })

    const headers = new Headers({
      'content-type': 'application/x-www-form-urlencoded',
      origin: ISSUER,
    })
    const req = new Request(`${ISSUER}/oauth/consent/decision`, {
      method: 'POST',
      headers,
      body: stream,
      duplex: 'half',
    } as RequestInit)
    req.headers.delete('content-length')
    expect(req.headers.get('content-length')).toBeNull()

    const res = await consentDecisionPost(req)
    expect(res.status).toBe(413)
    expect(res.headers.get('location')).toBeNull()
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(res.headers.get('x-frame-options')).toBe('DENY')
    expect(await res.text()).toContain('Тело запроса слишком большое')
    // Must abort early via streaming limit, NOT buffer the whole 160 KB body.
    expect(chunksEnqueued).toBeLessThan(totalChunks)
    expect(prismaMock.mcpOAuthRequest.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.mcpAuthorizationCode.create).not.toHaveBeenCalled()
  })

  it('POST returns 400 HTML when body stream fails with a non-limit read error', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('req=req-1&'))
        controller.error(new Error('ECONNRESET socket hang up'))
      },
    })
    const req = new Request(`${ISSUER}/oauth/consent/decision`, {
      method: 'POST',
      headers: new Headers({
        'content-type': 'application/x-www-form-urlencoded',
        origin: ISSUER,
      }),
      body: stream,
      duplex: 'half',
    } as RequestInit)

    const res = await consentDecisionPost(req)
    expect(res.status).toBe(400)
    expect(res.headers.get('location')).toBeNull()
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(await res.text()).toContain('Не удалось прочитать форму запроса')
    expect(prismaMock.mcpOAuthRequest.updateMany).not.toHaveBeenCalled()
  })

  it('POST accepts small streaming body without Content-Length', async () => {
    const formText = 'req=req-1&decision=allow&scope=mcp%3Aread'
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(formText.slice(0, 10)))
        controller.enqueue(new TextEncoder().encode(formText.slice(10)))
        controller.close()
      },
    })
    const req = new Request(`${ISSUER}/oauth/consent/decision`, {
      method: 'POST',
      headers: new Headers({
        'content-type': 'application/x-www-form-urlencoded',
        origin: ISSUER,
      }),
      body: stream,
      duplex: 'half',
    } as RequestInit)
    req.headers.delete('content-length')
    expect(req.headers.get('content-length')).toBeNull()

    const res = await consentDecisionPost(req)
    expect(res.status).toBe(302)
    expect(new URL(res.headers.get('location')!).searchParams.get('code')).toBeTruthy()
  })

  it('POST redirects unauthenticated user to login before consuming req', async () => {
    adminAuthMock.getMcpAdminSession.mockResolvedValue(null)
    const res = await consentDecisionPost(makeDecisionRequest({ origin: ISSUER }))
    expect(res.status).toBe(302)
    const loc = res.headers.get('location')
    expect(loc).toBeTruthy()
    const u = new URL(loc!)
    expect(u.pathname).toBe('/admin/login')
    expect(u.searchParams.get('callbackUrl')).toBe('/oauth/consent?req=req-1')
    expect(prismaMock.mcpOAuthRequest.updateMany).not.toHaveBeenCalled()
  })
})
