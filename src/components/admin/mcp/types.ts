import type { McpOAuthSettings } from '@/lib/mcp/config'
import type { McpIntegrationDto, McpToolDto } from '@/lib/mcp/types'

export type SafeClientDto = {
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

export type SafeGrantDto = {
  id: string
  clientName: string
  clientId: string
  clientKind?: string
  integrationId: string
  integrationName: string
  scopes: string[]
  subjectEmail: string
  createdAt: string
  lastUsedAt: string | null
  revokedAt: string | null
  expiresAt: string | null
}

export type SafeAuditEventDto = {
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

export type PublicOAuthConfig = {
  issuer: string
  authorizationUrl: string
  tokenUrl: string
  registrationUrl: string
  revocationUrl: string
}

export type McpConfigStatusInfo = {
  ok: boolean
  issuer?: string
  error?: string
}

export type McpOverviewData = {
  integrations: McpIntegrationDto[]
  clients: SafeClientDto[]
  grants: SafeGrantDto[]
  settings: McpOAuthSettings
  oauthConfig: PublicOAuthConfig
  configStatus: McpConfigStatusInfo
  audit: SafeAuditEventDto[]
}

export type McpIntegrationDetailData = {
  integration: McpIntegrationDto
  tools: McpToolDto[]
  grants: SafeGrantDto[]
  settings: McpOAuthSettings
  oauthConfig: PublicOAuthConfig
}

export type SelfCheckResult = {
  ok: boolean
  checks: Array<{ name: string; ok: boolean; detail: string }>
}

export type OneTimeSecretInfo = {
  title: string
  clientId: string
  clientSecret: string | null
  note?: string
}

export type ToolFieldInfo = {
  name: string
  type: string
  required: boolean
  description?: string
}

export type BadgeTone = 'emerald' | 'amber' | 'red' | 'slate' | 'blue'
