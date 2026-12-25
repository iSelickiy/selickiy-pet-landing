import { z } from 'zod'
import { DOWNSTREAM_SCOPES } from './types'

const stringArraySchema = z.array(z.string().max(2048)).max(100)

export function parseStringArray(json: string | null | undefined): string[] {
  if (!json) return []
  try {
    const parsed = stringArraySchema.safeParse(JSON.parse(json))
    return parsed.success ? parsed.data : []
  } catch {
    return []
  }
}

export function stringifyStringArray(values: string[]): string {
  return JSON.stringify(Array.from(new Set(values.map((v) => v.trim()).filter(Boolean))))
}

export function splitScopes(scopes: string | null | undefined): string[] {
  if (!scopes) return []
  return Array.from(new Set(scopes.split(/\s+/).map((s) => s.trim()).filter(Boolean)))
}

export function joinScopes(scopes: string[]): string {
  return Array.from(new Set(scopes.map((s) => s.trim()).filter(Boolean))).join(' ')
}

export function isDownstreamScope(scope: string): boolean {
  return (DOWNSTREAM_SCOPES as readonly string[]).includes(scope)
}

export function filterDownstreamScopes(scopes: string[]): string[] {
  return Array.from(new Set(scopes.filter(isDownstreamScope)))
}

export function normalizeComparableResource(value: string): string | null {
  if (!value || value.includes('#')) return null
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
    return url.toString().replace(/\/$/, '')
  } catch {
    return null
  }
}

export function sameResource(a: string, b: string): boolean {
  const left = normalizeComparableResource(a)
  const right = normalizeComparableResource(b)
  return Boolean(left && right && left === right)
}
