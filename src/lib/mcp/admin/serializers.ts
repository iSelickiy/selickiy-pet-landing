import type { McpOAuthClient, McpTool, Prisma } from '@/generated/prisma/client'
import { prisma } from '@/lib/prisma'
import { toIntegrationDto, type IntegrationSecretFlags } from '@/lib/mcp/dto'
import { parseStringArray, splitScopes } from '@/lib/mcp/serialization'
import { integrationPublicSelect, type McpIntegrationDto, type McpToolDto } from '@/lib/mcp/types'
import { AdminServiceError } from './errors'

export type ClientDto = {
  id: string
  clientId: string
  clientName: string
  kind: string
  redirectUris: string[]
  tokenEndpointAuthMethod: string
  hasClientSecret: boolean
  disabledAt: string | null
  createdAt: string
  activeGrantsCount: number
}

export type GrantDto = {
  id: string
  clientName: string
  clientId: string
  clientKind: string
  integrationId: string
  integrationName: string
  scopes: string[]
  subjectEmail: string
  createdAt: string
  lastUsedAt: string | null
  revokedAt: string | null
  expiresAt: string | null
}

export type AuditDto = {
  id: string
  createdAt: string
  eventType: string
  integrationSlug: string | null
  clientId: string | null
  toolName: string | null
  outcome: string
  detailCode: string | null
  durationMs: number | null
}

function safeParseJsonObject(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    return {}
  } catch {
    return {}
  }
}

export function toToolDto(row: McpTool): McpToolDto {
  return {
    id: row.id,
    name: row.name,
    title: row.title ?? null,
    description: row.description,
    inputSchema: safeParseJsonObject(row.inputSchemaJson),
    isReadOnly: row.isReadOnly,
    enabled: row.enabled,
    customized: row.customized,
    lastSeenAt: row.lastSeenAt.toISOString(),
  }
}

export function toClientDto(row: McpOAuthClient, activeGrantsCount = 0): ClientDto {
  return {
    id: row.id,
    clientId: row.clientId,
    clientName: row.clientName,
    kind: row.kind,
    redirectUris: parseStringArray(row.redirectUris),
    tokenEndpointAuthMethod: row.tokenEndpointAuthMethod,
    hasClientSecret: Boolean(row.clientSecretHash),
    disabledAt: row.disabledAt ? row.disabledAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    activeGrantsCount,
  }
}

type GrantWithRelations = Prisma.McpOAuthGrantGetPayload<{
  include: {
    client: { select: { clientName: true; clientId: true; kind: true } }
    integration: { select: { name: true } }
  }
}>

export function toGrantDto(row: GrantWithRelations): GrantDto {
  return {
    id: row.id,
    clientName: row.client.clientName,
    clientId: row.client.clientId,
    clientKind: row.client.kind,
    integrationId: row.integrationId,
    integrationName: row.integration.name,
    scopes: splitScopes(row.scopes),
    subjectEmail: row.subjectEmail,
    createdAt: row.createdAt.toISOString(),
    lastUsedAt: row.lastUsedAt ? row.lastUsedAt.toISOString() : null,
    revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
    expiresAt: row.expiresAt ? row.expiresAt.toISOString() : null,
  }
}

const grantInclude = {
  client: { select: { clientName: true, clientId: true, kind: true } },
  integration: { select: { name: true } },
} as const

export async function listGrantsDto(
  where: Prisma.McpOAuthGrantWhereInput = {},
  take = 100,
): Promise<GrantDto[]> {
  const rows = await prisma.mcpOAuthGrant.findMany({
    where,
    orderBy: { createdAt: 'desc' },
    take,
    include: grantInclude,
  })
  return rows.map(toGrantDto)
}

export async function listClientsDto(
  where: Prisma.McpOAuthClientWhereInput = {},
  take = 500,
): Promise<ClientDto[]> {
  const rows = await prisma.mcpOAuthClient.findMany({
    where,
    orderBy: { createdAt: 'desc' },
    take,
  })
  if (rows.length === 0) return []
  const ids = rows.map((row) => row.id)
  const activeGrants = await prisma.mcpOAuthGrant.findMany({
    where: activeGrantsFilter({ clientRefId: { in: ids } }),
    select: { clientRefId: true },
  })
  const counts = new Map<string, number>()
  for (const grant of activeGrants) {
    counts.set(grant.clientRefId, (counts.get(grant.clientRefId) ?? 0) + 1)
  }
  return rows.map((row) => toClientDto(row, counts.get(row.id) ?? 0))
}

export async function loadClientDto(id: string): Promise<ClientDto | null> {
  const row = await prisma.mcpOAuthClient.findUnique({ where: { id } })
  if (!row) return null
  const activeGrantsCount = await prisma.mcpOAuthGrant.count({
    where: activeGrantsFilter({ clientRefId: row.id }),
  })
  return toClientDto(row, activeGrantsCount)
}

/**
 * Active grant = not revoked and either non-expiring or expiresAt in the future.
 * Combines with any base filter via AND so top-level OR keys never collide.
 */
export function activeGrantsFilter(
  base: Prisma.McpOAuthGrantWhereInput = {},
  now: Date = new Date(),
): Prisma.McpOAuthGrantWhereInput {
  return {
    AND: [
      base,
      {
        revokedAt: null,
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      },
    ],
  }
}

/**
 * Reads *Enc columns strictly on the server and collapses them to booleans.
 * Encrypted strings themselves are never exposed outside this function.
 */
export async function loadSecretFlagsMap(ids: string[]): Promise<Map<string, IntegrationSecretFlags>> {
  const result = new Map<string, IntegrationSecretFlags>()
  if (ids.length === 0) return result
  const rows = await prisma.mcpIntegration.findMany({
    where: { id: { in: ids } },
    select: {
      id: true,
      oauthClientSecretEnc: true,
      accessTokenEnc: true,
      refreshTokenEnc: true,
    },
  })
  for (const row of rows) {
    result.set(row.id, {
      hasClientSecret: Boolean(row.oauthClientSecretEnc),
      hasAccessToken: Boolean(row.accessTokenEnc),
      hasRefreshToken: Boolean(row.refreshTokenEnc),
    })
  }
  return result
}

async function loadToolCountsMap(
  ids: string[],
): Promise<Map<string, { toolsCount: number; enabledToolsCount: number }>> {
  const result = new Map<string, { toolsCount: number; enabledToolsCount: number }>()
  if (ids.length === 0) return result
  const tools = await prisma.mcpTool.findMany({
    where: { integrationId: { in: ids } },
    select: { integrationId: true, enabled: true },
  })
  for (const tool of tools) {
    const current = result.get(tool.integrationId) ?? { toolsCount: 0, enabledToolsCount: 0 }
    current.toolsCount += 1
    if (tool.enabled) current.enabledToolsCount += 1
    result.set(tool.integrationId, current)
  }
  return result
}

export async function loadIntegrationDto(id: string): Promise<McpIntegrationDto | null> {
  const row = await prisma.mcpIntegration.findUnique({
    where: { id },
    select: integrationPublicSelect,
  })
  if (!row) return null
  const [flagsMap, countsMap] = await Promise.all([
    loadSecretFlagsMap([row.id]),
    loadToolCountsMap([row.id]),
  ])
  return toIntegrationDto(
    row,
    flagsMap.get(row.id) ?? { hasClientSecret: false, hasAccessToken: false, hasRefreshToken: false },
    countsMap.get(row.id) ?? { toolsCount: 0, enabledToolsCount: 0 },
  )
}

export async function listIntegrationsDto(): Promise<McpIntegrationDto[]> {
  const rows = await prisma.mcpIntegration.findMany({
    orderBy: { createdAt: 'asc' },
    select: integrationPublicSelect,
  })
  if (rows.length === 0) return []
  const ids = rows.map((row) => row.id)
  const [flagsMap, countsMap] = await Promise.all([
    loadSecretFlagsMap(ids),
    loadToolCountsMap(ids),
  ])
  return rows.map((row) =>
    toIntegrationDto(
      row,
      flagsMap.get(row.id) ?? { hasClientSecret: false, hasAccessToken: false, hasRefreshToken: false },
      countsMap.get(row.id) ?? { toolsCount: 0, enabledToolsCount: 0 },
    ),
  )
}

export async function requireIntegrationDto(id: string): Promise<McpIntegrationDto> {
  const dto = await loadIntegrationDto(id)
  if (!dto) {
    throw new AdminServiceError(404, 'NOT_FOUND', 'Интеграция не найдена')
  }
  return dto
}
