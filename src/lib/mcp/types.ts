import type { Prisma } from '@/generated/prisma/client'

export const DOWNSTREAM_SCOPES = ['mcp:read', 'mcp:write'] as const
export type DownstreamScope = (typeof DOWNSTREAM_SCOPES)[number]

export const UPSTREAM_AUTH_SCHEMES = ['OAuth', 'Bearer', 'None'] as const
export type UpstreamAuthScheme = (typeof UPSTREAM_AUTH_SCHEMES)[number]

export type McpIntegrationDto = {
  id: string
  slug: string
  name: string
  description: string
  enabled: boolean
  mcpUrl: string
  resourceMetadataUrl: string
  upstreamUrl: string
  upstreamAuthScheme: UpstreamAuthScheme
  oauthClientId: string
  hasClientSecret: boolean
  authorizeUrl: string
  tokenUrl: string
  upstreamScopes: string
  upstreamRedirectUri: string
  userInfoUrl: string
  extraAuthParams: string
  providerAccessUrl: string
  loginHint: string
  forceConfirm: boolean
  allowPrivateUpstream: boolean
  upstreamCallbackUrl: string
  upstreamMode: string | null
  hasAccessToken: boolean
  hasRefreshToken: boolean
  tokenExpiresAt: string | null
  tokenScopes: string
  subjectLogin: string | null
  credentialStatus: string
  lastErrorCode: string | null
  lastCheckedAt: string | null
  lastSyncedAt: string | null
  defaultScopes: string
  toolsCount?: number
  enabledToolsCount?: number
}

export type McpToolDto = {
  id: string
  name: string
  title: string | null
  description: string
  inputSchema: Record<string, unknown>
  isReadOnly: boolean
  enabled: boolean
  customized: boolean
  lastSeenAt: string
}

export type ProxyTokenContext = {
  tokenId: string
  clientRefId: string
  clientId: string
  clientName: string
  grantId: string
  scopes: string[]
  resource: string
  expiresAt: Date
}

export type VerifyClientTokenFn = (
  integration: { id: string; slug: string; enabled: boolean },
  rawToken: string,
) => Promise<ProxyTokenContext | null>

export type GetUpstreamTokenFn = (
  integrationId: string,
  options?: { forceRefresh?: boolean },
) => Promise<UpstreamTokenResult>

export type UpstreamTokenResult =
  | { ok: true; accessToken: string }
  | { ok: false; status: 'disconnected' | 'reauth_required' | 'refresh_failed'; code: string; message: string }

export type ToolTestCallResult =
  | { ok: true; result: unknown; durationMs: number }
  | { ok: false; error: string; durationMs: number; kind: 'tool_error' | 'upstream_auth' | 'rate_limit' | 'network' }

// Strictly non-secret fields: safe for server pages and admin JSON responses.
export const integrationPublicSelect = {
  id: true,
  slug: true,
  name: true,
  description: true,
  enabled: true,
  upstreamUrl: true,
  upstreamAuthScheme: true,
  oauthClientId: true,
  authorizeUrl: true,
  tokenUrl: true,
  upstreamScopes: true,
  upstreamRedirectUri: true,
  userInfoUrl: true,
  extraAuthParams: true,
  providerAccessUrl: true,
  loginHint: true,
  forceConfirm: true,
  allowPrivateUpstream: true,
  upstreamMode: true,
  tokenExpiresAt: true,
  tokenScopes: true,
  subjectLogin: true,
  credentialStatus: true,
  lastErrorCode: true,
  lastCheckedAt: true,
  lastSyncedAt: true,
  defaultScopes: true,
} satisfies Prisma.McpIntegrationSelect

export type IntegrationPublicRow = Prisma.McpIntegrationGetPayload<{
  select: typeof integrationPublicSelect
}>
