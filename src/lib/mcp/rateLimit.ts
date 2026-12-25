import { prisma } from '@/lib/prisma'
import { sha256Hex } from './crypto'

export type RateLimitResult = {
  ok: boolean
  remaining: number
  retryAfterSec: number
}

/**
 * Persistent fixed-window rate limiter backed by PostgreSQL.
 * Atomic INSERT ... ON CONFLICT prevents race conditions across parallel requests.
 */
const globalRateLimitState = globalThis as unknown as { __mcpRateLimitCleanupAt?: number }

export async function checkRateLimit(
  key: string,
  limit: number,
  windowSeconds: number,
  now = new Date(),
): Promise<RateLimitResult> {
  const windowMs = windowSeconds * 1000
  const windowStartMs = Math.floor(now.getTime() / windowMs) * windowMs
  const windowStart = new Date(windowStartMs)
  const keyHash = sha256Hex(`mcp-rl:${key}`)

  const rows = await prisma.$queryRaw<Array<{ count: number | bigint }>>`
    INSERT INTO "McpRateLimitBucket" ("keyHash", "windowStart", "count")
    VALUES (${keyHash}, ${windowStart}, 1)
    ON CONFLICT ("keyHash", "windowStart")
    DO UPDATE SET "count" = "McpRateLimitBucket"."count" + 1
    RETURNING "count" AS "count"
  `
  // Lazy hourly cleanup of old buckets (>48h) in production so abuse keys cannot grow forever.
  if (process.env.NODE_ENV !== 'test') {
    const nowMs = Date.now()
    const lastCleanup = globalRateLimitState.__mcpRateLimitCleanupAt ?? 0
    if (nowMs - lastCleanup > 60 * 60 * 1000) {
      globalRateLimitState.__mcpRateLimitCleanupAt = nowMs
      void prisma.mcpRateLimitBucket
        .deleteMany({ where: { windowStart: { lt: new Date(nowMs - 48 * 60 * 60 * 1000) } } })
        .catch(() => undefined)
    }
  }

  const count = Number(rows[0]?.count ?? 1)
  const retryAfterSec = Math.max(1, Math.ceil((windowStartMs + windowMs - now.getTime()) / 1000))
  return {
    ok: count <= limit,
    remaining: Math.max(0, limit - count),
    retryAfterSec,
  }
}

export function getRequestClientIp(request: Request): string {
  // Behind Traefik X-Real-IP is set to the direct peer IP and client-supplied XFF entries
  // come before the proxy-appended address, so never trust the first XFF entry.
  const realIp = request.headers.get('x-real-ip')?.trim()
  if (realIp && realIp.length < 64) return realIp
  const forwarded = request.headers.get('x-forwarded-for')
  if (forwarded) {
    const parts = forwarded.split(',').map((part) => part.trim()).filter(Boolean)
    const last = parts[parts.length - 1]
    if (last && last.length < 64) return last
  }
  return 'unknown'
}

export async function checkIpRateLimit(
  scope: string,
  request: Request,
  limit: number,
  windowSeconds: number,
): Promise<RateLimitResult> {
  return checkRateLimit(`${scope}:ip:${getRequestClientIp(request)}`, limit, windowSeconds)
}

export async function cleanupRateLimitBuckets(): Promise<void> {
  const cutoff = new Date(Date.now() - 48 * 60 * 60 * 1000)
  await prisma.mcpRateLimitBucket.deleteMany({ where: { windowStart: { lt: cutoff } } })
}
