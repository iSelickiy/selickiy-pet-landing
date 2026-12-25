import { randomBytes, randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { McpOAuthClient, Prisma } from '@/generated/prisma/client'
import { prisma } from '@/lib/prisma'
import { recordAuditEvent } from '@/lib/mcp/audit'
import { hashToken } from '@/lib/mcp/crypto'
import { stringifyStringArray } from '@/lib/mcp/serialization'
import { AdminServiceError } from './errors'
import { activeGrantsFilter, loadClientDto, toClientDto, listClientsDto, type ClientDto } from './serializers'
import { revokeMatchingGrants } from './grants'
import { sanitizeClientName, validateRedirectUris } from './validation'

export async function listClients(): Promise<{ clients: ClientDto[] }> {
  return { clients: await listClientsDto() }
}

export async function getClient(id: string): Promise<{ client: ClientDto }> {
  const client = await loadClientDto(id)
  if (!client) throw new AdminServiceError(404, 'NOT_FOUND', 'Клиент не найден')
  return { client }
}

const createClientSchema = z.object({
  clientName: z.unknown().optional(),
  redirectUris: z.unknown().optional(),
  tokenEndpointAuthMethod: z
    .enum(['none', 'client_secret_basic', 'client_secret_post'])
    .optional(),
})

export async function createClient(
  input: unknown,
): Promise<{ client: ClientDto; clientSecret: string | null }> {
  const parsed = createClientSchema.parse(input ?? {})
  const clientName = sanitizeClientName(parsed.clientName)
  const redirectUris = validateRedirectUris(parsed.redirectUris)
  const tokenEndpointAuthMethod = parsed.tokenEndpointAuthMethod ?? 'none'

  const clientId = randomUUID()
  const clientSecret =
    tokenEndpointAuthMethod === 'none' ? null : randomBytes(32).toString('hex')
  const clientSecretHash = clientSecret ? hashToken(clientSecret) : null

  const row = await prisma.mcpOAuthClient.create({
    data: {
      clientId,
      kind: 'preregistered',
      clientName,
      redirectUris: stringifyStringArray(redirectUris),
      tokenEndpointAuthMethod,
      clientSecretHash,
    },
  })

  await recordAuditEvent({
    eventType: 'client_registered',
    outcome: 'ok',
    clientId: row.clientId,
    detailCode: 'preregistered',
  })

  return {
    client: toClientDto(row, 0),
    clientSecret,
  }
}

const updateClientSchema = z.object({
  clientName: z.unknown().optional(),
  redirectUris: z.unknown().optional(),
  disabled: z.boolean().optional(),
})

export async function updateClient(id: string, input: unknown): Promise<{ client: ClientDto }> {
  const parsed = updateClientSchema.parse(input ?? {})
  const existing = await prisma.mcpOAuthClient.findUnique({ where: { id } })
  if (!existing) throw new AdminServiceError(404, 'NOT_FOUND', 'Клиент не найден')

  const data: Prisma.McpOAuthClientUpdateInput = {}
  if (parsed.clientName !== undefined) {
    data.clientName = sanitizeClientName(parsed.clientName)
  }
  if (parsed.redirectUris !== undefined) {
    data.redirectUris = stringifyStringArray(validateRedirectUris(parsed.redirectUris))
  }

  let activeGrantsCount: number
  let updated: McpOAuthClient
  if (parsed.disabled === true) {
    const now = new Date()
    data.disabledAt = existing.disabledAt ?? now
    updated = await prisma.$transaction(async (tx) => {
      const row = await tx.mcpOAuthClient.update({ where: { id }, data })
      await tx.mcpOAuthGrant.updateMany({
        where: { clientRefId: id, revokedAt: null },
        data: { revokedAt: now },
      })
      await tx.mcpToken.updateMany({
        where: { clientRefId: id, revokedAt: null },
        data: { revokedAt: now },
      })
      return row
    })
    activeGrantsCount = 0
    await recordAuditEvent({
      eventType: 'client_disabled',
      outcome: 'ok',
      clientId: existing.clientId,
    })
  } else {
    if (parsed.disabled === false) {
      data.disabledAt = null
    }
    updated = await prisma.mcpOAuthClient.update({ where: { id }, data })
    activeGrantsCount = await prisma.mcpOAuthGrant.count({
      where: activeGrantsFilter({ clientRefId: id }),
    })
    if (parsed.disabled === false && existing.disabledAt !== null) {
      await recordAuditEvent({
        eventType: 'client_enabled',
        outcome: 'ok',
        clientId: existing.clientId,
      })
    }
  }

  return { client: toClientDto(updated, activeGrantsCount) }
}

export async function rotateClientSecret(id: string): Promise<{ clientId: string; clientSecret: string }> {
  const existing = await prisma.mcpOAuthClient.findUnique({ where: { id } })
  if (!existing) throw new AdminServiceError(404, 'NOT_FOUND', 'Клиент не найден')
  if (existing.tokenEndpointAuthMethod === 'none') {
    throw new AdminServiceError(
      400,
      'VALIDATION_ERROR',
      'У публичного клиента (метод none) нет секрета',
    )
  }

  const clientSecret = randomBytes(32).toString('hex')
  await prisma.mcpOAuthClient.update({
    where: { id },
    data: { clientSecretHash: hashToken(clientSecret) },
  })

  await recordAuditEvent({
    eventType: 'client_secret_rotated',
    outcome: 'ok',
    clientId: existing.clientId,
  })

  return { clientId: existing.clientId, clientSecret }
}

export async function revokeClientGrants(id: string): Promise<{ revokedCount: number }> {
  const existing = await prisma.mcpOAuthClient.findUnique({
    where: { id },
    select: { id: true, clientId: true },
  })
  if (!existing) throw new AdminServiceError(404, 'NOT_FOUND', 'Клиент не найден')

  const revokedCount = await prisma.$transaction(async (tx) =>
    revokeMatchingGrants(tx, { clientRefId: id }, new Date()),
  )

  await recordAuditEvent({
    eventType: 'grants_revoked_all',
    outcome: 'ok',
    clientId: existing.clientId,
    detailCode: String(revokedCount),
  })

  return { revokedCount }
}

export async function deleteClient(id: string): Promise<{ ok: true }> {
  const existing = await prisma.mcpOAuthClient.findUnique({
    where: { id },
    select: { id: true, clientId: true },
  })
  if (!existing) throw new AdminServiceError(404, 'NOT_FOUND', 'Клиент не найден')

  await recordAuditEvent({
    eventType: 'client_deleted',
    clientId: existing.clientId,
    outcome: 'ok',
  })
  await prisma.mcpOAuthClient.delete({ where: { id } })

  return { ok: true }
}
