import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  OAuthMetadataSchema,
  OAuthProtectedResourceMetadataSchema,
} from '@modelcontextprotocol/sdk/shared/auth.js'

const prismaMock = vi.hoisted(() => ({
  siteSetting: { findUnique: vi.fn() },
  mcpIntegration: {
    findUnique: vi.fn(),
    findFirst: vi.fn(),
  },
}))

vi.mock('@/lib/prisma', () => ({ prisma: prismaMock }))

import {
  buildAuthorizationServerMetadata,
  buildProtectedResourceMetadata,
  buildWwwAuthenticate,
  getAuthorizationServerMetadata,
  getProtectedResourceMetadataForSlug,
} from './metadata'
import { getCanonicalIssuer } from '@/lib/mcp/config'
import { GET as asMetadataGet } from '@/app/.well-known/oauth-authorization-server/route'
import { GET as prmGet } from '@/app/.well-known/oauth-protected-resource/[[...slug]]/route'

const ORIGINAL_ISSUER = process.env.MCP_OAUTH_ISSUER
const ORIGINAL_NEXTAUTH_URL = process.env.NEXTAUTH_URL

beforeEach(() => {
  vi.clearAllMocks()
  process.env.MCP_OAUTH_ISSUER = 'https://selickiy.space'
  delete process.env.NEXTAUTH_URL
  prismaMock.siteSetting.findUnique.mockResolvedValue(null)
  prismaMock.mcpIntegration.findUnique.mockResolvedValue(null)
  prismaMock.mcpIntegration.findFirst.mockResolvedValue(null)
})

afterEach(() => {
  if (ORIGINAL_ISSUER === undefined) delete process.env.MCP_OAUTH_ISSUER
  else process.env.MCP_OAUTH_ISSUER = ORIGINAL_ISSUER
  if (ORIGINAL_NEXTAUTH_URL === undefined) delete process.env.NEXTAUTH_URL
  else process.env.NEXTAUTH_URL = ORIGINAL_NEXTAUTH_URL
})

describe('RFC 8414 authorization server metadata', () => {
  it('builds metadata that passes OAuthMetadataSchema with strict OAuth 2.1 fields', () => {
    const metadata = buildAuthorizationServerMetadata(true)
    const parsed = OAuthMetadataSchema.parse(metadata)

    expect(parsed.issuer).toBe('https://selickiy.space')
    expect(parsed.issuer.endsWith('/')).toBe(false)
    expect(parsed.authorization_endpoint).toBe('https://selickiy.space/oauth/authorize')
    expect(parsed.token_endpoint).toBe('https://selickiy.space/oauth/token')
    expect(parsed.revocation_endpoint).toBe('https://selickiy.space/oauth/revoke')
    expect(parsed.registration_endpoint).toBe('https://selickiy.space/oauth/register')
    expect(metadata.response_types_supported).toEqual(['code'])
    expect(metadata.grant_types_supported).toEqual(['authorization_code', 'refresh_token'])
    expect(metadata.code_challenge_methods_supported).toEqual(['S256'])
    expect(metadata.token_endpoint_auth_methods_supported).toEqual([
      'none',
      'client_secret_basic',
      'client_secret_post',
    ])
    expect(metadata.revocation_endpoint_auth_methods_supported).toEqual([
      'none',
      'client_secret_basic',
      'client_secret_post',
    ])
    expect(metadata.authorization_response_iss_parameter_supported).toBe(true)
    expect(metadata.scopes_supported).toEqual(['mcp:read', 'mcp:write'])
    expect(metadata.scopes_supported).not.toContain('openid')
    expect(metadata.scopes_supported).not.toContain('offline_access')
    expect('client_id_metadata_document_supported' in metadata).toBe(false)
    expect('openid' in metadata).toBe(false)
  })

  it('omits registration_endpoint when dcrEnabled is false and still validates', () => {
    const metadata = buildAuthorizationServerMetadata(false)
    expect(OAuthMetadataSchema.safeParse(metadata).success).toBe(true)
    expect('registration_endpoint' in metadata).toBe(false)
    expect(metadata.issuer).toBe('https://selickiy.space')
  })

  it('loads dcrEnabled from settings and falls back to defaults on settings errors', async () => {
    prismaMock.siteSetting.findUnique.mockResolvedValueOnce({
      key: 'mcp.oauthSettings',
      value: JSON.stringify({ dcrEnabled: false }),
    })
    const disabled = await getAuthorizationServerMetadata()
    expect('registration_endpoint' in disabled).toBe(false)

    prismaMock.siteSetting.findUnique.mockRejectedValueOnce(new Error('db down'))
    const fallback = await getAuthorizationServerMetadata()
    expect(fallback.registration_endpoint).toBe('https://selickiy.space/oauth/register')
  })

  it('serves GET /.well-known/oauth-authorization-server with no-store dynamic headers', async () => {
    expect(typeof asMetadataGet).toBe('function')

    const res = await asMetadataGet()
    expect(res.status).toBe(200)
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    const body = await res.json()
    expect(() => OAuthMetadataSchema.parse(body)).not.toThrow()
    expect(body.issuer).toBe('https://selickiy.space')
  })
})

describe('RFC 9728 protected resource metadata', () => {
  it('builds neutral PRM passing OAuthProtectedResourceMetadataSchema without resource_documentation', () => {
    const prm = buildProtectedResourceMetadata({
      resource: 'https://selickiy.space/mcp/tasks',
      resourceName: 'Задачи',
    })
    const parsed = OAuthProtectedResourceMetadataSchema.parse(prm)
    expect(parsed.resource).toBe('https://selickiy.space/mcp/tasks')
    expect(parsed.authorization_servers).toEqual(['https://selickiy.space'])
    expect(parsed.scopes_supported).toEqual(['mcp:read', 'mcp:write'])
    expect(parsed.bearer_methods_supported).toEqual(['header'])
    expect(parsed.resource_name).toBe('Задачи')
    expect('resource_documentation' in prm).toBe(false)
    expect(JSON.stringify(prm)).not.toMatch(/yandex/i)
  })

  it('returns neutral default PRM on empty path when no integration exists yet (issuer from NEXTAUTH_URL)', async () => {
    delete process.env.MCP_OAUTH_ISSUER
    process.env.NEXTAUTH_URL = 'https://selickiy.space/'
    const result = await getProtectedResourceMetadataForSlug(undefined)
    expect(result.status).toBe(200)
    const parsed = OAuthProtectedResourceMetadataSchema.parse(result.body)
    expect(parsed.resource).toBe('https://selickiy.space/mcp')
    expect(parsed.resource_name).toBe('MCP Proxy')
    expect(parsed.authorization_servers).toEqual(['https://selickiy.space'])
    expect(parsed.authorization_servers?.[0]).toBe(getCanonicalIssuer())
    expect('resource_documentation' in result.body).toBe(false)
  })

  it('uses first enabled integration, then first integration on root PRM without preset logic', async () => {
    prismaMock.mcpIntegration.findFirst.mockResolvedValueOnce({
      slug: 'team-docs',
      name: 'Документы команды',
    })
    const first = await getProtectedResourceMetadataForSlug([])
    expect(first.status).toBe(200)
    expect(first.body.resource).toBe('https://selickiy.space/mcp/team-docs')
    expect(first.body.resource_name).toBe('Документы команды')
    expect('resource_documentation' in first.body).toBe(false)

    prismaMock.mcpIntegration.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ slug: 'other-mcp', name: 'Other MCP' })
    const second = await getProtectedResourceMetadataForSlug(undefined)
    expect(second.status).toBe(200)
    expect(second.body.resource).toBe('https://selickiy.space/mcp/other-mcp')
    expect(second.body.resource_name).toBe('Other MCP')
    expect('resource_documentation' in second.body).toBe(false)

    // Even a legacy-looking slug has no special treatment or doc links
    prismaMock.mcpIntegration.findUnique.mockResolvedValueOnce({
      slug: 'yandex-mail',
      name: 'Почта команды',
    })
    const bySlug = await getProtectedResourceMetadataForSlug(['mcp', 'yandex-mail'])
    expect(bySlug.status).toBe(200)
    expect(bySlug.body.resource_name).toBe('Почта команды')
    expect('resource_documentation' in bySlug.body).toBe(false)
    expect(bySlug.body.authorization_servers).toEqual(['https://selickiy.space'])
  })

  it('resolves path-inserted /mcp/<slug> and returns 404 for unknown slugs or bad paths', async () => {
    prismaMock.mcpIntegration.findUnique.mockResolvedValueOnce({
      slug: 'custom',
      name: 'Custom MCP',
    })
    const found = await getProtectedResourceMetadataForSlug(['mcp', 'custom'])
    expect(found.status).toBe(200)
    expect(found.body.resource).toBe('https://selickiy.space/mcp/custom')
    expect(() => OAuthProtectedResourceMetadataSchema.parse(found.body)).not.toThrow()

    prismaMock.mcpIntegration.findUnique.mockResolvedValueOnce(null)
    const missing = await getProtectedResourceMetadataForSlug(['mcp', 'missing'])
    expect(missing.status).toBe(404)
    expect(missing.body).toEqual({ error: 'not_found' })

    const badPath = await getProtectedResourceMetadataForSlug(['mcp', 'a', 'b'])
    expect(badPath.status).toBe(404)
  })

  it('serves optional catch-all route with and without slug params', async () => {
    expect(typeof prmGet).toBe('function')

    const rootRes = await prmGet(new Request('https://selickiy.space/.well-known/oauth-protected-resource'))
    expect(rootRes.status).toBe(200)
    expect(rootRes.headers.get('Cache-Control')).toBe('no-store')
    const rootBody = await rootRes.json()
    expect(() => OAuthProtectedResourceMetadataSchema.parse(rootBody)).not.toThrow()
    expect('resource_documentation' in rootBody).toBe(false)

    prismaMock.mcpIntegration.findUnique.mockResolvedValueOnce({
      slug: 'docs',
      name: 'База знаний',
    })
    const slugRes = await prmGet(
      new Request('https://selickiy.space/.well-known/oauth-protected-resource/mcp/docs'),
      { params: Promise.resolve({ slug: ['mcp', 'docs'] }) },
    )
    expect(slugRes.status).toBe(200)
    expect(slugRes.headers.get('Cache-Control')).toBe('no-store')
    const slugBody = await slugRes.json()
    expect(slugBody.resource).toBe('https://selickiy.space/mcp/docs')
    expect(slugBody.resource_name).toBe('База знаний')

    prismaMock.mcpIntegration.findUnique.mockResolvedValueOnce(null)
    const notFoundRes = await prmGet(
      new Request('https://selickiy.space/.well-known/oauth-protected-resource/mcp/nope'),
      { params: Promise.resolve({ slug: ['mcp', 'nope'] }) },
    )
    expect(notFoundRes.status).toBe(404)
  })
})

describe('buildWwwAuthenticate', () => {
  it('formats standard Bearer challenges with static ASCII', () => {
    expect(buildWwwAuthenticate()).toBe('Bearer')
    expect(
      buildWwwAuthenticate({
        error: 'insufficient_scope',
        scope: 'mcp:read mcp:write',
        resourceMetadataUrl: 'https://selickiy.space/.well-known/oauth-protected-resource/mcp/yandex-mail',
      }),
    ).toBe(
      'Bearer error="insufficient_scope", scope="mcp:read mcp:write", resource_metadata="https://selickiy.space/.well-known/oauth-protected-resource/mcp/yandex-mail"',
    )
  })

  it('neutralizes CRLF, quote, backslash and non-ASCII header injection attempts', () => {
    const header = buildWwwAuthenticate({
      error: 'invalid_token"\r\nX-Injected: 1',
      errorDescription: 'Ошибка "\n\\test',
      scope: 'mcp:read"\r\nSet-Cookie: evil=1',
      resourceMetadataUrl: 'https://selickiy.space/prm"\r\nX-Foo: bar\\',
    })
    expect(header.startsWith('Bearer ')).toBe(true)
    expect(header).not.toMatch(/[\r\n]/)
    expect(/^[\x20-\x7e]+$/.test(header)).toBe(true)
    // Every comma-separated part must be a self-contained key="value" pair with no inner quotes.
    const parts = header.slice('Bearer '.length).split(', ')
    for (const part of parts) {
      expect(part).toMatch(/^[a-z_]+="[^"\\]*"$/)
    }
  })
})
