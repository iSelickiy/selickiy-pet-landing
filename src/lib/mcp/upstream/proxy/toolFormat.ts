import type { Tool } from '@modelcontextprotocol/sdk/types.js'
import type { McpTool } from '@/generated/prisma/client'

export const MAX_DEFINITION_JSON_BYTES = 64 * 1024
export const MAX_INPUT_SCHEMA_JSON_BYTES = 256 * 1024

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function parseJsonObject(value: string | null | undefined): Record<string, unknown> | null {
  if (!value) return null
  try {
    const parsed: unknown = JSON.parse(value)
    return isPlainObject(parsed) ? parsed : null
  } catch {
    return null
  }
}

export function isValidToolName(name: unknown): name is string {
  return typeof name === 'string' && name.trim().length >= 1 && name.length <= 128
}

export function normalizeInputSchema(raw: unknown): Record<string, unknown> & { type: 'object' } {
  if (!isPlainObject(raw)) return { type: 'object', properties: {} }
  if (raw.type !== undefined && raw.type !== 'object') return { type: 'object', properties: {} }
  try {
    const json = JSON.stringify({ ...raw, type: 'object' })
    if (typeof json !== 'string') return { type: 'object', properties: {} }
    const parsed = parseJsonObject(json)
    return parsed ? ({ ...parsed, type: 'object' } as Record<string, unknown> & { type: 'object' }) : { type: 'object', properties: {} }
  } catch {
    return { type: 'object', properties: {} }
  }
}

export function serializeInputSchema(inputSchema: Record<string, unknown>): string {
  try {
    const json = JSON.stringify(inputSchema)
    if (typeof json === 'string' && json.length <= MAX_INPUT_SCHEMA_JSON_BYTES) return json
  } catch {
    // fall through to default schema
  }
  return JSON.stringify({ type: 'object', properties: {} })
}

function safeJsonClone(value: unknown, maxBytes: number): Record<string, unknown> | null {
  if (!isPlainObject(value)) return null
  try {
    const json = JSON.stringify(value)
    if (typeof json !== 'string' || json.length > maxBytes) return null
    return parseJsonObject(json)
  } catch {
    return null
  }
}

export function serializeToolDefinition(input: {
  name: string
  title: string | null
  description: string
  inputSchema: Record<string, unknown>
  annotations: unknown
  meta: unknown
}): string {
  const annotations = safeJsonClone(input.annotations, 16 * 1024) ?? {}
  const meta = safeJsonClone(input.meta, 32 * 1024)
  const base = {
    name: input.name,
    ...(input.title ? { title: input.title } : {}),
    description: input.description,
    inputSchema: input.inputSchema,
    annotations,
  }

  const trySerialize = (candidate: Record<string, unknown>): string | null => {
    try {
      const json = JSON.stringify(candidate)
      if (typeof json === 'string' && Buffer.byteLength(json, 'utf8') <= MAX_DEFINITION_JSON_BYTES) return json
    } catch {
      // ignore
    }
    return null
  }

  if (meta) {
    const withMeta = trySerialize({ ...base, _meta: meta })
    if (withMeta) return withMeta
  }
  const withoutMeta = trySerialize(base)
  if (withoutMeta) return withoutMeta

  // Extremely large inputSchema: keep full schema in inputSchemaJson column, minimal schema in definitionJson.
  return JSON.stringify({
    ...base,
    inputSchema: { type: 'object', properties: {} },
  })
}

const READ_ONLY_VERB_PATTERN = /^(list_|get_|read_|search_|find_)/i

// Universal classification: depends ONLY on the tool itself (annotations and name verb),
// never on which integration or service it came from.
export function resolveSyncPolicy(tool: {
  name: string
  annotations?: unknown
}): { isReadOnly: boolean; defaultEnabled: boolean } {
  const readOnlyHint = isPlainObject(tool.annotations) ? tool.annotations.readOnlyHint : undefined
  if (typeof readOnlyHint === 'boolean') {
    return { isReadOnly: readOnlyHint, defaultEnabled: readOnlyHint }
  }

  const name = typeof tool.name === 'string' ? tool.name : ''
  const shortVerbPart = (name.split(/[./]/).pop() || name).toLowerCase()
  const isReadOnly = READ_ONLY_VERB_PATTERN.test(shortVerbPart)
  return { isReadOnly, defaultEnabled: isReadOnly }
}

export function canUseTool(
  tool: { enabled: boolean; isReadOnly: boolean },
  scopes: readonly string[],
): boolean {
  if (!tool.enabled) return false
  return tool.isReadOnly ? scopes.includes('mcp:read') : scopes.includes('mcp:write')
}

export function toProxyToolDefinition(row: McpTool): Tool {
  const def = parseJsonObject(row.definitionJson) ?? {}
  const schemaFromColumn = parseJsonObject(row.inputSchemaJson)
  const inputSchema = normalizeInputSchema(schemaFromColumn ?? def.inputSchema)
  const rawAnnotations = isPlainObject(def.annotations) ? def.annotations : {}
  const rawMeta = isPlainObject(def._meta) ? def._meta : {}

  const title = row.title || (typeof def.title === 'string' ? def.title : '') || undefined
  const description = row.description || (typeof def.description === 'string' ? def.description : '')

  return {
    name: row.name,
    ...(title ? { title } : {}),
    description,
    inputSchema: inputSchema as Tool['inputSchema'],
    annotations: {
      ...rawAnnotations,
      readOnlyHint: row.isReadOnly,
      destructiveHint: typeof rawAnnotations.destructiveHint === 'boolean' ? rawAnnotations.destructiveHint : !row.isReadOnly,
    },
    _meta: {
      ...rawMeta,
      securitySchemes: [{ type: 'oauth2', scopes: [row.isReadOnly ? 'mcp:read' : 'mcp:write'] }],
    },
  }
}
