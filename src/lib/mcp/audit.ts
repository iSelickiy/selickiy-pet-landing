import { prisma } from '@/lib/prisma'
import { safeLogErrorMeta } from './crypto'

export type AuditOutcome = 'ok' | 'denied' | 'error'

function cleanTokenString(value: string | null | undefined, maxLen: number): string | null {
  if (!value) return null
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, maxLen)
  return cleaned || null
}

function cleanCode(value: string | null | undefined): string | null {
  if (!value) return null
  const cleaned = value.trim()
  return /^[a-zA-Z0-9_.:-]{1,64}$/.test(cleaned) ? cleaned : 'unspecified'
}

export async function recordAuditEvent(input: {
  integrationId?: string | null
  integrationSlug?: string | null
  clientId?: string | null
  grantId?: string | null
  eventType: string
  toolName?: string | null
  outcome: AuditOutcome
  detailCode?: string | null
  durationMs?: number | null
}): Promise<void> {
  try {
    await prisma.mcpAuditEvent.create({
      data: {
        integrationId: cleanTokenString(input.integrationId, 64),
        integrationSlug: cleanTokenString(input.integrationSlug, 80),
        clientId: cleanTokenString(input.clientId, 200),
        grantId: cleanTokenString(input.grantId, 64),
        eventType: cleanCode(input.eventType) || 'unknown_event',
        toolName: cleanTokenString(input.toolName, 128),
        outcome: input.outcome,
        detailCode: cleanCode(input.detailCode),
        durationMs: typeof input.durationMs === 'number' && Number.isFinite(input.durationMs)
          ? Math.max(0, Math.round(input.durationMs))
          : null,
      },
    })
  } catch (error) {
    console.warn('mcp.audit.write_failed', safeLogErrorMeta(error))
  }
}
