import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { McpOAuthClient } from '@/generated/prisma/client'
import { hashToken } from '@/lib/mcp/crypto'

const prismaMock = vi.hoisted(() => ({
  mcpOAuthClient: {
    create: vi.fn(),
  },
}))

vi.mock('@/lib/prisma', () => ({ prisma: prismaMock }))

import {
  BASIC_WWW_AUTHENTICATE,
  authenticateOAuthClient,
  buildDcrClientResponse,
  cleanClientName,
  createDcrClient,
  isValidRedirectUri,
  parseBasicAuthHeader,
  redirectUriMatches,
  validateDcrMetadata,
  validateRedirectUris,
} from './clients'

function makeClient(overrides: Partial<McpOAuthClient> = {}): McpOAuthClient {
  const now = new Date('2026-12-25T10:00:00.000Z')
  return {
    id: 'client-pk-1',
    clientId: 'pub-client-id',
    kind: 'dcr',
    clientName: 'Test Client',
    redirectUris: '["https://client.example/cb"]',
    tokenEndpointAuthMethod: 'none',
    clientSecretHash: null,
    clientIdIssuedAt: now,
    disabledAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

function basicHeader(username: string, password: string, encode = false): string {
  const u = encode ? encodeURIComponent(username) : username
  const p = encode ? encodeURIComponent(password) : password
  return `Basic ${Buffer.from(`${u}:${p}`, 'utf8').toString('base64')}`
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('redirect URI validation', () => {
  it('accepts https URLs and loopback http URLs', () => {
    const valid = [
      'https://chatgpt.com/connector_platform/oauth/redirect_abc',
      'https://example.com/cb?foo=bar',
      'http://localhost/callback',
      'http://localhost:3000/callback',
      'http://127.0.0.1:54321/auth',
      'http://[::1]:8080/cb',
    ]
    for (const uri of valid) {
      expect(isValidRedirectUri(uri), uri).toBe(true)
    }
  })

  it('rejects fragments, userinfo, non-loopback http, lookalike hosts and bad schemes', () => {
    const invalid: unknown[] = [
      'http://example.com/cb',
      'http://localhost.evil.com/cb',
      'http://evil-localhost/cb',
      'http://127.0.0.1.evil.com/cb',
      'http://localhost./cb',
      'https://user:pass@example.com/cb',
      'https://user@example.com/cb',
      'https://example.com/cb#frag',
      'https://example.com/cb#',
      'javascript:alert(1)',
      'data:text/plain,hello',
      'ftp://example.com/cb',
      'custom-scheme://cb',
      '',
      '   ',
      ' https://example.com/cb',
      'https://example.com/cb\n',
      'https://example.com/\r\nInjected: 1',
      `https://example.com/${'a'.repeat(2050)}`,
      null,
      undefined,
      123,
      {},
    ]
    for (const uri of invalid) {
      expect(isValidRedirectUri(uri), String(uri)).toBe(false)
    }
  })

  it('validates redirect_uris array bounds 1..10', () => {
    expect(validateRedirectUris(undefined).ok).toBe(false)
    expect(validateRedirectUris('https://example.com').ok).toBe(false)
    expect(validateRedirectUris([]).ok).toBe(false)
    expect(validateRedirectUris(Array.from({ length: 11 }, (_, i) => `https://example.com/${i}`)).ok).toBe(false)
    expect(validateRedirectUris(['https://example.com/cb', 'http://localhost:3000/cb'])).toEqual({
      ok: true,
      redirectUris: ['https://example.com/cb', 'http://localhost:3000/cb'],
    })
    expect(validateRedirectUris(['https://example.com/cb', 'http://evil.com/cb'])).toMatchObject({
      ok: false,
      error: 'invalid_redirect_uri',
    })
  })
})

describe('DCR client metadata validation', () => {
  it('applies defaults and cleans client_name', () => {
    const result = validateDcrMetadata({ redirect_uris: ['https://example.com/cb'] })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.metadata).toEqual({
        redirectUris: ['https://example.com/cb'],
        clientName: 'MCP client',
        tokenEndpointAuthMethod: 'none',
      })
    }

    expect(cleanClientName('  My\u0000Chat\nGPT\tClient\u007f  ')).toBe('MyChatGPTClient')
    expect(cleanClientName('   ')).toBe('MCP client')
    expect(cleanClientName('\u0000\n')).toBe('MCP client')
    expect(cleanClientName(42)).toBe('MCP client')
    expect(cleanClientName('я'.repeat(200))).toHaveLength(120)
  })

  it('returns invalid_redirect_uri for bad redirect_uris', () => {
    const result = validateDcrMetadata({ redirect_uris: ['https://example.com/cb#hash'] })
    expect(result).toMatchObject({ ok: false, status: 400, error: 'invalid_redirect_uri' })
  })

  it('rejects unsupported grant_types, response_types, auth methods and software_statement', () => {
    const base = { redirect_uris: ['https://example.com/cb'] }
    expect(validateDcrMetadata({ ...base, grant_types: ['password'] })).toMatchObject({
      ok: false,
      error: 'invalid_client_metadata',
    })
    expect(validateDcrMetadata({ ...base, grant_types: ['client_credentials'] })).toMatchObject({
      ok: false,
      error: 'invalid_client_metadata',
    })
    expect(validateDcrMetadata({ ...base, grant_types: 'authorization_code' })).toMatchObject({
      ok: false,
      error: 'invalid_client_metadata',
    })
    expect(
      validateDcrMetadata({ ...base, grant_types: ['authorization_code', 'refresh_token'] }).ok,
    ).toBe(true)

    expect(validateDcrMetadata({ ...base, response_types: ['token'] })).toMatchObject({
      ok: false,
      error: 'invalid_client_metadata',
    })
    expect(validateDcrMetadata({ ...base, response_types: ['code', 'token'] })).toMatchObject({
      ok: false,
      error: 'invalid_client_metadata',
    })
    expect(validateDcrMetadata({ ...base, response_types: ['code'] }).ok).toBe(true)

    expect(validateDcrMetadata({ ...base, token_endpoint_auth_method: 'private_key_jwt' })).toMatchObject({
      ok: false,
      error: 'invalid_client_metadata',
    })
    expect(
      validateDcrMetadata({ ...base, token_endpoint_auth_method: 'client_secret_basic' }).ok,
    ).toBe(true)

    expect(validateDcrMetadata({ ...base, software_statement: 'jwt' })).toMatchObject({
      ok: false,
      error: 'invalid_client_metadata',
    })
    expect(validateDcrMetadata(null).ok).toBe(false)
    expect(validateDcrMetadata([]).ok).toBe(false)
  })
})

describe('redirectUriMatches', () => {
  it('matches exact strings strictly', () => {
    expect(redirectUriMatches('https://example.com/cb', 'https://example.com/cb')).toBe(true)
    expect(redirectUriMatches('https://example.com/cb/', 'https://example.com/cb')).toBe(false)
    expect(redirectUriMatches('https://example.com:8443/cb', 'https://example.com/cb')).toBe(false)
  })

  it('allows port-only relaxation on the exact same loopback host over http', () => {
    expect(redirectUriMatches('http://localhost:1111/cb', 'http://localhost:2222/cb')).toBe(true)
    expect(redirectUriMatches('http://127.0.0.1:1111/cb', 'http://127.0.0.1:2222/cb')).toBe(true)
    expect(redirectUriMatches('http://[::1]:1111/cb', 'http://[::1]:2222/cb')).toBe(true)
    expect(redirectUriMatches('http://localhost:1111/cb?a=1', 'http://localhost:2222/cb?a=1')).toBe(true)
  })

  it('rejects cross-host, lookalike, https and path/query differences', () => {
    expect(redirectUriMatches('http://localhost:1111/cb', 'http://127.0.0.1:1111/cb')).toBe(false)
    expect(redirectUriMatches('http://localhost:1111/cb', 'http://[::1]:1111/cb')).toBe(false)
    expect(redirectUriMatches('http://localhost:1111/cb', 'http://localhost.evil.com:1111/cb')).toBe(false)
    expect(redirectUriMatches('http://127.0.0.1.nip.io:1111/cb', 'http://127.0.0.1.nip.io:2222/cb')).toBe(false)
    expect(redirectUriMatches('http://localhost:1111/cb?a=1', 'http://localhost:2222/cb?a=2')).toBe(false)
    expect(redirectUriMatches('http://localhost:1111/cb', 'http://localhost:2222/cb?a=1')).toBe(false)
    expect(redirectUriMatches('http://localhost:1111/cb', 'http://localhost:2222/cb/')).toBe(false)
    expect(redirectUriMatches('http://localhost:1111/CB', 'http://localhost:2222/cb')).toBe(false)
    expect(redirectUriMatches('http://localhost:1111/cb', 'https://localhost:2222/cb')).toBe(false)
    expect(redirectUriMatches('http://localhost:1111/cb#x', 'http://localhost:2222/cb#x')).toBe(false)
  })
})

describe('DCR client persistence and response', () => {
  it('stores only secret hash and returns client_secret with client_secret_expires_at 0', async () => {
    const fixedNow = new Date('2026-12-25T12:00:00.000Z')
    prismaMock.mcpOAuthClient.create.mockImplementation(async ({ data }) => data)

    const metadata = {
      redirectUris: ['https://example.com/cb'],
      clientName: 'Confidential App',
      tokenEndpointAuthMethod: 'client_secret_basic' as const,
    }
    const { client, clientSecret } = await createDcrClient({ metadata, now: fixedNow })
    expect(clientSecret).toMatch(/^[0-9a-f]{64}$/)
    expect(client.clientSecretHash).toBe(hashToken(clientSecret as string))
    expect(client.clientSecretHash).not.toBe(clientSecret)

    const createdData = prismaMock.mcpOAuthClient.create.mock.calls[0][0].data
    expect(createdData.kind).toBe('dcr')
    expect(JSON.stringify(createdData)).not.toContain(clientSecret)

    const response = buildDcrClientResponse({ client, clientSecret })
    expect(response.client_id).toBe(client.clientId)
    expect(response.client_id_issued_at).toBe(Math.floor(fixedNow.getTime() / 1000))
    expect(response.client_secret).toBe(clientSecret)
    expect(response.client_secret_expires_at).toBe(0)
    expect(response.redirect_uris).toEqual(['https://example.com/cb'])
    expect(response.grant_types).toEqual(['authorization_code', 'refresh_token'])
    expect(response.response_types).toEqual(['code'])
  })

  it('does not issue a secret for public (none) clients', async () => {
    prismaMock.mcpOAuthClient.create.mockImplementation(async ({ data }) => data)
    const { client, clientSecret } = await createDcrClient({
      metadata: {
        redirectUris: ['http://localhost:3000/cb'],
        clientName: 'Public App',
        tokenEndpointAuthMethod: 'none',
      },
    })
    expect(clientSecret).toBeNull()
    expect(client.clientSecretHash).toBeNull()
    const response = buildDcrClientResponse({ client, clientSecret })
    expect('client_secret' in response).toBe(false)
    expect('client_secret_expires_at' in response).toBe(false)
  })
})

describe('authenticateOAuthClient', () => {
  it('authenticates public none clients only without secret and with matching body client_id', () => {
    const client = makeClient()
    const ok = authenticateOAuthClient(
      client,
      new URLSearchParams({ client_id: client.clientId }),
      null,
    )
    expect(ok).toMatchObject({ ok: true, method: 'none' })

    const emptySecret = authenticateOAuthClient(
      client,
      new URLSearchParams({ client_id: client.clientId, client_secret: '' }),
      null,
    )
    expect(emptySecret.ok).toBe(true)

    const withSecret = authenticateOAuthClient(
      client,
      new URLSearchParams({ client_id: client.clientId, client_secret: 'unexpected' }),
      null,
    )
    expect(withSecret).toMatchObject({ ok: false, status: 400, error: 'invalid_client' })

    const missingId = authenticateOAuthClient(client, new URLSearchParams(), null)
    expect(missingId).toMatchObject({ ok: false, status: 400, error: 'invalid_client' })

    const wrongId = authenticateOAuthClient(
      client,
      new URLSearchParams({ client_id: 'someone-else' }),
      null,
    )
    expect(wrongId).toMatchObject({ ok: false, status: 400, error: 'invalid_client' })
  })

  it('supports client_secret_basic with percent-decoding and raw fallback', () => {
    const secret = 'a'.repeat(64)
    const client = makeClient({
      clientId: 'conf-client',
      tokenEndpointAuthMethod: 'client_secret_basic',
      clientSecretHash: hashToken(secret),
    })

    const basicOk = authenticateOAuthClient(client, new URLSearchParams(), basicHeader(client.clientId, secret))
    expect(basicOk).toMatchObject({ ok: true, method: 'client_secret_basic' })

    const encodedSecret = 's%3Aecret/with spaces'
    const clientEncoded = makeClient({
      clientId: 'conf client',
      tokenEndpointAuthMethod: 'client_secret_basic',
      clientSecretHash: hashToken(encodedSecret),
    })
    const encodedOk = authenticateOAuthClient(
      clientEncoded,
      new URLSearchParams(),
      basicHeader('conf client', encodedSecret, true),
    )
    expect(encodedOk.ok).toBe(true)

    // Invalid percent sequence %ZZ -> decodeURIComponent throws -> raw fallback
    const rawPercentSecret = 'se%ZZcret'
    const clientFallback = makeClient({
      clientId: 'cid',
      tokenEndpointAuthMethod: 'client_secret_basic',
      clientSecretHash: hashToken(rawPercentSecret),
    })
    const fallbackOk = authenticateOAuthClient(
      clientFallback,
      new URLSearchParams(),
      basicHeader('cid', rawPercentSecret, false),
    )
    expect(fallbackOk.ok).toBe(true)

    const wrongSecret = authenticateOAuthClient(
      client,
      new URLSearchParams(),
      basicHeader(client.clientId, 'wrong'),
    )
    expect(wrongSecret).toMatchObject({
      ok: false,
      status: 401,
      error: 'invalid_client',
      errorCode: 'invalid_client',
      wwwAuthenticate: BASIC_WWW_AUTHENTICATE,
    })

    // Basic username with colon-free secret splitting on FIRST colon only:
    const secretWithColon = 'part1:part2'
    const colonClient = makeClient({
      clientId: 'cid2',
      tokenEndpointAuthMethod: 'client_secret_basic',
      clientSecretHash: hashToken(secretWithColon),
    })
    expect(
      authenticateOAuthClient(colonClient, new URLSearchParams(), basicHeader('cid2', secretWithColon)).ok,
    ).toBe(true)
  })

  it('supports client_secret_post and confidential clients using either method', () => {
    const secret = 'b'.repeat(64)
    const client = makeClient({
      tokenEndpointAuthMethod: 'client_secret_post',
      clientSecretHash: hashToken(secret),
    })
    const postOk = authenticateOAuthClient(
      client,
      new URLSearchParams({ client_id: client.clientId, client_secret: secret }),
      null,
    )
    expect(postOk).toMatchObject({ ok: true, method: 'client_secret_post' })

    const basicClient = makeClient({
      tokenEndpointAuthMethod: 'client_secret_basic',
      clientSecretHash: hashToken(secret),
    })
    const crossOk = authenticateOAuthClient(
      basicClient,
      new URLSearchParams({ client_id: basicClient.clientId, client_secret: secret }),
      null,
    )
    expect(crossOk.ok).toBe(true)

    const wrongPost = authenticateOAuthClient(
      client,
      new URLSearchParams({ client_id: client.clientId, client_secret: 'nope' }),
      null,
    )
    expect(wrongPost).toMatchObject({ ok: false, status: 400, error: 'invalid_client' })
    if (!wrongPost.ok) expect(wrongPost.wwwAuthenticate).toBeUndefined()

    const missingSecret = authenticateOAuthClient(
      client,
      new URLSearchParams({ client_id: client.clientId }),
      null,
    )
    expect(missingSecret).toMatchObject({ ok: false, status: 400, error: 'invalid_client' })

    // client_id in body, if supplied, must match confidential client even when using Basic
    const mismatchedBodyId = authenticateOAuthClient(
      client,
      new URLSearchParams({ client_id: 'other-client-id' }),
      basicHeader(client.clientId, secret),
    )
    expect(mismatchedBodyId.ok).toBe(false)
  })

  it('rejects mixing Basic auth with non-empty body client_secret as 400 invalid_request', () => {
    const secret = 'c'.repeat(64)
    const client = makeClient({
      tokenEndpointAuthMethod: 'client_secret_basic',
      clientSecretHash: hashToken(secret),
    })
    const mixed = authenticateOAuthClient(
      client,
      new URLSearchParams({ client_secret: 'also-secret' }),
      basicHeader(client.clientId, secret),
    )
    expect(mixed).toMatchObject({ ok: false, status: 400, error: 'invalid_request' })

    // Empty client_secret in body alongside Basic is not a second credential
    const withEmptyBodySecret = authenticateOAuthClient(
      client,
      new URLSearchParams({ client_secret: '' }),
      basicHeader(client.clientId, secret),
    )
    expect(withEmptyBodySecret.ok).toBe(true)
  })

  it('handles disabled, null, malformed Basic and non-Basic Authorization headers safely', () => {
    const secret = 'd'.repeat(64)
    const confidential = makeClient({
      tokenEndpointAuthMethod: 'client_secret_basic',
      clientSecretHash: hashToken(secret),
    })
    const disabled = makeClient({ disabledAt: new Date(), tokenEndpointAuthMethod: 'client_secret_post', clientSecretHash: hashToken(secret) })

    expect(
      authenticateOAuthClient(disabled, new URLSearchParams({ client_id: disabled.clientId, client_secret: secret }), null),
    ).toMatchObject({ ok: false, status: 400, error: 'invalid_client' })

    expect(authenticateOAuthClient(null, new URLSearchParams(), basicHeader('a', 'b'))).toMatchObject({
      ok: false,
      status: 401,
      error: 'invalid_client',
      wwwAuthenticate: BASIC_WWW_AUTHENTICATE,
    })
    expect(authenticateOAuthClient(null, new URLSearchParams({ client_id: 'a' }), null)).toMatchObject({
      ok: false,
      status: 400,
      error: 'invalid_client',
    })

    expect(authenticateOAuthClient(confidential, new URLSearchParams(), 'Basic !!!not-valid')).toMatchObject({
      ok: false,
      status: 401,
      error: 'invalid_client',
      wwwAuthenticate: BASIC_WWW_AUTHENTICATE,
    })

    expect(authenticateOAuthClient(confidential, new URLSearchParams(), 'Bearer some-token')).toMatchObject({
      ok: false,
      error: 'invalid_client',
    })

    // Parsing helper never throws on garbage
    expect(parseBasicAuthHeader('Basic').credentials).toBeNull()
    expect(parseBasicAuthHeader(null).attempted).toBe(false)
  })
})
