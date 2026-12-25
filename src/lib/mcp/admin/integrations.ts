import { randomBytes } from 'node:crypto'
import slugify from 'slugify'
import { z } from 'zod'
import type { Prisma } from '@/generated/prisma/client'
import { prisma } from '@/lib/prisma'
import { recordAuditEvent } from '@/lib/mcp/audit'
import { encryptSecret, SecretsKeyMissingError } from '@/lib/mcp/crypto'
import { resolveUniqueSlug } from '@/lib/slugs'
import type { McpIntegrationDto, McpToolDto } from '@/lib/mcp/types'
import { AdminServiceError } from './errors'
import {
  activeGrantsFilter,
  loadIntegrationDto,
  listGrantsDto,
  requireIntegrationDto,
  toToolDto,
  type GrantDto,
} from './serializers'
import {
  SLUG_REGEX,
  assertIntegrationUpstreamUrl,
  assertOAuthEndpointUrl,
  normalizeDefaultScopes,
  validateExtraAuthParamsValue,
  validateProviderAccessUrlValue,
  validateUpstreamRedirectUriValue,
  validateUserInfoUrlValue,
} from './validation'

function cleanDisplayName(raw: string, field: string, maxLen: number): string {
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim()
  if (cleaned.length < 1 || cleaned.length > maxLen) {
    const message = `Название должно быть от 1 до ${maxLen} символов`
    throw new AdminServiceError(400, 'VALIDATION_ERROR', message, { [field]: message })
  }
  return cleaned
}

function cleanSlugCandidate(raw: string): string {
  return raw
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .slice(0, 50)
    .replace(/-+$/, '')
}

function makeBaseSlugFromName(name: string): string {
  const transliterated = cleanSlugCandidate(
    slugify(name, { lower: true, strict: true, trim: true, locale: 'ru' }),
  )
  return transliterated || `mcp-${randomBytes(4).toString('hex')}`
}

async function isSlugTaken(slug: string): Promise<boolean> {
  const row = await prisma.mcpIntegration.findUnique({
    where: { slug },
    select: { id: true },
  })
  return Boolean(row)
}

async function assertExplicitSlugFree(slug: string): Promise<void> {
  if (!SLUG_REGEX.test(slug)) {
    const message =
      'Slug должен начинаться с латинской буквы или цифры и содержать только a-z, 0-9 и дефис (до 63 символов)'
    throw new AdminServiceError(400, 'VALIDATION_ERROR', message, { slug: message })
  }
  if (await isSlugTaken(slug)) {
    throw new AdminServiceError(409, 'CONFLICT', 'Интеграция с таким адресом (slug) уже существует', {
      slug: 'Этот slug уже занят',
    })
  }
}

function isUniqueViolation(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === 'object' &&
      'code' in error &&
      (error as { code?: unknown }).code === 'P2002',
  )
}

async function validateOAuthUrlField(raw: string, field: 'authorizeUrl' | 'tokenUrl'): Promise<string> {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  try {
    await assertOAuthEndpointUrl(trimmed)
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Некорректный URL'
    throw new AdminServiceError(400, 'VALIDATION_ERROR', message, { [field]: message })
  }
  return trimmed
}

async function validateUpstreamUrlField(raw: string, allowPrivate: boolean): Promise<string> {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 2048) {
    const message = 'Укажите корректный URL внешнего MCP-сервера'
    throw new AdminServiceError(400, 'VALIDATION_ERROR', message, { upstreamUrl: message })
  }
  try {
    await assertIntegrationUpstreamUrl(trimmed, allowPrivate)
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Адрес заблокирован политикой безопасности'
    throw new AdminServiceError(400, 'VALIDATION_ERROR', message, { upstreamUrl: message })
  }
  return trimmed
}

function encryptClientSecret(plaintext: string): string {
  try {
    return encryptSecret(plaintext)
  } catch (error) {
    if (error instanceof SecretsKeyMissingError) {
      throw new AdminServiceError(400, 'MCP_SECRETS_NOT_CONFIGURED', error.message)
    }
    throw error
  }
}

export const createIntegrationSchema = z.object({
  name: z.string().max(200).optional(),
  slug: z.string().max(120).optional(),
  description: z.string().max(300).optional(),
  enabled: z.boolean().optional(),
  upstreamUrl: z.string().max(2048).optional(),
  upstreamAuthScheme: z.enum(['OAuth', 'Bearer', 'None']).optional(),
  oauthClientId: z.string().max(500).optional(),
  oauthClientSecret: z.string().max(8192).optional(),
  authorizeUrl: z.string().max(1000).optional(),
  tokenUrl: z.string().max(1000).optional(),
  upstreamScopes: z.string().max(1000).optional(),
  upstreamRedirectUri: z.string().max(2048).optional(),
  userInfoUrl: z.string().max(2048).optional(),
  extraAuthParams: z.string().max(2000).optional(),
  providerAccessUrl: z.string().max(1000).optional(),
  loginHint: z.string().max(200).optional(),
  forceConfirm: z.boolean().optional(),
  allowPrivateUpstream: z.boolean().optional(),
  defaultScopes: z.string().max(500).optional(),
})

export async function createIntegration(
  input: unknown,
): Promise<{ integration: McpIntegrationDto }> {
  const parsed = createIntegrationSchema.parse(input ?? {})
  const name = cleanDisplayName(parsed.name ?? '', 'name', 80)
  const allowPrivateUpstream = parsed.allowPrivateUpstream ?? false
  const upstreamUrl = await validateUpstreamUrlField(parsed.upstreamUrl ?? '', allowPrivateUpstream)
  const authorizeUrl =
    parsed.authorizeUrl !== undefined
      ? await validateOAuthUrlField(parsed.authorizeUrl, 'authorizeUrl')
      : ''
  const tokenUrl =
    parsed.tokenUrl !== undefined ? await validateOAuthUrlField(parsed.tokenUrl, 'tokenUrl') : ''
  const userInfoUrl = await validateUserInfoUrlValue(parsed.userInfoUrl ?? '', allowPrivateUpstream)
  const upstreamRedirectUri = validateUpstreamRedirectUriValue(parsed.upstreamRedirectUri ?? '')
  const providerAccessUrl = validateProviderAccessUrlValue(parsed.providerAccessUrl ?? '')
  const extraAuthParams = validateExtraAuthParamsValue(parsed.extraAuthParams ?? '')

  const explicitSlug = parsed.slug?.trim() || ''
  let slug: string
  if (explicitSlug) {
    await assertExplicitSlugFree(explicitSlug)
    slug = explicitSlug
  } else {
    slug = await resolveUniqueSlug(makeBaseSlugFromName(name), isSlugTaken, 'mcp-integration')
  }

  const oauthClientSecretEnc =
    typeof parsed.oauthClientSecret === 'string' && parsed.oauthClientSecret.trim() !== ''
      ? encryptClientSecret(parsed.oauthClientSecret.trim())
      : null

  const data: Prisma.McpIntegrationCreateInput = {
    name,
    slug,
    description: parsed.description ?? '',
    enabled: parsed.enabled ?? false,
    upstreamUrl,
    upstreamAuthScheme: parsed.upstreamAuthScheme ?? 'Bearer',
    oauthClientId: parsed.oauthClientId?.trim() ?? '',
    oauthClientSecretEnc,
    authorizeUrl,
    tokenUrl,
    upstreamScopes: parsed.upstreamScopes?.trim() ?? '',
    upstreamRedirectUri,
    userInfoUrl,
    extraAuthParams,
    providerAccessUrl,
    loginHint: parsed.loginHint?.trim() ?? '',
    forceConfirm: parsed.forceConfirm ?? false,
    allowPrivateUpstream,
    defaultScopes:
      parsed.defaultScopes !== undefined ? normalizeDefaultScopes(parsed.defaultScopes) : 'mcp:read',
  }

  let createdId: string
  try {
    const row = await prisma.mcpIntegration.create({ data })
    createdId = row.id
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new AdminServiceError(409, 'CONFLICT', 'Интеграция с таким адресом (slug) уже существует', {
        slug: 'Этот slug уже занят',
      })
    }
    throw error
  }

  await recordAuditEvent({
    eventType: 'integration_created',
    outcome: 'ok',
    integrationId: createdId,
    integrationSlug: data.slug,
  })

  return { integration: await requireIntegrationDto(createdId) }
}

export async function getIntegrationDetails(id: string): Promise<{
  integration: McpIntegrationDto
  tools: McpToolDto[]
  grants: GrantDto[]
}> {
  const integration = await loadIntegrationDto(id)
  if (!integration) throw new AdminServiceError(404, 'NOT_FOUND', 'Интеграция не найдена')
  const [toolRows, grants] = await Promise.all([
    prisma.mcpTool.findMany({ where: { integrationId: id }, orderBy: { name: 'asc' } }),
    listGrantsDto(activeGrantsFilter({ integrationId: id }), 100),
  ])
  return { integration, tools: toolRows.map(toToolDto), grants }
}

export const updateIntegrationSchema = z.object({
  name: z.string().max(200).optional(),
  description: z.string().max(300).optional(),
  enabled: z.boolean().optional(),
  upstreamUrl: z.string().max(2048).optional(),
  upstreamAuthScheme: z.enum(['OAuth', 'Bearer', 'None']).optional(),
  oauthClientId: z.string().max(500).optional(),
  oauthClientSecret: z.string().max(8192).optional(),
  clearClientSecret: z.boolean().optional(),
  authorizeUrl: z.string().max(1000).optional(),
  tokenUrl: z.string().max(1000).optional(),
  upstreamScopes: z.string().max(1000).optional(),
  upstreamRedirectUri: z.string().max(2048).optional(),
  userInfoUrl: z.string().max(2048).optional(),
  extraAuthParams: z.string().max(2000).optional(),
  providerAccessUrl: z.string().max(1000).optional(),
  loginHint: z.string().max(200).optional(),
  forceConfirm: z.boolean().optional(),
  allowPrivateUpstream: z.boolean().optional(),
  defaultScopes: z.string().max(500).optional(),
})

export async function updateIntegration(
  id: string,
  input: unknown,
): Promise<{ integration: McpIntegrationDto }> {
  const parsed = updateIntegrationSchema.parse(input ?? {})
  const existing = await prisma.mcpIntegration.findUnique({ where: { id } })
  if (!existing) throw new AdminServiceError(404, 'NOT_FOUND', 'Интеграция не найдена')

  const data: Prisma.McpIntegrationUpdateInput = {}
  const finalAllowPrivate =
    parsed.allowPrivateUpstream !== undefined
      ? parsed.allowPrivateUpstream
      : existing.allowPrivateUpstream

  if (parsed.name !== undefined) {
    data.name = cleanDisplayName(parsed.name, 'name', 80)
  }
  if (parsed.description !== undefined) {
    data.description = parsed.description
  }
  if (parsed.enabled !== undefined) {
    data.enabled = parsed.enabled
  }
  if (parsed.upstreamUrl !== undefined || parsed.allowPrivateUpstream !== undefined) {
    const finalUrl = parsed.upstreamUrl !== undefined ? parsed.upstreamUrl : existing.upstreamUrl
    const checkedUrl = await validateUpstreamUrlField(finalUrl, finalAllowPrivate)
    data.upstreamUrl = checkedUrl
    data.allowPrivateUpstream = finalAllowPrivate
  }
  if (parsed.upstreamAuthScheme !== undefined) {
    data.upstreamAuthScheme = parsed.upstreamAuthScheme
  }
  if (parsed.oauthClientId !== undefined) {
    data.oauthClientId = parsed.oauthClientId.trim()
  }

  if (parsed.clearClientSecret === true) {
    data.oauthClientSecretEnc = null
  } else if (
    typeof parsed.oauthClientSecret === 'string' &&
    parsed.oauthClientSecret.trim() !== ''
  ) {
    data.oauthClientSecretEnc = encryptClientSecret(parsed.oauthClientSecret.trim())
  }

  if (parsed.authorizeUrl !== undefined) {
    data.authorizeUrl = await validateOAuthUrlField(parsed.authorizeUrl, 'authorizeUrl')
  }
  if (parsed.tokenUrl !== undefined) {
    data.tokenUrl = await validateOAuthUrlField(parsed.tokenUrl, 'tokenUrl')
  }
  if (parsed.upstreamScopes !== undefined) {
    data.upstreamScopes = parsed.upstreamScopes.trim()
  }
  if (parsed.upstreamRedirectUri !== undefined) {
    data.upstreamRedirectUri = validateUpstreamRedirectUriValue(parsed.upstreamRedirectUri)
  }
  if (parsed.userInfoUrl !== undefined) {
    data.userInfoUrl = await validateUserInfoUrlValue(parsed.userInfoUrl, finalAllowPrivate)
  } else if (parsed.allowPrivateUpstream !== undefined && existing.userInfoUrl) {
    // Tightening allowPrivateUpstream must not leave a private userInfoUrl that receives tokens.
    await validateUserInfoUrlValue(existing.userInfoUrl, finalAllowPrivate)
  }
  if (parsed.providerAccessUrl !== undefined) {
    data.providerAccessUrl = validateProviderAccessUrlValue(parsed.providerAccessUrl)
  }
  if (parsed.extraAuthParams !== undefined) {
    data.extraAuthParams = validateExtraAuthParamsValue(parsed.extraAuthParams)
  }
  if (parsed.loginHint !== undefined) {
    data.loginHint = parsed.loginHint.trim()
  }
  if (parsed.forceConfirm !== undefined) {
    data.forceConfirm = parsed.forceConfirm
  }
  if (parsed.defaultScopes !== undefined) {
    data.defaultScopes = normalizeDefaultScopes(parsed.defaultScopes)
  }

  await prisma.mcpIntegration.update({ where: { id }, data })
  return { integration: await requireIntegrationDto(id) }
}

export async function deleteIntegration(id: string): Promise<{ ok: true }> {
  const existing = await prisma.mcpIntegration.findUnique({
    where: { id },
    select: { id: true, slug: true },
  })
  if (!existing) throw new AdminServiceError(404, 'NOT_FOUND', 'Интеграция не найдена')

  await prisma.mcpIntegration.delete({ where: { id } })
  await recordAuditEvent({
    eventType: 'integration_deleted',
    outcome: 'ok',
    integrationId: existing.id,
    integrationSlug: existing.slug,
  })
  return { ok: true }
}

async function listIntegrationToolsDto(integrationId: string): Promise<McpToolDto[]> {
  const rows = await prisma.mcpTool.findMany({
    where: { integrationId },
    orderBy: { name: 'asc' },
  })
  return rows.map(toToolDto)
}

const updateToolsSchema = z.object({
  updates: z
    .array(
      z.object({
        id: z.string().min(1).max(64),
        enabled: z.boolean().optional(),
        isReadOnly: z.boolean().optional(),
      }),
    )
    .max(500),
})

export async function updateIntegrationTools(
  id: string,
  input: unknown,
): Promise<{ tools: McpToolDto[] }> {
  const parsed = updateToolsSchema.parse(input ?? {})
  const integration = await prisma.mcpIntegration.findUnique({
    where: { id },
    select: { id: true },
  })
  if (!integration) throw new AdminServiceError(404, 'NOT_FOUND', 'Интеграция не найдена')

  if (parsed.updates.length > 0) {
    const existingTools = await prisma.mcpTool.findMany({
      where: { integrationId: id },
      select: { id: true },
    })
    const existingIds = new Set(existingTools.map((tool) => tool.id))
    const allBelong = parsed.updates.every((item) => existingIds.has(item.id))
    if (!allBelong) {
      throw new AdminServiceError(
        400,
        'VALIDATION_ERROR',
        'Список изменений содержит инструменты другой интеграции или несуществующие ручки',
        { updates: 'Все id должны принадлежать инструментам этой интеграции' },
      )
    }

    await prisma.$transaction(async (tx) => {
      for (const item of parsed.updates) {
        const data: Prisma.McpToolUpdateInput = { customized: true }
        if (item.enabled !== undefined) data.enabled = item.enabled
        if (item.isReadOnly !== undefined) data.isReadOnly = item.isReadOnly
        await tx.mcpTool.update({ where: { id: item.id }, data })
      }
    })
  }

  return { tools: await listIntegrationToolsDto(id) }
}

export async function disconnectUpstream(id: string): Promise<{ integration: McpIntegrationDto }> {
  const existing = await prisma.mcpIntegration.findUnique({
    where: { id },
    select: { id: true, slug: true },
  })
  if (!existing) throw new AdminServiceError(404, 'NOT_FOUND', 'Интеграция не найдена')

  await prisma.mcpIntegration.update({
    where: { id },
    data: {
      accessTokenEnc: null,
      refreshTokenEnc: null,
      tokenExpiresAt: null,
      tokenScopes: '',
      subjectLogin: null,
      subjectId: null,
      upstreamMode: null,
      credentialStatus: 'disconnected',
      lastErrorCode: null,
      credentialsVersion: { increment: 1 },
    },
  })

  await recordAuditEvent({
    eventType: 'upstream_disconnected',
    outcome: 'ok',
    integrationId: id,
    integrationSlug: existing.slug,
  })

  return { integration: await requireIntegrationDto(id) }
}
