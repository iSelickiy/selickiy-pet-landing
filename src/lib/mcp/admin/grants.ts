import { z } from 'zod'
import type { Prisma } from '@/generated/prisma/client'
import { prisma } from '@/lib/prisma'
import { recordAuditEvent } from '@/lib/mcp/audit'
import { AdminServiceError } from './errors'
import { listGrantsDto, type GrantDto } from './serializers'

export async function revokeMatchingGrants(
  tx: Prisma.TransactionClient,
  scope: { integrationId?: string; clientRefId?: string },
  now: Date,
): Promise<number> {
  const where: Prisma.McpOAuthGrantWhereInput = {
    revokedAt: null,
    ...(scope.integrationId ? { integrationId: scope.integrationId } : {}),
    ...(scope.clientRefId ? { clientRefId: scope.clientRefId } : {}),
  }
  const activeGrants = await tx.mcpOAuthGrant.findMany({ where, select: { id: true } })
  const ids = activeGrants.map((grant) => grant.id)
  if (ids.length === 0) return 0

  await tx.mcpOAuthGrant.updateMany({
    where: { id: { in: ids }, revokedAt: null },
    data: { revokedAt: now },
  })
  await tx.mcpToken.updateMany({
    where: { grantId: { in: ids }, revokedAt: null },
    data: { revokedAt: now },
  })
  if (scope.clientRefId) {
    await tx.mcpToken.updateMany({
      where: { clientRefId: scope.clientRefId, revokedAt: null },
      data: { revokedAt: now },
    })
  }
  return ids.length
}

export async function listGrants(input?: { integrationId?: string }): Promise<{ grants: GrantDto[] }> {
  const grants = await listGrantsDto(input?.integrationId ? { integrationId: input.integrationId } : {}, 100)
  return { grants }
}

export async function revokeGrant(id: string): Promise<{ ok: true }> {
  const grant = await prisma.mcpOAuthGrant.findUnique({
    where: { id },
    select: {
      id: true,
      integrationId: true,
      client: { select: { clientId: true } },
    },
  })
  if (!grant) {
    throw new AdminServiceError(404, 'NOT_FOUND', 'Грант не найден')
  }

  const now = new Date()
  await prisma.$transaction(async (tx) => {
    await tx.mcpOAuthGrant.updateMany({
      where: { id: grant.id, revokedAt: null },
      data: { revokedAt: now },
    })
    await tx.mcpToken.updateMany({
      where: { grantId: grant.id, revokedAt: null },
      data: { revokedAt: now },
    })
  })

  await recordAuditEvent({
    eventType: 'grant_revoked',
    outcome: 'ok',
    grantId: grant.id,
    integrationId: grant.integrationId,
    clientId: grant.client.clientId,
  })

  return { ok: true }
}

const revokeAllSchema = z.object({
  integrationId: z.string().trim().min(1).max(64).optional(),
})

export async function revokeAllGrants(input: unknown = {}): Promise<{ revokedCount: number }> {
  const { integrationId } = revokeAllSchema.parse(input ?? {})
  const revokedCount = await prisma.$transaction(async (tx) =>
    revokeMatchingGrants(tx, integrationId ? { integrationId } : {}, new Date()),
  )

  await recordAuditEvent({
    eventType: 'grants_revoked_all',
    outcome: 'ok',
    integrationId: integrationId ?? null,
    detailCode: String(revokedCount),
  })

  return { revokedCount }
}

export async function revokeIntegrationGrants(integrationId: string): Promise<{ revokedCount: number }> {
  const integration = await prisma.mcpIntegration.findUnique({
    where: { id: integrationId },
    select: { id: true },
  })
  if (!integration) {
    throw new AdminServiceError(404, 'NOT_FOUND', 'Интеграция не найдена')
  }

  const revokedCount = await prisma.$transaction(async (tx) =>
    revokeMatchingGrants(tx, { integrationId }, new Date()),
  )

  await recordAuditEvent({
    eventType: 'grants_revoked_all',
    outcome: 'ok',
    integrationId,
    detailCode: String(revokedCount),
  })

  return { revokedCount }
}
