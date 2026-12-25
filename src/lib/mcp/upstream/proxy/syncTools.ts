import type { Tool } from '@modelcontextprotocol/sdk/types.js'
import { prisma } from '@/lib/prisma'
import { redactSecrets, safeLogErrorMeta } from '@/lib/mcp/crypto'
import { recordAuditEvent } from '@/lib/mcp/audit'
import type { GetUpstreamTokenFn } from '@/lib/mcp/types'
import { listAllTools, withUpstreamClient } from './bridge'
import { IncompleteToolsListError, UpstreamAuthError, UpstreamRateLimitError } from './errors'
import {
  isValidToolName,
  normalizeInputSchema,
  parseJsonObject,
  resolveSyncPolicy,
  serializeInputSchema,
  serializeToolDefinition,
} from './toolFormat'

export type SyncIntegrationToolsResult =
  | { ok: true; total: number; enabled: number }
  | { ok: false; code: string; message: string }

const EMPTY_TOOLS_MESSAGE =
  'Внешний сервис вернул 0 инструментов. Список ручек и настройки не изменены — проверьте права токена и сервис.'
const INCOMPLETE_TOOLS_MESSAGE =
  'Внешний сервис вернул неполный список инструментов (пагинация оборвана или зациклена). Список ручек и настройки не изменены.'
const SYNC_AUTH_FAILED_MESSAGE =
  'Внешний сервис отклонил токен (401) даже после попытки обновления. Переподключите токен в админке.'

type NormalizedToolItem = {
  name: string
  title: string | null
  description: string
  inputSchemaJson: string
  definitionJson: string
  isReadOnly: boolean
  defaultEnabled: boolean
}

export async function syncIntegrationTools(
  integrationId: string,
  getUpstreamToken: GetUpstreamTokenFn,
): Promise<SyncIntegrationToolsResult> {
  const startedAt = Date.now()
  let accessToken: string | null = null
  let integrationSlug: string | null = null
  let initialVersion: number | null = null

  try {
    const integration = await prisma.mcpIntegration.findUnique({ where: { id: integrationId } })
    if (!integration) {
      return { ok: false, code: 'INTEGRATION_NOT_FOUND', message: 'Интеграция не найдена.' }
    }
    integrationSlug = integration.slug
    initialVersion = integration.credentialsVersion

    const loadTools = (token: string | null): Promise<Tool[]> =>
      withUpstreamClient(integration, token, (client) => listAllTools(client))

    let fetchedTools: Tool[]

    if (integration.upstreamAuthScheme === 'None') {
      fetchedTools = await loadTools(null)
    } else {
      const firstToken = await getUpstreamToken(integration.id)
      if (!firstToken.ok) {
        await recordAuditEvent({
          integrationId: integration.id,
          integrationSlug: integration.slug,
          eventType: 'upstream_sync_failed',
          outcome: 'error',
          detailCode: firstToken.code,
          durationMs: Date.now() - startedAt,
        })
        return { ok: false, code: firstToken.code, message: firstToken.message }
      }
      accessToken = firstToken.accessToken

      try {
        fetchedTools = await loadTools(accessToken)
      } catch (firstError) {
        // Only upstream 401 triggers at most ONE forced refresh + retry. Network/timeout errors are never retried.
        if (!(firstError instanceof UpstreamAuthError)) throw firstError

        let refreshed: Awaited<ReturnType<GetUpstreamTokenFn>>
        try {
          refreshed = await getUpstreamToken(integration.id, { forceRefresh: true })
        } catch (refreshError) {
          console.error('mcp.sync_tools.refresh_error', safeLogErrorMeta(refreshError))
          throw new UpstreamAuthError()
        }
        if (!refreshed.ok) {
          throw new UpstreamAuthError()
        }
        accessToken = refreshed.accessToken
        fetchedTools = await loadTools(accessToken)
      }
    }

    // Never wipe existing tools/settings on an empty or unusable upstream answer.
    if (fetchedTools.length === 0) {
      await recordAuditEvent({
        integrationId: integration.id,
        integrationSlug: integration.slug,
        eventType: 'upstream_sync_failed',
        outcome: 'error',
        detailCode: 'UPSTREAM_EMPTY_TOOLS',
        durationMs: Date.now() - startedAt,
      })
      return { ok: false, code: 'UPSTREAM_EMPTY_TOOLS', message: EMPTY_TOOLS_MESSAGE }
    }

    const byName = new Map<string, NormalizedToolItem>()
    for (const tool of fetchedTools) {
      if (!isValidToolName(tool.name)) continue
      const name = tool.name
      const rawTitle =
        typeof tool.title === 'string'
          ? tool.title
          : tool.annotations && typeof tool.annotations.title === 'string'
            ? tool.annotations.title
            : ''
      const title = rawTitle.slice(0, 200) || null
      const description = typeof tool.description === 'string' ? tool.description.slice(0, 2000) : ''
      const inputSchema = normalizeInputSchema(tool.inputSchema)
      const inputSchemaJson = serializeInputSchema(inputSchema)
      const schemaForDefinition = parseJsonObject(inputSchemaJson) ?? inputSchema
      const annotations = tool.annotations ?? {}
      const definitionJson = serializeToolDefinition({
        name,
        title,
        description,
        inputSchema: schemaForDefinition,
        annotations,
        meta: tool._meta,
      })
      const policy = resolveSyncPolicy({ name, annotations: tool.annotations })
      byName.set(name, {
        name,
        title,
        description,
        inputSchemaJson,
        definitionJson,
        isReadOnly: policy.isReadOnly,
        defaultEnabled: policy.defaultEnabled,
      })
    }

    const items = Array.from(byName.values())
    const fetchedNames = items.map((item) => item.name)
    if (fetchedNames.length === 0) {
      await recordAuditEvent({
        integrationId: integration.id,
        integrationSlug: integration.slug,
        eventType: 'upstream_sync_failed',
        outcome: 'error',
        detailCode: 'UPSTREAM_EMPTY_TOOLS',
        durationMs: Date.now() - startedAt,
      })
      return { ok: false, code: 'UPSTREAM_EMPTY_TOOLS', message: EMPTY_TOOLS_MESSAGE }
    }

    const now = new Date()

    await prisma.$transaction(async (tx) => {
      const existingRows = await tx.mcpTool.findMany({ where: { integrationId: integration.id } })
      const existingByName = new Map(existingRows.map((row) => [row.name, row]))

      for (const item of items) {
        const existing = existingByName.get(item.name)
        const sharedFields = {
          title: item.title,
          description: item.description,
          inputSchemaJson: item.inputSchemaJson,
          definitionJson: item.definitionJson,
          lastSeenAt: now,
        }

        // Sync policy for existing rows:
        // - `enabled` is NEVER changed by sync on an existing row (owner's toggles never reset);
        // - `isReadOnly` is refreshed from the universal policy only when `customized === false`;
        // - `customized === true` rows also keep their `isReadOnly` chosen by the owner.
        const updateData =
          existing && existing.customized === true
            ? sharedFields
            : { ...sharedFields, isReadOnly: item.isReadOnly }

        await tx.mcpTool.upsert({
          where: { integrationId_name: { integrationId: integration.id, name: item.name } },
          create: {
            integrationId: integration.id,
            name: item.name,
            ...sharedFields,
            isReadOnly: item.isReadOnly,
            enabled: item.defaultEnabled,
            customized: false,
          },
          update: updateData,
        })
      }

      // Only reached after a complete, non-empty upstream tools/list.
      await tx.mcpTool.deleteMany({
        where: { integrationId: integration.id, name: { notIn: fetchedNames } },
      })

      await tx.mcpIntegration.update({
        where: { id: integration.id },
        data: {
          lastSyncedAt: now,
          lastCheckedAt: now,
          credentialStatus: 'active',
          lastErrorCode: null,
        },
      })
    })

    const enabledCount = await prisma.mcpTool.count({
      where: { integrationId: integration.id, enabled: true },
    })

    await recordAuditEvent({
      integrationId: integration.id,
      integrationSlug: integration.slug,
      eventType: 'upstream_synced',
      outcome: 'ok',
      durationMs: Date.now() - startedAt,
    })

    return { ok: true, total: fetchedTools.length, enabled: enabledCount }
  } catch (error) {
    const durationMs = Date.now() - startedAt

    if (error instanceof IncompleteToolsListError) {
      await recordAuditEvent({
        integrationId,
        integrationSlug,
        eventType: 'upstream_sync_failed',
        outcome: 'error',
        detailCode: 'INCOMPLETE_TOOLS_LIST',
        durationMs,
      })
      return { ok: false, code: 'INCOMPLETE_TOOLS_LIST', message: INCOMPLETE_TOOLS_MESSAGE }
    }

    if (error instanceof UpstreamAuthError) {
      if (initialVersion !== null) {
        try {
          // Conditional on credentialsVersion: never overwrite a parallel successful token refresh.
          await prisma.mcpIntegration.updateMany({
            where: { id: integrationId, credentialsVersion: initialVersion },
            data: { credentialStatus: 'reauth_required', lastCheckedAt: new Date() },
          })
        } catch (updateError) {
          console.error('mcp.sync_tools.reauth_status_error', safeLogErrorMeta(updateError))
        }
      }
      await recordAuditEvent({
        integrationId,
        integrationSlug,
        eventType: 'upstream_sync_failed',
        outcome: 'error',
        detailCode: 'UPSTREAM_AUTH_FAILED',
        durationMs,
      })
      return {
        ok: false,
        code: 'UPSTREAM_AUTH_FAILED',
        message: SYNC_AUTH_FAILED_MESSAGE,
      }
    }

    if (error instanceof UpstreamRateLimitError) {
      await recordAuditEvent({
        integrationId,
        integrationSlug,
        eventType: 'upstream_sync_failed',
        outcome: 'error',
        detailCode: 'UPSTREAM_RATE_LIMIT',
        durationMs,
      })
      return {
        ok: false,
        code: 'UPSTREAM_RATE_LIMIT',
        message: 'Внешний сервис временно ограничивает частоту запросов. Повторите попытку позже.',
      }
    }

    console.error('mcp.sync_tools.error', safeLogErrorMeta(error))
    await recordAuditEvent({
      integrationId,
      integrationSlug,
      eventType: 'upstream_sync_failed',
      outcome: 'error',
      detailCode: 'UPSTREAM_SYNC_FAILED',
      durationMs,
    })
    const rawMessage = error instanceof Error ? error.message : String(error)
    const safeMessage = redactSecrets(rawMessage.slice(0, 500), [accessToken]).trim()
    return {
      ok: false,
      code: 'UPSTREAM_SYNC_FAILED',
      message: safeMessage || 'Не удалось синхронизировать список ручек с внешним сервером.',
    }
  }
}
