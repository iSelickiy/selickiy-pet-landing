import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Prisma } from '@/generated/prisma/client'
import { hashToken } from '@/lib/mcp/crypto'

const prismaMock = vi.hoisted(() => ({
  mcpToken: {
    findUnique: vi.fn(),
    create: vi.fn(),
    updateMany: vi.fn(),
  },
  mcpOAuthClient: {
    upsert: vi.fn(),
  },
  mcpOAuthGrant: {
    create: vi.fn(),
    findUnique: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
  },
  mcpIntegration: {
    findUnique: vi.fn(),
  },
  $transaction: vi.fn(),
}))

vi.mock('@/lib/prisma', () => ({ prisma: prismaMock }))

import {
  INTERNAL_TEMP_TOKEN_CLIENT_ID,
  issueTokenPair,
  mintTemporaryAccessToken,
  revokeClientOwnedToken,
  rotateRefreshToken,
  verifyProxyAccessToken,
} from './tokens'

const ORIGINAL_ISSUER = process.env.MCP_OAUTH_ISSUER
const INTEGRATION = { id: 'int-1', slug: 'yandex-mail', enabled: true }
const RESOURCE = 'https://selickiy.space/mcp/yandex-mail'

function makeTokenRow(overrides: Record<string, unknown> = {}) {
  const now = new Date()
  const grant = {
    id: 'grant-1',
    clientRefId: 'client-pk-1',
    integrationId: 'int-1',
    subjectEmail: 'admin@example.com',
    scopes: 'mcp:read mcp:write',
    resource: RESOURCE,
    redirectUri: 'https://chatgpt.com/cb',
    expiresAt: null,
    revokedAt: null,
    lastUsedAt: null,
    createdAt: now,
    updatedAt: now,
    ...(overrides.grant as Record<string, unknown> | undefined),
  }
  const client = {
    id: 'client-pk-1',
    clientId: 'public-client-id',
    kind: 'dcr',
    clientName: 'ChatGPT',
    redirectUris: '["https://chatgpt.com/cb"]',
    tokenEndpointAuthMethod: 'none',
    clientSecretHash: null,
    clientIdIssuedAt: now,
    disabledAt: null,
    createdAt: now,
    updatedAt: now,
    ...(overrides.client as Record<string, unknown> | undefined),
  }
  const rest = { ...overrides }
  delete rest.grant
  delete rest.client
  return {
    id: 'token-pk-1',
    tokenHash: hashToken('raw-access-token'),
    kind: 'access',
    clientRefId: 'client-pk-1',
    grantId: 'grant-1',
    integrationId: 'int-1',
    familyId: 'family-1',
    codeId: 'code-1',
    resource: RESOURCE,
    scopes: 'mcp:read mcp:write',
    expiresAt: new Date(now.getTime() + 3600_000),
    familyExpiresAt: new Date(now.getTime() + 30 * 86_400_000),
    usedAt: null,
    revokedAt: null,
    createdAt: now,
    updatedAt: now,
    ...rest,
    grant,
    client,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  process.env.MCP_OAUTH_ISSUER = 'https://selickiy.space'
  prismaMock.$transaction.mockImplementation(async (cb: (tx: typeof prismaMock) => Promise<unknown>) => cb(prismaMock))
  prismaMock.mcpToken.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    ...data,
  }))
  prismaMock.mcpToken.updateMany.mockResolvedValue({ count: 0 })
})

afterEach(() => {
  if (ORIGINAL_ISSUER === undefined) delete process.env.MCP_OAUTH_ISSUER
  else process.env.MCP_OAUTH_ISSUER = ORIGINAL_ISSUER
})

describe('verifyProxyAccessToken', () => {
  it('verifies a valid access token, hashes lookup and intersects scopes with grant scopes', async () => {
    prismaMock.mcpToken.findUnique.mockResolvedValue(
      makeTokenRow({
        scopes: 'mcp:read mcp:write openid',
        grant: { scopes: 'mcp:read' },
      }),
    )

    const ctx = await verifyProxyAccessToken(INTEGRATION, 'raw-access-token')
    expect(prismaMock.mcpToken.findUnique).toHaveBeenCalledWith({
      where: { tokenHash: hashToken('raw-access-token') },
      include: { grant: true, client: true },
    })
    expect(ctx).not.toBeNull()
    expect(ctx).toMatchObject({
      tokenId: 'token-pk-1',
      clientRefId: 'client-pk-1',
      clientId: 'public-client-id',
      clientName: 'ChatGPT',
      grantId: 'grant-1',
      scopes: ['mcp:read'],
      resource: RESOURCE,
    })
    expect(ctx?.expiresAt).toBeInstanceOf(Date)
  })

  it('rejects refresh tokens, revoked/expired tokens and disabled clients', async () => {
    const past = new Date(Date.now() - 10_000)
    const cases: Array<{ name: string; integrationEnabled?: boolean; row: unknown }> = [
      { name: 'unknown token', row: null },
      { name: 'refresh kind', row: makeTokenRow({ kind: 'refresh' }) },
      { name: 'revoked token', row: makeTokenRow({ revokedAt: past }) },
      { name: 'expired token', row: makeTokenRow({ expiresAt: past }) },
      { name: 'revoked grant', row: makeTokenRow({ grant: { revokedAt: past } }) },
      { name: 'expired grant', row: makeTokenRow({ grant: { expiresAt: past } }) },
      { name: 'disabled client', row: makeTokenRow({ client: { disabledAt: past } }) },
    ]

    for (const c of cases) {
      prismaMock.mcpToken.findUnique.mockResolvedValue(c.row)
      const result = await verifyProxyAccessToken(
        { ...INTEGRATION, enabled: c.integrationEnabled ?? true },
        'raw-access-token',
      )
      expect(result, c.name).toBeNull()
    }
  })

  it('validates a good token even when integration is disabled so route can return 503 without WWW-Authenticate', async () => {
    prismaMock.mcpToken.findUnique.mockResolvedValue(makeTokenRow())
    const result = await verifyProxyAccessToken({ ...INTEGRATION, enabled: false }, 'raw-access-token')
    expect(result).not.toBeNull()
  })

  it('rejects tokens bound to another integration id or wrong audience resource', async () => {
    prismaMock.mcpToken.findUnique.mockResolvedValue(makeTokenRow({ integrationId: 'int-OTHER' }))
    expect(await verifyProxyAccessToken(INTEGRATION, 'raw-access-token')).toBeNull()

    prismaMock.mcpToken.findUnique.mockResolvedValue(
      makeTokenRow({ resource: 'https://selickiy.space/mcp/other-slug' }),
    )
    expect(await verifyProxyAccessToken(INTEGRATION, 'raw-access-token')).toBeNull()

    prismaMock.mcpToken.findUnique.mockResolvedValue(
      makeTokenRow({ resource: 'https://evil.example.com/mcp/yandex-mail' }),
    )
    expect(await verifyProxyAccessToken(INTEGRATION, 'raw-access-token')).toBeNull()

    prismaMock.mcpToken.findUnique.mockResolvedValue(
      makeTokenRow({ resource: 'https://selickiy.space/mcp/yandex-mail#fragment' }),
    )
    expect(await verifyProxyAccessToken(INTEGRATION, 'raw-access-token')).toBeNull()

    // Trailing slash equivalence is handled by sameResource
    prismaMock.mcpToken.findUnique.mockResolvedValue(
      makeTokenRow({ resource: 'https://selickiy.space/mcp/yandex-mail/' }),
    )
    expect(await verifyProxyAccessToken(INTEGRATION, 'raw-access-token')).not.toBeNull()

    expect(await verifyProxyAccessToken(INTEGRATION, '')).toBeNull()
  })
})

describe('mintTemporaryAccessToken', () => {
  it('upserts internal preregistered client, creates expiring grant and a single access token (no refresh)', async () => {
    prismaMock.mcpIntegration.findUnique.mockResolvedValue({ id: 'int-1', slug: 'yandex-mail' })
    prismaMock.mcpOAuthClient.upsert.mockImplementation(
      async ({ create }: { create: Record<string, unknown> }) => ({
        ...create,
        id: 'internal-client-pk',
        clientId: INTERNAL_TEMP_TOKEN_CLIENT_ID,
      }),
    )
    prismaMock.mcpOAuthGrant.create.mockImplementation(
      async ({ data }: { data: Record<string, unknown> }) => data,
    )

    const before = Date.now()
    const result = await mintTemporaryAccessToken({
      integrationId: 'int-1',
      subjectEmail: 'admin@example.com',
      scopes: ['mcp:read', 'mcp:write', 'not-a-scope'],
      ttlSeconds: 120,
    })
    const after = Date.now()

    expect(prismaMock.mcpOAuthClient.upsert).toHaveBeenCalledTimes(1)
    const upsertArgs = prismaMock.mcpOAuthClient.upsert.mock.calls[0][0]
    expect(upsertArgs.where).toEqual({ clientId: 'internal-temp-token' })
    expect(upsertArgs.create).toMatchObject({
      clientId: 'internal-temp-token',
      kind: 'preregistered',
      clientName: 'Временный токен для curl',
      redirectUris: '[]',
      tokenEndpointAuthMethod: 'none',
      clientSecretHash: null,
    })

    expect(prismaMock.mcpOAuthGrant.create).toHaveBeenCalledTimes(1)
    const grantData = prismaMock.mcpOAuthGrant.create.mock.calls[0][0].data
    expect(grantData).toMatchObject({
      clientRefId: 'internal-client-pk',
      integrationId: 'int-1',
      subjectEmail: 'admin@example.com',
      scopes: 'mcp:read mcp:write',
      resource: RESOURCE,
      redirectUri: '',
    })

    // Only ONE token created and it is kind='access' (no refresh token)
    expect(prismaMock.mcpToken.create).toHaveBeenCalledTimes(1)
    const tokenData = prismaMock.mcpToken.create.mock.calls[0][0].data
    expect(tokenData.kind).toBe('access')
    expect(tokenData.clientRefId).toBe('internal-client-pk')
    expect(tokenData.scopes).toBe('mcp:read mcp:write')
    expect(tokenData.tokenHash).toBe(hashToken(result.accessToken))
    expect(result.accessToken.startsWith('mcp_at_')).toBe(true)
    expect(tokenData.tokenHash).not.toBe(result.accessToken)

    expect(result.tokenId).toBe(tokenData.id)
    expect(result.grantId).toBe(grantData.id)
    const expMs = result.expiresAt.getTime()
    expect(expMs).toBeGreaterThanOrEqual(before + 120_000)
    expect(expMs).toBeLessThanOrEqual(after + 120_000)
    expect((tokenData.expiresAt as Date).getTime()).toBe(expMs)
    expect((grantData.expiresAt as Date).getTime()).toBe(expMs)

    // Minted token verifies through verifyProxyAccessToken immediately
    prismaMock.mcpToken.findUnique.mockResolvedValue({
      ...tokenData,
      grant: { ...grantData, revokedAt: null },
      client: { id: 'internal-client-pk', clientId: 'internal-temp-token', clientName: 'Временный токен для curl', disabledAt: null },
    })
    const ctx = await verifyProxyAccessToken(INTEGRATION, result.accessToken)
    expect(ctx?.scopes).toEqual(['mcp:read', 'mcp:write'])
    expect(ctx?.tokenId).toBe(result.tokenId)
  })

  it('throws if integration does not exist in DB', async () => {
    prismaMock.mcpIntegration.findUnique.mockResolvedValue(null)
    await expect(
      mintTemporaryAccessToken({
        integrationId: 'missing',
        subjectEmail: 'admin@example.com',
        scopes: ['mcp:read'],
        ttlSeconds: 60,
      }),
    ).rejects.toThrow()
  })
})

describe('issueTokenPair and revocation helpers', () => {
  it('creates access+refresh in one family inside a transaction with hashed tokens', async () => {
    const now = new Date()
    const familyExpiresAt = new Date(now.getTime() + 90 * 86_400_000)
    const pair = await issueTokenPair({
      clientRefId: 'client-pk-1',
      grantId: 'grant-1',
      integrationId: 'int-1',
      familyId: 'family-xyz',
      codeId: 'code-xyz',
      resource: RESOURCE,
      scopes: 'mcp:read mcp:write',
      familyExpiresAt,
      accessTokenTtlSeconds: 1800,
      refreshTokenTtlDays: 30,
      now,
    })

    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1)
    expect(prismaMock.mcpToken.create).toHaveBeenCalledTimes(2)
    const accessData = prismaMock.mcpToken.create.mock.calls[0][0].data
    const refreshData = prismaMock.mcpToken.create.mock.calls[1][0].data

    expect(accessData).toMatchObject({
      kind: 'access',
      familyId: 'family-xyz',
      codeId: 'code-xyz',
      scopes: 'mcp:read mcp:write',
      tokenHash: hashToken(pair.accessToken),
    })
    expect(refreshData).toMatchObject({
      kind: 'refresh',
      familyId: 'family-xyz',
      codeId: 'code-xyz',
      tokenHash: hashToken(pair.refreshToken),
    })
    expect(pair.accessToken).not.toBe(pair.refreshToken)
    expect(pair.expiresIn).toBe(1800)
    expect(pair.scope).toBe('mcp:read mcp:write')
    expect(accessData.expiresAt.getTime()).toBe(now.getTime() + 1800_000)
    expect(refreshData.expiresAt.getTime()).toBe(now.getTime() + 30 * 86_400_000)
    expect(prismaMock.mcpOAuthGrant.update).toHaveBeenCalledWith({
      where: { id: 'grant-1' },
      data: { lastUsedAt: now },
    })
  })

  it('caps new refresh expiresAt by familyExpiresAt', async () => {
    const now = new Date()
    const familyExpiresAt = new Date(now.getTime() + 2 * 86_400_000)
    await issueTokenPair({
      clientRefId: 'client-pk-1',
      grantId: 'grant-1',
      integrationId: 'int-1',
      familyId: 'family-cap',
      codeId: null,
      resource: RESOURCE,
      scopes: 'mcp:read',
      familyExpiresAt,
      accessTokenTtlSeconds: 3600,
      refreshTokenTtlDays: 30,
      now,
    })
    const refreshData = prismaMock.mcpToken.create.mock.calls[1][0].data
    expect(refreshData.expiresAt.getTime()).toBe(familyExpiresAt.getTime())
  })

  it('revokeClientOwnedToken revokes own access token / own grant for refresh, never foreign tokens', async () => {
    const foreign = { id: 'tok-f', clientRefId: 'other-client', kind: 'access', familyId: 'fam-f', revokedAt: null }
    prismaMock.mcpToken.findUnique.mockResolvedValue(foreign)
    const foreignRes = await revokeClientOwnedToken('my-client-pk', 'foreign-raw')
    expect(foreignRes.revoked).toBe(false)
    expect(prismaMock.mcpToken.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.$transaction).not.toHaveBeenCalled()

    const ownAccess = { id: 'tok-a', clientRefId: 'my-client-pk', kind: 'access', familyId: 'fam-1', grantId: 'g-1', revokedAt: null }
    prismaMock.mcpToken.findUnique.mockResolvedValue(ownAccess)
    prismaMock.mcpToken.updateMany.mockResolvedValue({ count: 1 })
    const ownAccessRes = await revokeClientOwnedToken('my-client-pk', 'own-access-raw')
    expect(ownAccessRes.revoked).toBe(true)
    expect(prismaMock.mcpToken.updateMany).toHaveBeenCalledWith({
      where: { id: 'tok-a', clientRefId: 'my-client-pk', revokedAt: null },
      data: { revokedAt: expect.any(Date) },
    })
    expect(prismaMock.mcpOAuthGrant.updateMany).not.toHaveBeenCalled()

    prismaMock.mcpToken.updateMany.mockClear()
    prismaMock.mcpOAuthGrant.updateMany.mockClear()
    const ownRefresh = { id: 'tok-r', clientRefId: 'my-client-pk', kind: 'refresh', familyId: 'fam-2', grantId: 'grant-2', revokedAt: null }
    prismaMock.mcpToken.findUnique.mockResolvedValue(ownRefresh)
    prismaMock.mcpOAuthGrant.updateMany.mockResolvedValue({ count: 1 })
    prismaMock.mcpToken.updateMany.mockResolvedValue({ count: 3 })
    const refreshRes = await revokeClientOwnedToken('my-client-pk', 'own-refresh-raw')
    expect(refreshRes.revoked).toBe(true)
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1)
    expect(prismaMock.mcpOAuthGrant.updateMany).toHaveBeenCalledWith({
      where: { id: 'grant-2', revokedAt: null },
      data: { revokedAt: expect.any(Date) },
    })
    expect(prismaMock.mcpToken.updateMany).toHaveBeenCalledWith({
      where: { grantId: 'grant-2', revokedAt: null },
      data: { revokedAt: expect.any(Date) },
    })

    // Re-revoking already-revoked refresh returns revoked=false (idempotent audit)
    prismaMock.mcpToken.findUnique.mockResolvedValue({ ...ownRefresh, revokedAt: new Date() })
    const again = await revokeClientOwnedToken('my-client-pk', 'own-refresh-raw')
    expect(again.revoked).toBe(false)
  })

  it('issueTokenPair uses caller-provided tx and never bypasses the surrounding transaction', async () => {
    const txTokenCreate = vi.fn(async ({ data }: { data: Record<string, unknown> }) => data)
    const txGrantUpdate = vi.fn(async () => ({}))
    const fakeTx = {
      mcpToken: { create: txTokenCreate },
      mcpOAuthGrant: { update: txGrantUpdate },
    } as unknown as Prisma.TransactionClient

    const pair = await issueTokenPair({
      clientRefId: 'client-pk-1',
      grantId: 'grant-1',
      integrationId: 'int-1',
      familyId: 'fam-tx',
      codeId: 'code-tx',
      resource: RESOURCE,
      scopes: 'mcp:read',
      familyExpiresAt: new Date(Date.now() + 30 * 86_400_000),
      accessTokenTtlSeconds: 3600,
      refreshTokenTtlDays: 30,
      tx: fakeTx,
    })

    expect(txTokenCreate).toHaveBeenCalledTimes(2)
    expect(txGrantUpdate).toHaveBeenCalledTimes(1)
    expect(prismaMock.mcpToken.create).not.toHaveBeenCalled()
    expect(prismaMock.mcpOAuthGrant.update).not.toHaveBeenCalled()
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
    expect(pair.scope).toBe('mcp:read')
  })

  it('rotateRefreshToken returns normally on reuse so grant revocation commits (no throw rollback)', async () => {
    const now = new Date()
    const grant = { id: 'grant-1', revokedAt: null as Date | null, expiresAt: null as Date | null, lastUsedAt: null as Date | null }
    const usedRefresh = {
      id: 'tok-used',
      kind: 'refresh',
      grantId: 'grant-1',
      clientRefId: 'client-pk-1',
      usedAt: new Date(now.getTime() - 1000),
      revokedAt: null,
      expiresAt: new Date(now.getTime() + 86_400_000),
      familyExpiresAt: new Date(now.getTime() + 7 * 86_400_000),
    }

    prismaMock.mcpOAuthGrant.updateMany.mockImplementation(
      async ({ data }: { data: Record<string, unknown> }) => {
        if (data.revokedAt && grant.revokedAt === null) {
          grant.revokedAt = data.revokedAt as Date
          return { count: 1 }
        }
        grant.lastUsedAt = data.lastUsedAt as Date
        return { count: 1 }
      },
    )
    prismaMock.mcpOAuthGrant.findUnique.mockImplementation(async () => ({ ...grant }))
    prismaMock.mcpToken.findUnique.mockResolvedValue({ ...usedRefresh })
    prismaMock.mcpToken.updateMany.mockResolvedValue({ count: 2 })

    const outcome = await rotateRefreshToken({
      tokenId: 'tok-used',
      grantId: 'grant-1',
      clientRefId: 'client-pk-1',
      scopes: 'mcp:read',
      accessTokenTtlSeconds: 3600,
      refreshTokenTtlDays: 30,
      refreshFamilyMaxDays: 90,
      now,
    })

    expect(outcome).toEqual({ ok: false, reason: 'reuse' })
    expect(grant.revokedAt).toBeInstanceOf(Date)
    expect(prismaMock.mcpToken.create).not.toHaveBeenCalled()
  })
})
