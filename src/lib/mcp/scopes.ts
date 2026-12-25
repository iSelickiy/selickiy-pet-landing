import { DOWNSTREAM_SCOPES } from './types'

export type McpScopeInfo = {
  id: (typeof DOWNSTREAM_SCOPES)[number]
  shortLabel: string
  label: string
  description: string
}

// Universal scope descriptions for ANY upstream service (no service-specific wording).
export const MCP_SCOPE_CATALOG: McpScopeInfo[] = [
  {
    id: 'mcp:read',
    shortLabel: 'Чтение',
    label: 'Чтение данных',
    description: 'Чтение и поиск данных без изменений на стороне сервиса.',
  },
  {
    id: 'mcp:write',
    shortLabel: 'Изменение',
    label: 'Изменение данных',
    description: 'Создание и редактирование записей, другие изменения или удаление данных в сервисе.',
  },
]

export function getScopeLabel(scope: string): string {
  return MCP_SCOPE_CATALOG.find((item) => item.id === scope)?.shortLabel ?? scope
}

export function getScopeInfo(scope: string): McpScopeInfo {
  return (
    MCP_SCOPE_CATALOG.find((item) => item.id === scope) ?? {
      id: 'mcp:read',
      shortLabel: scope,
      label: scope,
      description: scope,
    }
  )
}

export function getPreselectedConsentScopes(requestedScopes: string[], defaultScopes: string): string[] {
  const requested = Array.from(new Set(requestedScopes))
  const preferred = defaultScopes
    .split(/\s+/)
    .map((s) => s.trim())
    .filter((s) => requested.includes(s) && (DOWNSTREAM_SCOPES as readonly string[]).includes(s))
  return Array.from(new Set(preferred.length > 0 ? preferred : requested))
}
