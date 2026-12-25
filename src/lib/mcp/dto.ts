import { getMcpOAuthEndpoints, getMcpResourceUrl, getPrmUrl, getUpstreamCallbackUrl } from './config'
import type { IntegrationPublicRow, McpIntegrationDto, UpstreamAuthScheme } from './types'

export type IntegrationSecretFlags = {
  hasClientSecret: boolean
  hasAccessToken: boolean
  hasRefreshToken: boolean
}

export function toIntegrationDto(
  row: IntegrationPublicRow,
  flags: Partial<IntegrationSecretFlags> = {},
  counts?: { toolsCount?: number; enabledToolsCount?: number },
): McpIntegrationDto {
  const mcpUrl = getMcpResourceUrl(row.slug)
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: row.description,
    enabled: row.enabled,
    mcpUrl,
    resourceMetadataUrl: getPrmUrl(mcpUrl),
    upstreamUrl: row.upstreamUrl,
    upstreamAuthScheme: (['OAuth', 'Bearer', 'None'].includes(row.upstreamAuthScheme)
      ? row.upstreamAuthScheme
      : 'Bearer') as UpstreamAuthScheme,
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
    upstreamCallbackUrl: getUpstreamCallbackUrl(),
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
    ...(counts?.toolsCount !== undefined ? { toolsCount: counts.toolsCount } : {}),
    ...(counts?.enabledToolsCount !== undefined ? { enabledToolsCount: counts.enabledToolsCount } : {}),
  }
}

export function getPublicOAuthServerConfig(dcrEnabled: boolean) {
  const endpoints = getMcpOAuthEndpoints(dcrEnabled)
  return {
    issuer: endpoints.issuer,
    authorizationUrl: endpoints.authorization_endpoint,
    tokenUrl: endpoints.token_endpoint,
    registrationUrl: endpoints.registration_endpoint ?? '',
    revocationUrl: endpoints.revocation_endpoint,
  }
}
