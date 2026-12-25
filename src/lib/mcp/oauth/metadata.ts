import { getCanonicalIssuer, getDefaultMcpOAuthSettings, getMcpOAuthEndpoints, getMcpOAuthSettings, getMcpResourceUrl } from '@/lib/mcp/config'
import { prisma } from '@/lib/prisma'
import { DOWNSTREAM_SCOPES } from '@/lib/mcp/types'

export type WwwAuthenticateOptions = {
  error?: string
  errorDescription?: string
  scope?: string
  resourceMetadataUrl?: string
}

function cleanQuotedParam(value: string, maxLength = 512): string {
  return value
    .replace(/[^\x20-\x7e]/g, '')
    .replace(/["\\]/g, '')
    .slice(0, maxLength)
    .trim()
}

/**
 * Builds a Bearer WWW-Authenticate header using only printable ASCII and never
 * allowing quote, backslash or CR/LF injection inside quoted strings.
 */
export function buildWwwAuthenticate(options: WwwAuthenticateOptions = {}): string {
  const parts: string[] = []

  if (options.error) {
    const error = cleanQuotedParam(options.error, 64)
    if (error && /^[A-Za-z0-9_.-]+$/.test(error)) {
      parts.push(`error="${error}"`)
    }
  }

  if (options.errorDescription) {
    const description = cleanQuotedParam(options.errorDescription, 256)
    if (description) parts.push(`error_description="${description}"`)
  }

  if (options.scope) {
    const scope = cleanQuotedParam(options.scope, 512).replace(/\s+/g, ' ')
    if (scope) parts.push(`scope="${scope}"`)
  }

  if (options.resourceMetadataUrl) {
    const resourceMetadata = cleanQuotedParam(options.resourceMetadataUrl, 1024)
    if (resourceMetadata) parts.push(`resource_metadata="${resourceMetadata}"`)
  }

  return parts.length > 0 ? `Bearer ${parts.join(', ')}` : 'Bearer'
}

export function buildAuthorizationServerMetadata(dcrEnabled = true) {
  const endpoints = getMcpOAuthEndpoints(dcrEnabled)
  return {
    issuer: endpoints.issuer.replace(/\/+$/, ''),
    authorization_endpoint: endpoints.authorization_endpoint,
    token_endpoint: endpoints.token_endpoint,
    revocation_endpoint: endpoints.revocation_endpoint,
    ...(endpoints.registration_endpoint
      ? { registration_endpoint: endpoints.registration_endpoint }
      : {}),
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_basic', 'client_secret_post'],
    revocation_endpoint_auth_methods_supported: ['none', 'client_secret_basic', 'client_secret_post'],
    authorization_response_iss_parameter_supported: true,
    scopes_supported: [...DOWNSTREAM_SCOPES],
  }
}

export async function getAuthorizationServerMetadata() {
  let dcrEnabled = getDefaultMcpOAuthSettings().dcrEnabled
  try {
    const settings = await getMcpOAuthSettings()
    dcrEnabled = settings.dcrEnabled
  } catch {
    // Discovery must remain available with default settings if settings lookup fails.
  }
  return buildAuthorizationServerMetadata(dcrEnabled)
}

export function buildProtectedResourceMetadata(input: {
  resource: string
  resourceName: string
}) {
  return {
    resource: input.resource,
    authorization_servers: [getCanonicalIssuer().replace(/\/+$/, '')],
    scopes_supported: [...DOWNSTREAM_SCOPES],
    bearer_methods_supported: ['header'],
    resource_name: input.resourceName || 'MCP Proxy',
  }
}

type IntegrationMetadataRow = {
  slug: string
  name: string
}

function buildPrmForIntegration(integration: IntegrationMetadataRow) {
  return buildProtectedResourceMetadata({
    resource: getMcpResourceUrl(integration.slug),
    resourceName: integration.name || 'MCP Proxy',
  })
}

export async function getProtectedResourceMetadataForSlug(
  slugSegments?: string[],
): Promise<{ status: number; body: Record<string, unknown> }> {
  if (!slugSegments || slugSegments.length === 0) {
    const enabledFirst = await prisma.mcpIntegration.findFirst({
      where: { enabled: true },
      orderBy: { createdAt: 'asc' },
      select: { slug: true, name: true },
    })
    const integration =
      enabledFirst ??
      (await prisma.mcpIntegration.findFirst({
        orderBy: { createdAt: 'asc' },
        select: { slug: true, name: true },
      }))
    if (integration) {
      return { status: 200, body: buildPrmForIntegration(integration) }
    }
    return {
      status: 200,
      body: buildProtectedResourceMetadata({
        resource: `${getCanonicalIssuer().replace(/\/+$/, '')}/mcp`,
        resourceName: 'MCP Proxy',
      }),
    }
  }

  let lookupSlug: string | null = null
  if (slugSegments.length === 2 && slugSegments[0] === 'mcp' && slugSegments[1]) {
    lookupSlug = slugSegments[1]
  } else if (slugSegments.length === 1 && slugSegments[0] && slugSegments[0] !== 'mcp') {
    lookupSlug = slugSegments[0]
  }

  if (!lookupSlug) {
    return { status: 404, body: { error: 'not_found' } }
  }

  const integration = await prisma.mcpIntegration.findUnique({
    where: { slug: lookupSlug },
    select: { slug: true, name: true },
  })
  if (!integration) {
    return { status: 404, body: { error: 'not_found' } }
  }

  return { status: 200, body: buildPrmForIntegration(integration) }
}
