import { z } from 'zod'
import { safeLogErrorMeta } from '@/lib/mcp/crypto'
import type { GetUpstreamTokenFn, McpIntegrationDto } from '@/lib/mcp/types'
import type {
  CompleteUpstreamManualCodeFn,
  SaveManualUpstreamTokenFn,
  StartUpstreamOAuthAttemptFn,
  SyncIntegrationToolsFn,
} from './deps'
import { AdminServiceError } from './errors'
import { loadIntegrationDto, requireIntegrationDto } from './serializers'

const startSchema = z.object({
  flowMode: z.enum(['callback', 'verification_code']).optional(),
})

export async function startUpstreamOAuth(
  integrationId: string,
  sessionEmail: string,
  input: unknown,
  deps: { startUpstreamOAuthAttempt: StartUpstreamOAuthAttemptFn },
): Promise<{
  ok: true
  authorizeUrl: string
  attemptId: string
  redirectUri: string
  expiresAt: string
}> {
  const parsed = startSchema.parse(input ?? {})
  const flowMode = parsed.flowMode ?? 'callback'
  const result = await deps.startUpstreamOAuthAttempt(integrationId, sessionEmail, { flowMode })
  if (!result.ok) {
    throw new AdminServiceError(400, result.code || 'UPSTREAM_OAUTH_START_FAILED', result.message)
  }
  return {
    ok: true,
    authorizeUrl: result.authorizeUrl,
    attemptId: result.attemptId,
    redirectUri: result.redirectUri,
    expiresAt: result.expiresAt,
  }
}

const completeCodeSchema = z.object({
  code: z.string().trim().min(1).max(4096),
  attemptId: z.string().max(128).nullable().optional(),
  flowMode: z.string().max(32).optional(),
})

export async function completeUpstreamCode(
  integrationId: string,
  sessionEmail: string,
  input: unknown,
  deps: { completeUpstreamManualCode: CompleteUpstreamManualCodeFn },
): Promise<{ ok: true; subjectLogin: string | null; integration: McpIntegrationDto }> {
  const parsed = completeCodeSchema.parse(input ?? {})
  const result = await deps.completeUpstreamManualCode(
    integrationId,
    parsed.attemptId ?? undefined,
    parsed.code,
    sessionEmail,
  )
  if (!result.ok) {
    throw new AdminServiceError(400, result.code || 'UPSTREAM_CODE_FAILED', result.message)
  }
  const integration = await requireIntegrationDto(integrationId)
  return { ok: true, subjectLogin: integration.subjectLogin, integration }
}

const saveTokenSchema = z.object({
  accessToken: z.string().min(1).max(8192),
  refreshToken: z.string().max(2048).optional(),
  skipToolCheck: z.boolean().optional(),
})

export async function saveUpstreamToken(
  integrationId: string,
  sessionEmail: string,
  input: unknown,
  deps: { saveManualUpstreamToken: SaveManualUpstreamTokenFn },
): Promise<{ ok: true; integration: McpIntegrationDto; subjectLogin: string | null }> {
  const parsed = saveTokenSchema.parse(input ?? {})
  const refreshToken =
    typeof parsed.refreshToken === 'string' && parsed.refreshToken.trim() !== ''
      ? parsed.refreshToken.trim()
      : undefined
  const result = await deps.saveManualUpstreamToken(
    integrationId,
    parsed.accessToken,
    sessionEmail,
    { skipToolCheck: parsed.skipToolCheck, refreshToken },
  )
  if (!result.ok) {
    throw new AdminServiceError(400, result.code || 'UPSTREAM_TOKEN_INVALID', result.message)
  }
  const integration = await requireIntegrationDto(integrationId)
  return { ok: true, integration, subjectLogin: result.subjectLogin }
}

export async function refreshUpstreamToken(
  integrationId: string,
  deps: { getValidUpstreamToken: GetUpstreamTokenFn },
): Promise<{ ok: true; tokenExpiresAt: string | null; integration: McpIntegrationDto }> {
  const result = await deps.getValidUpstreamToken(integrationId, { forceRefresh: true })
  if (!result.ok) {
    throw new AdminServiceError(400, result.code || 'UPSTREAM_REFRESH_FAILED', result.message)
  }
  const integration = await requireIntegrationDto(integrationId)
  return { ok: true, tokenExpiresAt: integration.tokenExpiresAt, integration }
}

export async function checkUpstream(
  integrationId: string,
  deps: {
    getValidUpstreamToken: GetUpstreamTokenFn
    syncIntegrationTools: SyncIntegrationToolsFn
  },
): Promise<{
  integration: McpIntegrationDto
  sync: { ok: boolean; message?: string; total?: number; enabled?: number }
}> {
  const existing = await loadIntegrationDto(integrationId)
  if (!existing) throw new AdminServiceError(404, 'NOT_FOUND', 'Интеграция не найдена')

  let sync: { ok: boolean; message?: string; total?: number; enabled?: number }
  try {
    const tokenResult = await deps.getValidUpstreamToken(integrationId)
    if (!tokenResult.ok) {
      sync = { ok: false, message: tokenResult.message }
    } else {
      const syncResult = await deps.syncIntegrationTools(
        integrationId,
        deps.getValidUpstreamToken,
      )
      sync = syncResult.ok
        ? { ok: true, total: syncResult.total, enabled: syncResult.enabled }
        : { ok: false, message: syncResult.message }
    }
  } catch (error) {
    console.error('mcp.admin.check_failed', safeLogErrorMeta(error))
    sync = { ok: false, message: 'Не удалось завершить проверку внешнего сервиса из-за внутренней ошибки.' }
  }

  const integration = (await loadIntegrationDto(integrationId)) ?? existing
  return { integration, sync }
}
