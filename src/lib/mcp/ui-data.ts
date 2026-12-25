import { z } from 'zod'
import type { Prisma } from '@/generated/prisma/client'
import { prisma } from '@/lib/prisma'
import type {
  McpConfigStatusInfo,
  McpIntegrationDetailData,
  McpOverviewData,
  PublicOAuthConfig,
  SafeAuditEventDto,
  SafeClientDto,
  SafeGrantDto,
} from '@/components/admin/mcp/types'
import {
  getDefaultMcpOAuthSettings,
  getMcpConfigStatus,
  getMcpOAuthSettings,
  type McpOAuthSettings,
} from './config'
import { getPublicOAuthServerConfig, toIntegrationDto, type IntegrationSecretFlags } from './dto'
import { parseStringArray, splitScopes } from './serialization'
import { integrationPublicSelect, type IntegrationPublicRow, type McpIntegrationDto, type McpToolDto } from './types'

export type { SafeClientDto, SafeGrantDto } from '@/components/admin/mcp/types'

const FALLBACK_ISSUER = 'https://selickiy.space'

const inputSchemaJsonSchema = z.record(z.string(), z.unknown())

function parseInputSchema(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw)
    const result = inputSchemaJsonSchema.safeParse(parsed)
    return result.success ? result.data : {}
  } catch {
    return {}
  }
}

async function loadSettingsSafe(): Promise<McpOAuthSettings> {
  try {
    return await getMcpOAuthSettings()
  } catch {
    return getDefaultMcpOAuthSettings()
  }
}

function loadConfigStatusSafe(): McpConfigStatusInfo {
  const status = getMcpConfigStatus()
  if (status.ok) return { ok: true, issuer: status.issuer }
  return { ok: false, error: status.error }
}

function buildOAuthConfigSafe(dcrEnabled: boolean): PublicOAuthConfig {
  try {
    return getPublicOAuthServerConfig(dcrEnabled)
  } catch {
    return {
      issuer: FALLBACK_ISSUER,
      authorizationUrl: `${FALLBACK_ISSUER}/oauth/authorize`,
      tokenUrl: `${FALLBACK_ISSUER}/oauth/token`,
      registrationUrl: dcrEnabled ? `${FALLBACK_ISSUER}/oauth/register` : '',
      revocationUrl: `${FALLBACK_ISSUER}/oauth/revoke`,
    }
  }
}

function buildIntegrationDtoSafe(
  row: IntegrationPublicRow,
  flags: Partial<IntegrationSecretFlags>,
  counts: { toolsCount: number; enabledToolsCount: number },
): McpIntegrationDto {
  try {
    return toIntegrationDto(row, flags, counts)
  } catch {
    const mcpUrl = `${FALLBACK_ISSUER}/mcp/${encodeURIComponent(row.slug)}`
    return {
      id: row.id,
      slug: row.slug,
      name: row.name,
      description: row.description,
      enabled: row.enabled,
      mcpUrl,
      resourceMetadataUrl: `${FALLBACK_ISSUER}/.well-known/oauth-protected-resource/mcp/${encodeURIComponent(row.slug)}`,
      upstreamUrl: row.upstreamUrl,
      upstreamAuthScheme:
        row.upstreamAuthScheme === 'OAuth' || row.upstreamAuthScheme === 'Bearer' || row.upstreamAuthScheme === 'None'
          ? row.upstreamAuthScheme
          : 'Bearer',
      oauthClientId: row.oauthClientId,
      hasClientSecret: Boolean(flags.hasClientSecret),
      authorizeUrl: row.authorizeUrl,
      tokenUrl: row.tokenUrl,
      upstreamScopes: row.upstreamScopes,
      upstreamRedirectUri: row.upstreamRedirectUri,
      userInfoUrl: row.userInfoUrl,
      extraAuthParams: row.extraAuthParams,
      providerAccessUrl: row.providerAccessUrl,
      loginHint: row.loginHint,
      forceConfirm: row.forceConfirm,
      allowPrivateUpstream: row.allowPrivateUpstream,
      upstreamCallbackUrl: `${FALLBACK_ISSUER}/api/admin/mcp/oauth-callback`,
      upstreamMode: row.upstreamMode,
      hasAccessToken: Boolean(flags.hasAccessToken),
      hasRefreshToken: Boolean(flags.hasRefreshToken),
      tokenExpiresAt: row.tokenExpiresAt ? row.tokenExpiresAt.toISOString() : null,
      tokenScopes: row.tokenScopes,
      subjectLogin: row.subjectLogin,
      credentialStatus: row.credentialStatus,
      lastErrorCode: row.lastErrorCode,
      lastCheckedAt: row.lastCheckedAt ? row.lastCheckedAt.toISOString() : null,
      lastSyncedAt: row.lastSyncedAt ? row.lastSyncedAt.toISOString() : null,
      defaultScopes: row.defaultScopes || 'mcp:read',
      toolsCount: counts.toolsCount,
      enabledToolsCount: counts.enabledToolsCount,
    }
  }
}

const grantInclude = {
  client: { select: { clientName: true, clientId: true, kind: true } },
  integration: { select: { name: true, slug: true } },
} as const

type GrantRowWithRelations = {
  id: string
  integrationId: string
  scopes: string
  subjectEmail: string
  createdAt: Date
  lastUsedAt: Date | null
  revokedAt: Date | null
  expiresAt: Date | null
  client: { clientName: string; clientId: string; kind: string }
  integration: { name: string; slug: string }
}

function mapGrantRow(row: GrantRowWithRelations): SafeGrantDto {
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

function activeGrantWhere(extra: Prisma.McpOAuthGrantWhereInput = {}): Prisma.McpOAuthGrantWhereInput {
  const now = new Date()
  return {
    ...extra,
    revokedAt: null,
    OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
  }
}

export async function getActiveGrantsForIntegration(integrationId: string): Promise<SafeGrantDto[]> {
  const rows = await prisma.mcpOAuthGrant.findMany({
    where: activeGrantWhere({ integrationId }),
    orderBy: { createdAt: 'desc' },
    take: 100,
    include: grantInclude,
  })
  return rows.map(mapGrantRow)
}

export async function getActiveGrants(): Promise<SafeGrantDto[]> {
  const rows = await prisma.mcpOAuthGrant.findMany({
    where: activeGrantWhere(),
    orderBy: { createdAt: 'desc' },
    take: 100,
    include: grantInclude,
  })
  return rows.map(mapGrantRow)
}

export async function getMcpOverviewData(): Promise<McpOverviewData> {
  const [rows, flagRows, toolRows, clientsRows, activeGrantClientRefs, grants, auditRows, settings] = await Promise.all([
    prisma.mcpIntegration.findMany({ select: integrationPublicSelect, orderBy: { createdAt: 'asc' } }),
    prisma.mcpIntegration.findMany({
      select: { id: true, oauthClientSecretEnc: true, accessTokenEnc: true, refreshTokenEnc: true },
    }),
    prisma.mcpTool.findMany({ select: { integrationId: true, enabled: true } }),
    prisma.mcpOAuthClient.findMany({
      orderBy: { createdAt: 'desc' },
      take: 200,
      select: {
        id: true,
        clientId: true,
        clientName: true,
        kind: true,
        redirectUris: true,
        tokenEndpointAuthMethod: true,
        clientSecretHash: true,
        disabledAt: true,
        createdAt: true,
      },
    }),
    prisma.mcpOAuthGrant.findMany({ where: activeGrantWhere(), select: { clientRefId: true } }),
    getActiveGrants(),
    prisma.mcpAuditEvent.findMany({
      orderBy: { createdAt: 'desc' },
      take: 50,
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
    loadSettingsSafe(),
  ])

  const flagsMap = new Map<string, IntegrationSecretFlags>()
  for (const flagRow of flagRows) {
    flagsMap.set(flagRow.id, {
      hasClientSecret: Boolean(flagRow.oauthClientSecretEnc),
      hasAccessToken: Boolean(flagRow.accessTokenEnc),
      hasRefreshToken: Boolean(flagRow.refreshTokenEnc),
    })
  }

  const countsMap = new Map<string, { toolsCount: number; enabledToolsCount: number }>()
  for (const toolRow of toolRows) {
    const current = countsMap.get(toolRow.integrationId) ?? { toolsCount: 0, enabledToolsCount: 0 }
    current.toolsCount += 1
    if (toolRow.enabled) current.enabledToolsCount += 1
    countsMap.set(toolRow.integrationId, current)
  }

  const clientGrantsMap = new Map<string, number>()
  for (const ref of activeGrantClientRefs) {
    clientGrantsMap.set(ref.clientRefId, (clientGrantsMap.get(ref.clientRefId) ?? 0) + 1)
  }

  const integrations = rows.map((row) =>
    buildIntegrationDtoSafe(
      row,
      flagsMap.get(row.id) ?? {},
      countsMap.get(row.id) ?? { toolsCount: 0, enabledToolsCount: 0 },
    ),
  )

  const clients: SafeClientDto[] = clientsRows.map((row) => ({
    id: row.id,
    clientId: row.clientId,
    clientName: row.clientName,
    kind: row.kind,
    redirectUris: parseStringArray(row.redirectUris),
    tokenEndpointAuthMethod: row.tokenEndpointAuthMethod,
    hasClientSecret: Boolean(row.clientSecretHash),
    disabledAt: row.disabledAt ? row.disabledAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    activeGrantsCount: clientGrantsMap.get(row.id) ?? 0,
  }))

  const audit: SafeAuditEventDto[] = auditRows.map((row) => ({
    id: row.id,
    createdAt: row.createdAt.toISOString(),
    eventType: row.eventType,
    integrationSlug: row.integrationSlug,
    clientId: row.clientId,
    toolName: row.toolName,
    outcome: row.outcome,
    detailCode: row.detailCode,
    durationMs: row.durationMs,
  }))

  return {
    integrations,
    clients,
    grants,
    settings,
    oauthConfig: buildOAuthConfigSafe(settings.dcrEnabled),
    configStatus: loadConfigStatusSafe(),
    audit,
  }
}

export async function getMcpIntegrationDetailData(id: string): Promise<McpIntegrationDetailData | null> {
  const row = await prisma.mcpIntegration.findUnique({
    where: { id },
    select: integrationPublicSelect,
  })
  if (!row) return null

  const [flagRow, toolRows, grants, settings] = await Promise.all([
    prisma.mcpIntegration.findUnique({
      where: { id },
      select: { oauthClientSecretEnc: true, accessTokenEnc: true, refreshTokenEnc: true },
    }),
    prisma.mcpTool.findMany({ where: { integrationId: id }, orderBy: { name: 'asc' } }),
    getActiveGrantsForIntegration(id),
    loadSettingsSafe(),
  ])

  const flags: IntegrationSecretFlags = {
    hasClientSecret: Boolean(flagRow?.oauthClientSecretEnc),
    hasAccessToken: Boolean(flagRow?.accessTokenEnc),
    hasRefreshToken: Boolean(flagRow?.refreshTokenEnc),
  }

  const tools: McpToolDto[] = toolRows.map((tool) => ({
    id: tool.id,
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: parseInputSchema(tool.inputSchemaJson),
    isReadOnly: tool.isReadOnly,
    enabled: tool.enabled,
    customized: tool.customized,
    lastSeenAt: tool.lastSeenAt.toISOString(),
  }))

  const counts = {
    toolsCount: tools.length,
    enabledToolsCount: tools.filter((tool) => tool.enabled).length,
  }

  return {
    integration: buildIntegrationDtoSafe(row, flags, counts),
    tools,
    grants,
    settings,
    oauthConfig: buildOAuthConfigSafe(settings.dcrEnabled),
  }
}
