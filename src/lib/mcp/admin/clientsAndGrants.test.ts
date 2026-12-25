import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ZodError } from 'zod'
import { hashToken } from '@/lib/mcp/crypto'

vi.mock('@/lib/prisma', async () => {
  const mod = await import('./inMemoryPrismaMock')
  return { prisma: mod.getPrismaHarness().prismaMock }
})

import { getPrismaHarness } from './inMemoryPrismaMock'
import {
  createClient,
  deleteClient,
  getClient,
  listClients,
  revokeClientGrants,
  rotateClientSecret,
  updateClient,
} from './clients'
import { listGrants, revokeAllGrants, revokeGrant, revokeIntegrationGrants } from './grants'
import { getIntegrationDetails } from './integrations'
import { getMcpAdminOverview } from './overview'
import { createTestToken } from './testToken'
import { AdminServiceError } from './errors'
import type { MintTemporaryAccessTokenFn } from './deps'

const harness = getPrismaHarness()

beforeEach(() => {
  harness.reset()
  delete process.env.MCP_SECRETS_KEY
  process.env.NEXTAUTH_SECRET = 'admin-unit-test-nextauth-secret-32-chars'
})

describe('MCP admin clients and grants services', () => {
  it('createClient generates secret only for secret methods and stores ONLY hash', async () => {
    const pub = await createClient({
      clientName: '  Public CLI  ',
      redirectUris: ['http://localhost:1234/callback', 'http://localhost:1234/callback'],
    })
    expect(pub.clientSecret).toBeNull()
    expect(pub.client.hasClientSecret).toBe(false)
    expect(pub.client.kind).toBe('preregistered')
    expect(pub.client.tokenEndpointAuthMethod).toBe('none')
    expect(pub.client.clientName).toBe('Public CLI')
    expect(pub.client.redirectUris).toEqual(['http://localhost:1234/callback'])
    expect(pub.client.activeGrantsCount).toBe(0)
    expect(pub.client.disabledAt).toBeNull()
    expect(pub.client.clientId).not.toBe(pub.client.id)
    expect(harness.tables.mcpOAuthClient[0].clientSecretHash).toBeNull()

    const conf = await createClient({
      clientName: 'Confidential App',
      redirectUris: ['https://client.example.com/oauth/callback'],
      tokenEndpointAuthMethod: 'client_secret_basic',
    })
    expect(conf.clientSecret).toMatch(/^[0-9a-f]{64}$/)
    expect(conf.client.hasClientSecret).toBe(true)
    const storedHash = harness.tables.mcpOAuthClient.find(
      (c) => c.id === conf.client.id,
    )!.clientSecretHash
    expect(storedHash).toBe(hashToken(conf.clientSecret!))
    expect(storedHash).not.toBe(conf.clientSecret)
    expect('clientSecretHash' in conf.client).toBe(false)
    expect('clientSecret' in conf.client).toBe(false)
    expect(JSON.stringify(conf)).not.toContain('"clientSecretHash"')

    const postMethod = await createClient({
      clientName: 'Post App',
      redirectUris: ['http://127.0.0.1:5555/cb', 'http://[::1]:8080/cb', 'https://example.com/cb'],
      tokenEndpointAuthMethod: 'client_secret_post',
    })
    expect(postMethod.clientSecret).toHaveLength(64)
    expect(postMethod.client.redirectUris).toHaveLength(3)
  })

  it('createClient rejects dangerous redirect URIs and bad names without creating rows', async () => {
    const badCases: Array<{ clientName?: string; redirectUris: string[] }> = [
      { clientName: 'x', redirectUris: ['javascript:alert(1)'] },
      { clientName: 'x', redirectUris: ['http://evil.com/callback'] },
      { clientName: 'x', redirectUris: ['https://example.com/cb#fragment'] },
      { clientName: 'x', redirectUris: ['https://user:pass@example.com/cb'] },
      { clientName: 'x', redirectUris: [] },
      { clientName: 'x', redirectUris: Array.from({ length: 21 }, (_, i) => `https://example.com/${i}`) },
      { clientName: '   ', redirectUris: ['https://example.com/cb'] },
      { clientName: 'x'.repeat(121), redirectUris: ['https://example.com/cb'] },
    ]
    for (const input of badCases) {
      await expect(createClient(input)).rejects.toMatchObject({
        status: 400,
        code: 'VALIDATION_ERROR',
      })
    }
    await expect(
      createClient({
        clientName: 'x',
        redirectUris: ['https://example.com'],
        tokenEndpointAuthMethod: 'invalid-method',
      }),
    ).rejects.toBeInstanceOf(ZodError)
    expect(harness.tables.mcpOAuthClient).toHaveLength(0)
  })

  it('validateRedirectUris rejects empty hash, whitespace/control chars and non-https non-loopback', async () => {
    const rejected = [
      'https://chatgpt.com/cb#',
      'https://chatgpt.com/cb#frag',
      'https://example.com/a\nb',
      'https://example.com/a\tb',
      'https://example.com/a b',
      'https://example.com/a\u0000b',
      'javascript:alert(1)',
      'http://evil.com/cb',
      'http://192.168.1.5/cb',
      '',
      '   ',
    ]
    for (const redirectUri of rejected) {
      await expect(
        createClient({ clientName: 'URI test', redirectUris: [redirectUri] }),
      ).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' })
    }
    expect(harness.tables.mcpOAuthClient).toHaveLength(0)

    const ok = await createClient({
      clientName: 'URI ok',
      redirectUris: [
        'https://chatgpt.com/connector_platform_oauth_redirect',
        'http://localhost:6274/oauth/callback',
      ],
    })
    expect(ok.client.redirectUris).toEqual([
      'https://chatgpt.com/connector_platform_oauth_redirect',
      'http://localhost:6274/oauth/callback',
    ])
  })

  it('excludes expired non-revoked grants from active lists and activeGrantsCount, still revocable by id', async () => {
    process.env.MCP_OAUTH_ISSUER = 'https://selickiy.space'
    harness.seed('mcpIntegration', { id: 'int-1', slug: 'one', name: 'One' })
    harness.seed('mcpOAuthClient', { id: 'c1', clientId: 'pub-c1', clientName: 'Curl client' })
    const now = Date.now()
    harness.seed('mcpOAuthGrant', {
      id: 'g-no-exp',
      clientRefId: 'c1',
      integrationId: 'int-1',
      expiresAt: null,
      revokedAt: null,
    })
    harness.seed('mcpOAuthGrant', {
      id: 'g-future',
      clientRefId: 'c1',
      integrationId: 'int-1',
      expiresAt: new Date(now + 60_000),
      revokedAt: null,
    })
    harness.seed('mcpOAuthGrant', {
      id: 'g-expired',
      clientRefId: 'c1',
      integrationId: 'int-1',
      expiresAt: new Date(now - 60_000),
      revokedAt: null,
    })
    harness.seed('mcpOAuthGrant', {
      id: 'g-revoked',
      clientRefId: 'c1',
      integrationId: 'int-1',
      expiresAt: null,
      revokedAt: new Date(now - 30_000),
    })

    expect((await getClient('c1')).client.activeGrantsCount).toBe(2)
    const listed = await listClients()
    expect(listed.clients[0].activeGrantsCount).toBe(2)

    const overview = await getMcpAdminOverview()
    expect(overview.grants.map((g) => g.id).sort()).toEqual(['g-future', 'g-no-exp'])
    expect(overview.clients[0].activeGrantsCount).toBe(2)

    const details = await getIntegrationDetails('int-1')
    expect(details.grants.map((g) => g.id).sort()).toEqual(['g-future', 'g-no-exp'])

    // Expired grant can still be revoked explicitly by id without error
    expect(await revokeGrant('g-expired')).toEqual({ ok: true })
    expect(harness.tables.mcpOAuthGrant.find((g) => g.id === 'g-expired')!.revokedAt).toBeInstanceOf(Date)
  })

  it('rotateClientSecret rejects public clients and rotates confidential secrets', async () => {
    const pub = await createClient({
      clientName: 'Pub',
      redirectUris: ['http://localhost:1234/cb'],
      tokenEndpointAuthMethod: 'none',
    })
    await expect(rotateClientSecret(pub.client.id)).rejects.toMatchObject({
      status: 400,
      message: 'У публичного клиента (метод none) нет секрета',
    })

    const conf = await createClient({
      clientName: 'Conf',
      redirectUris: ['https://example.com/cb'],
      tokenEndpointAuthMethod: 'client_secret_basic',
    })
    const oldHash = harness.tables.mcpOAuthClient.find((c) => c.id === conf.client.id)!
      .clientSecretHash
    const rotated = await rotateClientSecret(conf.client.id)
    expect(rotated.clientId).toBe(conf.client.clientId)
    expect(rotated.clientSecret).not.toBe(conf.clientSecret)
    expect(rotated.clientSecret).toMatch(/^[0-9a-f]{64}$/)
    const newHash = harness.tables.mcpOAuthClient.find((c) => c.id === conf.client.id)!
      .clientSecretHash
    expect(newHash).toBe(hashToken(rotated.clientSecret))
    expect(newHash).not.toBe(oldHash)
  })

  it('updateClient disabled=true revokes all client grants and tokens in one transaction', async () => {
    harness.seed('mcpOAuthClient', { id: 'client-1', clientId: 'pub-1', clientName: 'C1' })
    harness.seed('mcpOAuthClient', { id: 'client-2', clientId: 'pub-2', clientName: 'C2' })
    harness.seed('mcpOAuthGrant', { id: 'g-1', clientRefId: 'client-1', integrationId: 'int-1' })
    harness.seed('mcpOAuthGrant', { id: 'g-2', clientRefId: 'client-1', integrationId: 'int-1' })
    harness.seed('mcpOAuthGrant', { id: 'g-other', clientRefId: 'client-2', integrationId: 'int-1' })
    harness.seed('mcpToken', { id: 'tok-1', clientRefId: 'client-1', grantId: 'g-1', integrationId: 'int-1' })
    harness.seed('mcpToken', { id: 'tok-2', clientRefId: 'client-1', grantId: 'g-2', integrationId: 'int-1' })
    harness.seed('mcpToken', { id: 'tok-other', clientRefId: 'client-2', grantId: 'g-other', integrationId: 'int-1' })

    const res = await updateClient('client-1', { disabled: true, clientName: 'C1 disabled' })
    expect(res.client.disabledAt).not.toBeNull()
    expect(res.client.activeGrantsCount).toBe(0)
    expect(res.client.clientName).toBe('C1 disabled')
    for (const id of ['g-1', 'g-2', 'tok-1', 'tok-2']) {
      const table = id.startsWith('g') ? harness.tables.mcpOAuthGrant : harness.tables.mcpToken
      expect(table.find((r) => r.id === id)!.revokedAt).toBeInstanceOf(Date)
    }
    expect(harness.tables.mcpOAuthGrant.find((g) => g.id === 'g-other')!.revokedAt).toBeNull()
    expect(harness.tables.mcpToken.find((t) => t.id === 'tok-other')!.revokedAt).toBeNull()

    // Invalid PATCH does not partially apply changes
    await expect(
      updateClient('client-1', { clientName: 'ShouldNotApply', redirectUris: ['http://evil.com'] }),
    ).rejects.toMatchObject({ status: 400 })
    expect(harness.tables.mcpOAuthClient.find((c) => c.id === 'client-1')!.clientName).toBe('C1 disabled')

    const enabled = await updateClient('client-1', { disabled: false })
    expect(enabled.client.disabledAt).toBeNull()
  })

  it('revokeGrant and revokeAllGrants revoke both grants and their tokens atomically with audit', async () => {
    harness.seed('mcpIntegration', { id: 'int-1', slug: 'one', name: 'One' })
    harness.seed('mcpIntegration', { id: 'int-2', slug: 'two', name: 'Two' })
    harness.seed('mcpOAuthClient', { id: 'c-1', clientId: 'pub-c1', clientName: 'ChatGPT', kind: 'dcr' })
    harness.seed('mcpOAuthGrant', {
      id: 'g1',
      clientRefId: 'c-1',
      integrationId: 'int-1',
      scopes: 'mcp:read  mcp:write',
      subjectEmail: 'admin@example.com',
    })
    harness.seed('mcpOAuthGrant', {
      id: 'g2',
      clientRefId: 'c-1',
      integrationId: 'int-1',
      scopes: 'mcp:read',
    })
    harness.seed('mcpOAuthGrant', {
      id: 'g3',
      clientRefId: 'c-1',
      integrationId: 'int-2',
      scopes: 'mcp:write',
    })
    const oldDate = new Date(Date.now() - 60_000)
    harness.seed('mcpToken', { id: 't1', grantId: 'g1', clientRefId: 'c-1', integrationId: 'int-1' })
    harness.seed('mcpToken', {
      id: 't1-already',
      grantId: 'g1',
      clientRefId: 'c-1',
      integrationId: 'int-1',
      revokedAt: oldDate,
    })
    harness.seed('mcpToken', { id: 't2', grantId: 'g2', clientRefId: 'c-1', integrationId: 'int-1' })
    harness.seed('mcpToken', { id: 't3', grantId: 'g3', clientRefId: 'c-1', integrationId: 'int-2' })

    const one = await revokeGrant('g1')
    expect(one).toEqual({ ok: true })
    expect(harness.tables.mcpOAuthGrant.find((g) => g.id === 'g1')!.revokedAt).toBeInstanceOf(Date)
    expect(harness.tables.mcpToken.find((t) => t.id === 't1')!.revokedAt).toBeInstanceOf(Date)
    expect(
      (harness.tables.mcpToken.find((t) => t.id === 't1-already')!.revokedAt as Date).getTime(),
    ).toBe(oldDate.getTime())
    expect(harness.tables.mcpToken.find((t) => t.id === 't2')!.revokedAt).toBeNull()
    expect(harness.tables.mcpAuditEvent.some((e) => e.eventType === 'grant_revoked')).toBe(true)

    await expect(revokeGrant('nonexistent')).rejects.toMatchObject({ status: 404 })
    await expect(revokeGrant('g1')).resolves.toEqual({ ok: true })

    const allInt1 = await revokeAllGrants({ integrationId: 'int-1' })
    expect(allInt1).toEqual({ revokedCount: 1 }) // g1 already revoked, only g2 remains active
    expect(harness.tables.mcpOAuthGrant.find((g) => g.id === 'g2')!.revokedAt).toBeInstanceOf(Date)
    expect(harness.tables.mcpToken.find((t) => t.id === 't2')!.revokedAt).toBeInstanceOf(Date)
    expect(harness.tables.mcpOAuthGrant.find((g) => g.id === 'g3')!.revokedAt).toBeNull()
    expect(harness.tables.mcpToken.find((t) => t.id === 't3')!.revokedAt).toBeNull()
    expect(await revokeAllGrants({ integrationId: 'int-1' })).toEqual({ revokedCount: 0 })

    const integrationRevoke = await revokeIntegrationGrants('int-2')
    expect(integrationRevoke).toEqual({ revokedCount: 1 })
    expect(harness.tables.mcpToken.find((t) => t.id === 't3')!.revokedAt).toBeInstanceOf(Date)

    // Client-level revoke
    harness.seed('mcpOAuthGrant', {
      id: 'g-new',
      clientRefId: 'c-1',
      integrationId: 'int-1',
      revokedAt: null,
    })
    const byClient = await revokeClientGrants('c-1')
    expect(byClient.revokedCount).toBe(1)
    expect(harness.tables.mcpOAuthGrant.find((g) => g.id === 'g-new')!.revokedAt).toBeInstanceOf(Date)

    expect(harness.tables.mcpAuditEvent.some((e) => e.eventType === 'grants_revoked_all')).toBe(true)
  })

  it('listGrants/listClients DTOs have exact spec shape and no internal hashes', async () => {
    harness.seed('mcpIntegration', { id: 'int-1', slug: 'one', name: 'Интеграция' })
    harness.seed('mcpOAuthClient', {
      id: 'c-1',
      clientId: 'pub-c1',
      clientName: 'ChatGPT',
      kind: 'dcr',
      redirectUris: '["https://chatgpt.com/callback"]',
      clientSecretHash: 'top-secret-hash',
    })
    harness.seed('mcpOAuthGrant', {
      id: 'g1',
      clientRefId: 'c-1',
      integrationId: 'int-1',
      scopes: 'mcp:read mcp:write',
      subjectEmail: 'admin@example.com',
    })

    const { grants } = await listGrants()
    expect(grants).toHaveLength(1)
    const g = grants[0]
    expect(g).toEqual({
      id: 'g1',
      clientName: 'ChatGPT',
      clientId: 'pub-c1',
      clientKind: 'dcr',
      integrationId: 'int-1',
      integrationName: 'Интеграция',
      scopes: ['mcp:read', 'mcp:write'],
      subjectEmail: 'admin@example.com',
      createdAt: expect.any(String),
      lastUsedAt: null,
      revokedAt: null,
      expiresAt: null,
    })

    const { clients } = await listClients()
    expect(clients[0]).toMatchObject({
      id: 'c-1',
      clientId: 'pub-c1',
      hasClientSecret: true,
      redirectUris: ['https://chatgpt.com/callback'],
      activeGrantsCount: 1,
    })
    expect(JSON.stringify(clients)).not.toContain('top-secret-hash')
  })

  it('deleteClient writes audit before deleting row', async () => {
    harness.seed('mcpOAuthClient', { id: 'c-del', clientId: 'pub-del', clientName: 'ToDelete' })
    const res = await deleteClient('c-del')
    expect(res).toEqual({ ok: true })
    expect(harness.tables.mcpOAuthClient).toHaveLength(0)
    expect(harness.tables.mcpAuditEvent).toHaveLength(1)
    expect(harness.tables.mcpAuditEvent[0]).toMatchObject({
      eventType: 'client_deleted',
      clientId: 'pub-del',
      outcome: 'ok',
    })
  })

  it('createTestToken filters downstream scopes, clamps ttl and passes admin email', async () => {
    harness.seed('mcpIntegration', { id: 'int-1', slug: 'one', name: 'One' })
    const mint = vi.fn<MintTemporaryAccessTokenFn>(async (input) => ({
      tokenId: 'tok-1',
      grantId: 'grant-1',
      accessToken: 'mcp_at_secret-value',
      expiresAt: new Date(1_700_000_900_000 + input.ttlSeconds * 1000),
    }))

    const r1 = await createTestToken('admin@example.com', { integrationId: 'int-1' }, {
      mintTemporaryAccessToken: mint,
    })
    expect(mint).toHaveBeenLastCalledWith({
      integrationId: 'int-1',
      subjectEmail: 'admin@example.com',
      scopes: ['mcp:read'],
      ttlSeconds: 900,
    })
    expect(Object.keys(r1).sort()).toEqual(['accessToken', 'expiresAt', 'grantId', 'tokenId'])
    expect(r1.expiresAt).toBe(new Date(1_700_000_900_000 + 900_000).toISOString())

    await createTestToken(
      'admin@example.com',
      { integrationId: 'int-1', scopes: ['openid', 'mcp:write'], ttlSeconds: 5 },
      { mintTemporaryAccessToken: mint },
    )
    expect(mint).toHaveBeenLastCalledWith(
      expect.objectContaining({ scopes: ['mcp:write'], ttlSeconds: 60 }),
    )

    await createTestToken(
      'admin@example.com',
      { integrationId: 'int-1', scopes: ['openid'], ttlSeconds: 100_000 },
      { mintTemporaryAccessToken: mint },
    )
    expect(mint).toHaveBeenLastCalledWith(
      expect.objectContaining({ scopes: ['mcp:read'], ttlSeconds: 3600 }),
    )
  })

  it('createTestToken returns 404 AdminServiceError before minting for nonexistent integrationId', async () => {
    const mint = vi.fn<MintTemporaryAccessTokenFn>(async () => ({
      tokenId: 'should-not-exist',
      grantId: 'should-not-exist',
      accessToken: 'should-not-exist',
      expiresAt: new Date(),
    }))

    const error = await createTestToken(
      'admin@example.com',
      { integrationId: 'nonexistent-integration-id' },
      { mintTemporaryAccessToken: mint },
    ).catch((e: unknown) => e)

    expect(error).toBeInstanceOf(AdminServiceError)
    expect(error).toMatchObject({
      status: 404,
      code: 'NOT_FOUND',
      message: 'Интеграция не найдена',
    })
    expect(mint).not.toHaveBeenCalled()
  })
})
