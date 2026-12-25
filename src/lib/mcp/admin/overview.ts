import { prisma } from '@/lib/prisma'
import {
  getMcpConfigStatus,
  getMcpOAuthSettings,
  type McpOAuthSettings,
} from '@/lib/mcp/config'
import { getPublicOAuthServerConfig } from '@/lib/mcp/dto'
import {
  activeGrantsFilter,
  listClientsDto,
  listGrantsDto,
  listIntegrationsDto,
  type AuditDto,
  type ClientDto,
  type GrantDto,
} from './serializers'
import type { McpIntegrationDto } from '@/lib/mcp/types'

export async function getMcpAdminOverview(): Promise<{
  integrations: McpIntegrationDto[]
  settings: McpOAuthSettings
  oauthConfig: {
    issuer: string
    authorizationUrl: string
    tokenUrl: string
    registrationUrl: string
    revocationUrl: string
  }
  configStatus: { ok: boolean; error?: string }
  grants: GrantDto[]
  clients: ClientDto[]
  audit: AuditDto[]
}> {
  const [integrations, settings, grants, clients, auditRows] = await Promise.all([
    listIntegrationsDto(),
    getMcpOAuthSettings(),
    listGrantsDto(activeGrantsFilter({}), 100),
    listClientsDto({}, 500),
    prisma.mcpAuditEvent.findMany({
      orderBy: { createdAt: 'desc' },
      take: 100,
      select: {
        id: true,
        createdAt: true,
        eventType: true,
        integrationSlug: true,
        clientId: true,
        toolName: true,
        outcome: true,
        detailCode: true,
        durationMs: true,
      },
    }),
  ])

  const status = getMcpConfigStatus()
  const configStatus: { ok: boolean; error?: string } = status.ok
    ? { ok: true }
    : { ok: false, error: status.error }

  let oauthConfig = {
    issuer: status.ok ? status.issuer : '',
    authorizationUrl: '',
    tokenUrl: '',
    registrationUrl: '',
    revocationUrl: '',
  }
  try {
    oauthConfig = getPublicOAuthServerConfig(settings.dcrEnabled)
  } catch {
    // Keep issuer-only/empty fallback so admin UI still loads when issuer env is misconfigured.
  }

  const audit: AuditDto[] = auditRows.map((row) => ({
    id: row.id,
    createdAt: row.createdAt.toISOString(),
    eventType: row.eventType,
    integrationSlug: row.integrationSlug ?? null,
    clientId: row.clientId ?? null,
    toolName: row.toolName ?? null,
    outcome: row.outcome,
    detailCode: row.detailCode ?? null,
    durationMs: row.durationMs ?? null,
  }))

  return {
    integrations,
    settings,
    oauthConfig,
    configStatus,
    grants,
    clients,
    audit,
  }
}
