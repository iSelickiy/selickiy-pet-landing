import { z } from 'zod'
import { prisma } from '@/lib/prisma'
import { filterDownstreamScopes } from '@/lib/mcp/serialization'
import { AdminServiceError } from './errors'
import type { MintTemporaryAccessTokenFn } from './deps'

const testTokenSchema = z.object({
  integrationId: z.string().trim().min(1).max(64),
  scopes: z.array(z.string().max(64)).max(20).optional(),
  ttlSeconds: z.number().int().optional(),
})

export async function createTestToken(
  sessionEmail: string,
  input: unknown,
  deps: { mintTemporaryAccessToken: MintTemporaryAccessTokenFn },
): Promise<{ accessToken: string; expiresAt: string; tokenId: string; grantId: string }> {
  const parsed = testTokenSchema.parse(input ?? {})
  const integration = await prisma.mcpIntegration.findUnique({
    where: { id: parsed.integrationId },
    select: { id: true },
  })
  if (!integration) throw new AdminServiceError(404, 'NOT_FOUND', 'Интеграция не найдена')

  const filteredScopes = filterDownstreamScopes(parsed.scopes ?? [])
  const scopes = filteredScopes.length > 0 ? filteredScopes : ['mcp:read']
  const rawTtl = parsed.ttlSeconds ?? 900
  const ttlSeconds = Math.min(3600, Math.max(60, rawTtl))

  const minted = await deps.mintTemporaryAccessToken({
    integrationId: integration.id,
    subjectEmail: sessionEmail,
    scopes,
    ttlSeconds,
  })

  return {
    accessToken: minted.accessToken,
    expiresAt: minted.expiresAt.toISOString(),
    tokenId: minted.tokenId,
    grantId: minted.grantId,
  }
}
