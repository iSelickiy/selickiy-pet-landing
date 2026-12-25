import { createHash, randomUUID } from 'node:crypto'
import type { McpToken, Prisma } from '@/generated/prisma/client'
import { getMcpResourceUrl } from '@/lib/mcp/config'
import { hashToken, randomToken, safeEqual } from '@/lib/mcp/crypto'
import { filterDownstreamScopes, joinScopes, sameResource, splitScopes } from '@/lib/mcp/serialization'
import type { ProxyTokenContext } from '@/lib/mcp/types'
import { prisma } from '@/lib/prisma'

export const INTERNAL_TEMP_TOKEN_CLIENT_ID = 'internal-temp-token'
export const INTERNAL_TEMP_TOKEN_CLIENT_NAME = 'Временный токен для curl'
const DAY_MS = 86_400_000
const MAX_RAW_TOKEN_LENGTH = 1024
const PKCE_VERIFIER_RE = /^[A-Za-z0-9\-._~]{43,128}$/

export async function verifyProxyAccessToken(
  integration: { id: string; slug: string; enabled: boolean },
  rawToken: string,
): Promise<ProxyTokenContext | null> {
  // Enabled state is checked in the route layer so a disabled integration returns 503 (no re-auth loop).
  if (!integration) return null
  if (!rawToken || typeof rawToken !== 'string' || rawToken.length > MAX_RAW_TOKEN_LENGTH) return null

  const row = await prisma.mcpToken.findUnique({
    where: { tokenHash: hashToken(rawToken) },
    include: { grant: true, client: true },
  })

  if (!row || row.kind !== 'access' || row.revokedAt !== null) return null

  const nowMs = Date.now()
  if (!row.expiresAt || row.expiresAt.getTime() <= nowMs) return null

  const grant = row.grant
  const client = row.client
  if (!grant || !client) return null
  if (grant.revokedAt !== null) return null
  if (grant.expiresAt !== null && grant.expiresAt.getTime() <= nowMs) return null
  if (client.disabledAt !== null) return null
  if (row.integrationId !== integration.id) return null
  if (!sameResource(row.resource, getMcpResourceUrl(integration.slug))) return null

  const grantScopes = new Set(splitScopes(grant.scopes))
  const intersection = splitScopes(row.scopes).filter((scope) => grantScopes.has(scope))
  const scopes = filterDownstreamScopes(intersection)

  return {
    tokenId: row.id,
    clientRefId: client.id,
    clientId: client.clientId,
    clientName: client.clientName,
    grantId: row.grantId,
    scopes,
    resource: row.resource,
    expiresAt: row.expiresAt,
  }
}

export async function mintTemporaryAccessToken(input: {
  integrationId: string
  subjectEmail: string
  scopes: string[]
  ttlSeconds: number
}): Promise<{ tokenId: string; grantId: string; accessToken: string; expiresAt: Date }> {
  const integration = await prisma.mcpIntegration.findUnique({
    where: { id: input.integrationId },
    select: { id: true, slug: true },
  })
  if (!integration) {
    throw new Error('MCP integration not found for temporary token')
  }

  const client = await prisma.mcpOAuthClient.upsert({
    where: { clientId: INTERNAL_TEMP_TOKEN_CLIENT_ID },
    update: {
      kind: 'preregistered',
      clientName: INTERNAL_TEMP_TOKEN_CLIENT_NAME,
      redirectUris: '[]',
      tokenEndpointAuthMethod: 'none',
      clientSecretHash: null,
      disabledAt: null,
    },
    create: {
      id: randomUUID(),
      clientId: INTERNAL_TEMP_TOKEN_CLIENT_ID,
      kind: 'preregistered',
      clientName: INTERNAL_TEMP_TOKEN_CLIENT_NAME,
      redirectUris: '[]',
      tokenEndpointAuthMethod: 'none',
      clientSecretHash: null,
      disabledAt: null,
    },
  })

  const filtered = filterDownstreamScopes(Array.isArray(input.scopes) ? input.scopes : [])
  const scopes = filtered.length > 0 ? filtered : ['mcp:read']
  const scopeString = joinScopes(scopes)
  const ttlSeconds =
    Number.isFinite(input.ttlSeconds) && input.ttlSeconds > 0 ? Math.floor(input.ttlSeconds) : 900

  const now = new Date()
  const expiresAt = new Date(now.getTime() + ttlSeconds * 1000)
  const resource = getMcpResourceUrl(integration.slug)

  const grant = await prisma.mcpOAuthGrant.create({
    data: {
      id: randomUUID(),
      clientRefId: client.id,
      integrationId: integration.id,
      subjectEmail: input.subjectEmail,
      scopes: scopeString,
      resource,
      redirectUri: '',
      expiresAt,
      lastUsedAt: now,
      revokedAt: null,
    },
  })

  const accessToken = randomToken('mcp_at_')
  const token = await prisma.mcpToken.create({
    data: {
      id: randomUUID(),
      tokenHash: hashToken(accessToken),
      kind: 'access',
      clientRefId: client.id,
      grantId: grant.id,
      integrationId: integration.id,
      familyId: randomUUID(),
      codeId: null,
      resource,
      scopes: scopeString,
      expiresAt,
      familyExpiresAt: expiresAt,
      usedAt: null,
      revokedAt: null,
    },
  })

  return {
    tokenId: token.id,
    grantId: grant.id,
    accessToken,
    expiresAt,
  }
}

export type IssueTokenPairInput = {
  clientRefId: string
  grantId: string
  integrationId: string
  familyId: string
  codeId: string | null
  resource: string
  scopes: string
  familyExpiresAt: Date
  accessTokenTtlSeconds: number
  refreshTokenTtlDays: number
  now?: Date
  tx?: Prisma.TransactionClient
}

export type IssuedTokenPair = {
  accessToken: string
  refreshToken: string
  expiresIn: number
  scope: string
  accessTokenId: string
  refreshTokenId: string
  accessExpiresAt: Date
  refreshExpiresAt: Date
}

export async function issueTokenPair(input: IssueTokenPairInput): Promise<IssuedTokenPair> {
  const now = input.now ?? new Date()
  const nowMs = now.getTime()
  const scope = joinScopes(splitScopes(input.scopes))
  const accessExpiresAt = new Date(nowMs + input.accessTokenTtlSeconds * 1000)
  const refreshExpiresAt = new Date(
    Math.min(nowMs + input.refreshTokenTtlDays * DAY_MS, input.familyExpiresAt.getTime()),
  )

  const accessToken = randomToken('mcp_at_')
  const refreshToken = randomToken('mcp_rt_')
  const accessTokenId = randomUUID()
  const refreshTokenId = randomUUID()

  const runInTx = async (tx: Prisma.TransactionClient): Promise<void> => {
    await tx.mcpToken.create({
      data: {
        id: accessTokenId,
        tokenHash: hashToken(accessToken),
        kind: 'access',
        clientRefId: input.clientRefId,
        grantId: input.grantId,
        integrationId: input.integrationId,
        familyId: input.familyId,
        codeId: input.codeId,
        resource: input.resource,
        scopes: scope,
        expiresAt: accessExpiresAt,
        familyExpiresAt: input.familyExpiresAt,
        usedAt: null,
        revokedAt: null,
      },
    })
    await tx.mcpToken.create({
      data: {
        id: refreshTokenId,
        tokenHash: hashToken(refreshToken),
        kind: 'refresh',
        clientRefId: input.clientRefId,
        grantId: input.grantId,
        integrationId: input.integrationId,
        familyId: input.familyId,
        codeId: input.codeId,
        resource: input.resource,
        scopes: scope,
        expiresAt: refreshExpiresAt,
        familyExpiresAt: input.familyExpiresAt,
        usedAt: null,
        revokedAt: null,
      },
    })
    await tx.mcpOAuthGrant.update({
      where: { id: input.grantId },
      data: { lastUsedAt: now },
    })
  }

  if (input.tx) {
    // Caller already runs inside a transaction that holds the grant row lock.
    await runInTx(input.tx)
  } else {
    await prisma.$transaction(async (tx) => {
      await runInTx(tx)
    })
  }

  return {
    accessToken,
    refreshToken,
    expiresIn: input.accessTokenTtlSeconds,
    scope,
    accessTokenId,
    refreshTokenId,
    accessExpiresAt,
    refreshExpiresAt,
  }
}

/**
 * Acquires an exclusive PostgreSQL row lock on the McpOAuthGrant row via UPDATE.
 * Concurrent token issuance/rotation/revocation transactions serialize on this row.
 */
async function lockGrantInTx(
  tx: Prisma.TransactionClient,
  grantId: string,
  now: Date,
): Promise<boolean> {
  const result = await tx.mcpOAuthGrant.updateMany({
    where: { id: grantId },
    data: { lastUsedAt: now },
  })
  return result.count > 0
}

async function revokeGrantInTx(
  tx: Prisma.TransactionClient,
  grantId: string,
  now: Date,
): Promise<void> {
  await tx.mcpOAuthGrant.updateMany({
    where: { id: grantId, revokedAt: null },
    data: { revokedAt: now },
  })
  await tx.mcpToken.updateMany({
    where: { grantId, revokedAt: null },
    data: { revokedAt: now },
  })
}

export type TokenExchangeFailureReason =
  | 'replay'
  | 'reuse'
  | 'expired'
  | 'inactive'
  | 'pkce'
  | 'invalid'

export type TokenExchangeOutcome =
  | { ok: true; pair: IssuedTokenPair }
  | { ok: false; reason: TokenExchangeFailureReason }

export type ExchangeAuthorizationCodeInput = {
  codeId: string
  grantId: string
  clientRefId: string
  clientDisabled?: boolean
  redirectUri: string
  codeVerifier: string
  accessTokenTtlSeconds: number
  refreshTokenTtlDays: number
  refreshFamilyMaxDays: number
  now?: Date
}

/**
 * Atomically consumes an authorization code and issues its token pair under the grant row lock.
 * Replay or concurrent consume races revoke both code tokens and the grant and COMMIT that revocation
 * (callback returns normally; we never throw after scheduling revocations).
 */
export async function exchangeAuthorizationCode(
  input: ExchangeAuthorizationCodeInput,
): Promise<TokenExchangeOutcome> {
  const now = input.now ?? new Date()
  const nowMs = now.getTime()

  return prisma.$transaction(async (tx) => {
    const locked = await lockGrantInTx(tx, input.grantId, now)
    if (!locked) {
      return { ok: false as const, reason: 'inactive' as const }
    }

    const freshGrant = await tx.mcpOAuthGrant.findUnique({ where: { id: input.grantId } })
    if (
      !freshGrant ||
      freshGrant.revokedAt !== null ||
      (freshGrant.expiresAt !== null && freshGrant.expiresAt.getTime() <= nowMs) ||
      input.clientDisabled
    ) {
      return { ok: false as const, reason: 'inactive' as const }
    }

    const freshCode = await tx.mcpAuthorizationCode.findUnique({ where: { id: input.codeId } })
    if (
      !freshCode ||
      freshCode.grantId !== input.grantId ||
      freshCode.clientRefId !== input.clientRefId ||
      freshCode.redirectUri !== input.redirectUri
    ) {
      return { ok: false as const, reason: 'invalid' as const }
    }

    if (freshCode.consumedAt !== null) {
      await tx.mcpToken.updateMany({
        where: { codeId: freshCode.id, revokedAt: null },
        data: { revokedAt: now },
      })
      await revokeGrantInTx(tx, freshCode.grantId, now)
      return { ok: false as const, reason: 'replay' as const }
    }

    if (freshCode.expiresAt.getTime() <= nowMs) {
      return { ok: false as const, reason: 'expired' as const }
    }

    const consumed = await tx.mcpAuthorizationCode.updateMany({
      where: { id: freshCode.id, consumedAt: null, expiresAt: { gt: now } },
      data: { consumedAt: now },
    })
    if (consumed.count !== 1) {
      // Lost concurrent consume race for the same code: treat as replay.
      await tx.mcpToken.updateMany({
        where: { codeId: freshCode.id, revokedAt: null },
        data: { revokedAt: now },
      })
      await revokeGrantInTx(tx, freshCode.grantId, now)
      return { ok: false as const, reason: 'replay' as const }
    }

    const verifierValid =
      PKCE_VERIFIER_RE.test(input.codeVerifier) &&
      safeEqual(
        createHash('sha256').update(input.codeVerifier, 'utf8').digest('base64url'),
        freshCode.codeChallenge,
      )
    if (!verifierValid) {
      // Invalid verifier burns the code (consumedAt is committed), issues nothing, keeps grant intact.
      return { ok: false as const, reason: 'pkce' as const }
    }

    const pair = await issueTokenPair({
      clientRefId: input.clientRefId,
      grantId: freshCode.grantId,
      integrationId: freshCode.integrationId,
      familyId: randomUUID(),
      codeId: freshCode.id,
      resource: freshCode.resource,
      scopes: freshCode.scopes,
      familyExpiresAt: new Date(nowMs + input.refreshFamilyMaxDays * DAY_MS),
      accessTokenTtlSeconds: input.accessTokenTtlSeconds,
      refreshTokenTtlDays: input.refreshTokenTtlDays,
      now,
      tx,
    })

    return { ok: true as const, pair }
  })
}

export type RotateRefreshTokenInput = {
  tokenId: string
  grantId: string
  clientRefId: string
  clientDisabled?: boolean
  scopes: string
  accessTokenTtlSeconds: number
  refreshTokenTtlDays: number
  refreshFamilyMaxDays: number
  now?: Date
}

/**
 * Serializes refresh rotation, reuse detection and family/grant revocation on the grant row lock.
 * Returns normally on reuse so the grant + token revocation COMMITS before invalid_grant is returned.
 */
export async function rotateRefreshToken(
  input: RotateRefreshTokenInput,
): Promise<TokenExchangeOutcome> {
  const now = input.now ?? new Date()
  const nowMs = now.getTime()

  return prisma.$transaction(async (tx) => {
    const locked = await lockGrantInTx(tx, input.grantId, now)
    if (!locked) {
      return { ok: false as const, reason: 'inactive' as const }
    }

    const freshGrant = await tx.mcpOAuthGrant.findUnique({ where: { id: input.grantId } })
    if (
      !freshGrant ||
      freshGrant.revokedAt !== null ||
      (freshGrant.expiresAt !== null && freshGrant.expiresAt.getTime() <= nowMs) ||
      input.clientDisabled
    ) {
      return { ok: false as const, reason: 'inactive' as const }
    }

    const freshToken = await tx.mcpToken.findUnique({ where: { id: input.tokenId } })
    if (
      !freshToken ||
      freshToken.kind !== 'refresh' ||
      freshToken.grantId !== input.grantId ||
      freshToken.clientRefId !== input.clientRefId
    ) {
      return { ok: false as const, reason: 'invalid' as const }
    }

    if (freshToken.usedAt !== null || freshToken.revokedAt !== null) {
      await revokeGrantInTx(tx, freshToken.grantId, now)
      return { ok: false as const, reason: 'reuse' as const }
    }

    if (
      !freshToken.expiresAt ||
      freshToken.expiresAt.getTime() <= nowMs ||
      (freshToken.familyExpiresAt !== null && freshToken.familyExpiresAt.getTime() <= nowMs)
    ) {
      return { ok: false as const, reason: 'expired' as const }
    }

    const used = await tx.mcpToken.updateMany({
      where: { id: freshToken.id, usedAt: null, revokedAt: null },
      data: { usedAt: now },
    })
    if (used.count !== 1) {
      await revokeGrantInTx(tx, freshToken.grantId, now)
      return { ok: false as const, reason: 'reuse' as const }
    }

    const familyExpiresAt =
      freshToken.familyExpiresAt ?? new Date(nowMs + input.refreshFamilyMaxDays * DAY_MS)

    const pair = await issueTokenPair({
      clientRefId: input.clientRefId,
      grantId: freshToken.grantId,
      integrationId: freshToken.integrationId,
      familyId: freshToken.familyId,
      codeId: freshToken.codeId,
      resource: freshToken.resource,
      scopes: input.scopes,
      familyExpiresAt,
      accessTokenTtlSeconds: input.accessTokenTtlSeconds,
      refreshTokenTtlDays: input.refreshTokenTtlDays,
      now,
      tx,
    })

    return { ok: true as const, pair }
  })
}

export async function revokeFamilyTokens(familyId: string, now = new Date()): Promise<number> {
  const result = await prisma.mcpToken.updateMany({
    where: { familyId, revokedAt: null },
    data: { revokedAt: now },
  })
  return result.count
}

export async function revokeTokensForCode(codeId: string, now = new Date()): Promise<number> {
  const result = await prisma.mcpToken.updateMany({
    where: { codeId, revokedAt: null },
    data: { revokedAt: now },
  })
  return result.count
}

export async function revokeClientOwnedToken(
  clientRefId: string,
  rawToken: string,
  now = new Date(),
): Promise<{ revoked: boolean; token: McpToken | null }> {
  if (!rawToken || rawToken.length > MAX_RAW_TOKEN_LENGTH) return { revoked: false, token: null }

  const token = await prisma.mcpToken.findUnique({
    where: { tokenHash: hashToken(rawToken) },
  })
  if (!token || token.clientRefId !== clientRefId) {
    return { revoked: false, token }
  }

  if (token.kind === 'refresh') {
    // Explicit refresh revocation revokes the whole grant under its row lock, serializing
    // against concurrent refresh rotation so no live successor pair can survive.
    return prisma.$transaction(async (tx) => {
      const locked = await lockGrantInTx(tx, token.grantId, now)
      if (!locked) return { revoked: false, token }

      const fresh = await tx.mcpToken.findUnique({ where: { id: token.id } })
      if (!fresh || fresh.clientRefId !== clientRefId) return { revoked: false, token }

      const alreadyRevoked = fresh.revokedAt !== null
      await revokeGrantInTx(tx, token.grantId, now)
      return { revoked: !alreadyRevoked, token: fresh }
    })
  }

  if (token.kind === 'access') {
    const result = await prisma.mcpToken.updateMany({
      where: { id: token.id, clientRefId, revokedAt: null },
      data: { revokedAt: now },
    })
    return { revoked: result.count > 0, token }
  }

  return { revoked: false, token }
}
