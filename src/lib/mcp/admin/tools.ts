import { z } from 'zod'
import { prisma } from '@/lib/prisma'
import type { GetUpstreamTokenFn, McpToolDto, ToolTestCallResult } from '@/lib/mcp/types'
import { AdminServiceError } from './errors'
import type { SyncIntegrationToolsFn, TestCallToolFn } from './deps'
import { toToolDto } from './serializers'

const testCallSchema = z.object({
  toolName: z.string().trim().min(1).max(128),
  arguments: z.record(z.string(), z.unknown()).optional(),
})

export async function testCallIntegrationTool(
  integrationId: string,
  input: unknown,
  deps: {
    getValidUpstreamToken: GetUpstreamTokenFn
    testCallTool: TestCallToolFn
  },
): Promise<ToolTestCallResult> {
  const parsed = testCallSchema.parse(input ?? {})
  return deps.testCallTool({
    integrationId,
    toolName: parsed.toolName,
    args: parsed.arguments ?? {},
    getUpstreamToken: deps.getValidUpstreamToken,
  })
}

export async function syncToolsForIntegration(
  integrationId: string,
  deps: {
    getValidUpstreamToken: GetUpstreamTokenFn
    syncIntegrationTools: SyncIntegrationToolsFn
  },
): Promise<{ tools: McpToolDto[]; total: number; enabled: number }> {
  const integration = await prisma.mcpIntegration.findUnique({
    where: { id: integrationId },
    select: { id: true },
  })
  if (!integration) throw new AdminServiceError(404, 'NOT_FOUND', 'Интеграция не найдена')

  const result = await deps.syncIntegrationTools(integrationId, deps.getValidUpstreamToken)
  if (!result.ok) {
    throw new AdminServiceError(400, result.code || 'UPSTREAM_SYNC_FAILED', result.message)
  }

  const rows = await prisma.mcpTool.findMany({
    where: { integrationId },
    orderBy: { name: 'asc' },
  })
  return {
    tools: rows.map(toToolDto),
    total: result.total,
    enabled: result.enabled,
  }
}
