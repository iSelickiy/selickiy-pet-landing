import {
  mcpSettingsPatchSchema,
  saveMcpOAuthSettings,
  type McpOAuthSettings,
} from '@/lib/mcp/config'

export async function updateMcpSettings(input: unknown): Promise<{ settings: McpOAuthSettings }> {
  // Zod 4 .partial() over defaulted fields still fills defaults on parse.
  // Keep only keys actually supplied by the caller so omitted settings are not reset to defaults.
  const validated = mcpSettingsPatchSchema.parse(input ?? {})
  const rawObj: Record<string, unknown> =
    input && typeof input === 'object' && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : {}
  const patch: Partial<McpOAuthSettings> = {}
  for (const key of Object.keys(validated) as Array<keyof McpOAuthSettings>) {
    if (Object.prototype.hasOwnProperty.call(rawObj, key) && rawObj[key] !== undefined) {
      const value = validated[key]
      if (value !== undefined) {
        (patch as Record<string, unknown>)[key] = value
      }
    }
  }
  const settings = await saveMcpOAuthSettings(patch)
  return { settings }
}
