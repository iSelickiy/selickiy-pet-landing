import { z } from 'zod'
import { prisma } from '@/lib/prisma'

export const MCP_SETTINGS_KEY = 'mcp.oauthSettings'

export class McpConfigError extends Error {
  code = 'MCP_OAUTH_MISCONFIGURED'
  constructor(message: string) {
    super(message)
    this.name = 'McpConfigError'
  }
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])

function stripTrailingSlashes(value: string): string {
  return value.trim().replace(/\/+$/, '')
}

export function validateIssuerUrl(rawValue: string, nodeEnv = process.env.NODE_ENV): string {
  const cleaned = stripTrailingSlashes(rawValue || '')
  if (!cleaned) throw new McpConfigError('Не задан адрес OAuth-сервера (MCP_OAUTH_ISSUER).')
  let url: URL
  try {
    url = new URL(cleaned)
  } catch {
    throw new McpConfigError('Некорректный URL OAuth-сервера.')
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new McpConfigError('URL OAuth-сервера не должен содержать учётные данные, query или fragment.')
  }
  if (url.pathname !== '' && url.pathname !== '/') {
    throw new McpConfigError('Issuer должен быть origin без пути (например https://selickiy.space).')
  }
  if (url.protocol === 'https:') return url.origin
  if (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname) && nodeEnv !== 'production') {
    return url.origin
  }
  throw new McpConfigError('В production issuer должен использовать HTTPS.')
}

export function getCanonicalIssuer(): string {
  const explicit = (process.env.MCP_OAUTH_ISSUER || '').trim()
  if (explicit) return validateIssuerUrl(explicit)
  // Prefer runtime-only server env NEXTAUTH_URL first so build-time NEXT_PUBLIC_* inlining never freezes issuer.
  const fallback = (process.env.NEXTAUTH_URL || process.env.NEXT_PUBLIC_SITE_URL || '').trim()
  if (!fallback) throw new McpConfigError('Задайте NEXTAUTH_URL или NEXT_PUBLIC_SITE_URL.')
  return validateIssuerUrl(fallback)
}

export function getMcpConfigStatus(): { ok: true; issuer: string } | { ok: false; error: string } {
  try {
    return { ok: true, issuer: getCanonicalIssuer() }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Неверная конфигурация OAuth.' }
  }
}

export function getMcpResourceUrl(slug: string): string {
  return `${getCanonicalIssuer()}/mcp/${encodeURIComponent(slug)}`
}

export function getPrmUrl(resourceUrl: string): string {
  const url = new URL(resourceUrl)
  const pathname = url.pathname === '/' ? '' : url.pathname.replace(/\/$/, '')
  return `${url.origin}/.well-known/oauth-protected-resource${pathname}`
}

export function getDefaultPrmUrl(): string {
  return `${getCanonicalIssuer()}/.well-known/oauth-protected-resource`
}

export function getUpstreamCallbackUrl(): string {
  return `${getCanonicalIssuer()}/api/admin/mcp/oauth-callback`
}

// Fields intentionally have NO .default() so .partial() never injects defaults on omitted keys.
const mcpOAuthSettingsFields = {
  accessTokenTtlSeconds: z.number().int().min(60).max(86400),
  refreshTokenTtlDays: z.number().int().min(1).max(180),
  refreshFamilyMaxDays: z.number().int().min(7).max(365),
  codeTtlSeconds: z.number().int().min(60).max(600),
  dcrEnabled: z.boolean(),
  scopeChallengeMode: z.enum(['http403', 'tool_meta']),
  upstreamTimeoutMs: z.number().int().min(5000).max(120000),
  maxDcrClients: z.number().int().min(10).max(5000),
}

export const McpOAuthSettingsSchema = z.object(mcpOAuthSettingsFields)

export type McpOAuthSettings = z.infer<typeof McpOAuthSettingsSchema>
export const mcpSettingsPatchSchema = McpOAuthSettingsSchema.partial()

export function getDefaultMcpOAuthSettings(): McpOAuthSettings {
  return {
    accessTokenTtlSeconds: 3600,
    refreshTokenTtlDays: 30,
    refreshFamilyMaxDays: 90,
    codeTtlSeconds: 300,
    dcrEnabled: true,
    scopeChallengeMode: 'http403',
    upstreamTimeoutMs: 60000,
    maxDcrClients: 500,
  }
}

export async function getMcpOAuthSettings(): Promise<McpOAuthSettings> {
  const row = await prisma.siteSetting.findUnique({ where: { key: MCP_SETTINGS_KEY } })
  if (!row?.value) return getDefaultMcpOAuthSettings()
  try {
    const raw: unknown = JSON.parse(row.value)
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return getDefaultMcpOAuthSettings()
    const merged = { ...getDefaultMcpOAuthSettings(), ...(raw as Record<string, unknown>) }
    const parsed = McpOAuthSettingsSchema.safeParse(merged)
    return parsed.success ? parsed.data : getDefaultMcpOAuthSettings()
  } catch {
    return getDefaultMcpOAuthSettings()
  }
}

export async function saveMcpOAuthSettings(patch: Partial<McpOAuthSettings>): Promise<McpOAuthSettings> {
  const current = await getMcpOAuthSettings()
  const next = McpOAuthSettingsSchema.parse({ ...current, ...patch })
  await prisma.siteSetting.upsert({
    where: { key: MCP_SETTINGS_KEY },
    update: { value: JSON.stringify(next) },
    create: { key: MCP_SETTINGS_KEY, value: JSON.stringify(next) },
  })
  return next
}

export function getMcpOAuthEndpoints(dcrEnabled = true) {
  const issuer = getCanonicalIssuer()
  return {
    issuer,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/oauth/token`,
    revocation_endpoint: `${issuer}/oauth/revoke`,
    ...(dcrEnabled ? { registration_endpoint: `${issuer}/oauth/register` } : {}),
  }
}
