import { getFormTemplateByKey } from '@/lib/mcp/formTemplates'
import { splitScopes } from '@/lib/mcp/serialization'
import type { McpIntegrationDto, McpToolDto, UpstreamAuthScheme } from '@/lib/mcp/types'
import type { BadgeTone, SafeClientDto, SafeGrantDto, ToolFieldInfo } from './types'

const MSK_DATE_FORMATTER = new Intl.DateTimeFormat('ru-RU', {
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  timeZone: 'Europe/Moscow',
})

export function formatDateMsk(value: string | Date | null | undefined): string {
  if (!value) return '—'
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  return MSK_DATE_FORMATTER.format(date)
}

export function getIntegrationBadges(
  integration: Pick<McpIntegrationDto, 'enabled' | 'hasAccessToken' | 'credentialStatus' | 'upstreamAuthScheme'>,
): {
  proxy: { label: string; tone: BadgeTone }
  token: { label: string; tone: BadgeTone }
} {
  const proxy = integration.enabled
    ? { label: 'Работает', tone: 'emerald' as BadgeTone }
    : { label: 'Выключен', tone: 'slate' as BadgeTone }

  let token: { label: string; tone: BadgeTone }
  if (integration.upstreamAuthScheme === 'None') {
    token = { label: 'Токен не нужен', tone: 'slate' }
  } else if (integration.credentialStatus === 'reauth_required') {
    token = { label: 'Нужно переподключить', tone: 'red' }
  } else if (!integration.hasAccessToken) {
    token = { label: 'Подключите токен', tone: 'amber' }
  } else {
    token = { label: 'Токен активен', tone: 'emerald' }
  }

  return { proxy, token }
}

export function getIntegrationAccountLabel(
  integration: Pick<McpIntegrationDto, 'subjectLogin' | 'hasAccessToken'>,
): string {
  const login = integration.subjectLogin?.trim()
  if (login) return login
  if (integration.hasAccessToken) return 'Подключён (без указания логина)'
  return 'Токен не подключён'
}

export function isSafeHttpsUrl(value: string | null | undefined): boolean {
  if (typeof value !== 'string' || !value) return false
  // Reject whitespace and control characters explicitly: new URL() silently strips tabs and newlines.
  if (/[\u0000-\u0020\u007f]/.test(value)) return false
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && Boolean(url.hostname) && !url.username && !url.password
  } catch {
    return false
  }
}

export type OAuthFormValues = {
  name: string
  description: string
  upstreamUrl: string
  upstreamAuthScheme: UpstreamAuthScheme
  oauthClientId: string
  oauthClientSecret: string
  authorizeUrl: string
  tokenUrl: string
  upstreamScopes: string
  upstreamRedirectUri: string
  userInfoUrl: string
  extraAuthParams: string
  providerAccessUrl: string
  loginHint: string
  forceConfirm: boolean
  allowPrivateUpstream: boolean
}

export function createBlankOAuthFormValues(): OAuthFormValues {
  return {
    name: '',
    description: '',
    upstreamUrl: '',
    upstreamAuthScheme: 'Bearer',
    oauthClientId: '',
    oauthClientSecret: '',
    authorizeUrl: '',
    tokenUrl: '',
    upstreamScopes: '',
    upstreamRedirectUri: '',
    userInfoUrl: '',
    extraAuthParams: '',
    providerAccessUrl: '',
    loginHint: '',
    forceConfirm: false,
    allowPrivateUpstream: false,
  }
}

export function applyTemplateToFormValues(templateKey: string): OAuthFormValues {
  const blank = createBlankOAuthFormValues()
  if (templateKey === 'manual') return blank
  const template = getFormTemplateByKey(templateKey)
  if (!template || template.key === 'manual') return blank
  return {
    ...blank,
    ...template.values,
    // Never carry a typed secret into another provider's template.
    oauthClientSecret: '',
  }
}

const UPSTREAM_ERROR_MESSAGES: Record<string, string> = {
  access_denied: 'Доступ отклонён на стороне провайдера. Если вы передумали — просто закройте это сообщение. Если вход нужен, нажмите «Войти через OAuth» ещё раз.',
  invalid_grant: 'Код авторизации истёк, уже использован или не подходит к этой попытке — получите новый код и попробуйте ещё раз.',
  invalid_request: 'Провайдер отклонил параметры запроса OAuth (например, client_id, redirect_uri или scope). Проверьте настройки OAuth и Redirect URI приложения у провайдера.',
  invalid_client: 'Провайдер не принял client_id или client_secret приложения. Проверьте параметры OAuth-приложения.',
  invalid_scope: 'Провайдер не принял запрошенные права (scope). Попробуйте очистить поле Scopes, чтобы запросить права приложения по умолчанию.',
  exchange_failed: 'Не удалось обменять код авторизации на токен у провайдера. Попробуйте ещё раз или используйте ручной ввод кода/токена ниже.',
  token_exchange_failed: 'Не удалось обменять код авторизации на токен у провайдера. Попробуйте ещё раз или используйте ручной ввод кода/токена ниже.',
  state_mismatch: 'Сессия входа OAuth истекла или не совпала. Начните вход заново кнопкой «Войти через OAuth».',
  invalid_state: 'Сессия входа OAuth истекла или не совпала. Начните вход заново кнопкой «Войти через OAuth».',
  missing_state: 'Ответ провайдера не содержит параметра состояния OAuth. Начните вход заново кнопкой «Войти через OAuth».',
  attempt_expired: 'Время на подтверждение входа истекло — начните вход заново.',
  expired: 'Срок действия запроса истёк — начните подключение заново.',
  unauthorized: 'Сессия администратора истекла — войдите в админку и повторите подключение.',
  SECRET_DECRYPT_FAILED: 'Не удалось расшифровать сохранённые данные. Переподключите токен заново.',
  UPSTREAM_REAUTH_REQUIRED: 'Внешний сервис потребовал повторной авторизации — подключите токен заново через «Войти через OAuth» или ручной ввод.',
  UPSTREAM_DISCONNECTED: 'Токен внешнего сервиса отключён — подключите его заново.',
  UPSTREAM_UNAUTHORIZED: 'Сервис не принял токен (401). Проверьте токен и выданные доступы.',
  UPSTREAM_PROBE_FAILED: 'Сервис не подтвердил работу токена при проверке связи. Проверьте доступность сервиса и токен, либо повторите попытку позже.',
  UPSTREAM_REFRESH_UNAVAILABLE: 'Авто-обновление недоступно: провайдер не выдал refresh token. Подключите токен заново или вставьте новый вручную вместе с refresh token.',
  UPSTREAM_REFRESH_FAILED: 'Не удалось автоматически обновить токен у провайдера. Попробуйте обновить ещё раз или подключите токен заново.',
  UPSTREAM_TOKEN_EXPIRED: 'Срок действия токена сервиса истёк. Обновите токен или подключите его заново.',
  MISSING_STATE: 'Ответ провайдера не содержит параметр state. Начните вход заново кнопкой «Войти через OAuth».',
  MISSING_CODE: 'Код авторизации не передан или не заполнен. Вставьте код подтверждения или начните вход ещё раз.',
  ATTEMPT_NOT_FOUND: 'Попытка OAuth не найдена или уже устарела. Начните подключение заново кнопкой «Войти через OAuth».',
  ATTEMPT_CONSUMED: 'Эта попытка подключения уже обработана или истекла. Получите новый код или начните вход заново.',
  ATTEMPT_EXPIRED: 'Время попытки подключения истекло (10 минут). Начните вход заново.',
  ATTEMPT_FORBIDDEN: 'Эта попытка входа принадлежит другой сессии. Начните подключение заново в текущей сессии админки.',
  NO_ACTIVE_ATTEMPT: 'Не найдено активной попытки входа с кодом подтверждения. Сначала нажмите «1. Получить код у провайдера» и используйте свежий код.',
  SESSION_MISMATCH: 'Ответ OAuth относится к другой учётной записи администратора. Войдите в админку под той же учётной записью и начните подключение заново.',
  TOKEN_EXCHANGE_FAILED: 'Не удалось обменять код авторизации на токен у провайдера. Попробуйте ещё раз или используйте ручной ввод кода/токена.',
  TOKEN_RESPONSE_INVALID: 'Сервер авторизации вернул ответ в неожиданном формате без access token. Проверьте Token URL и настройки приложения у провайдера.',
  TOKEN_ENDPOINT_TRANSPORT_ERROR: 'Временная ошибка связи с сервером авторизации — попробуйте повторить через несколько секунд.',
  TOKEN_ENDPOINT_TIMEOUT: 'OAuth-сервер провайдера не ответил вовремя при обмене кода на токен. Повторите попытку через минуту.',
  TOKEN_ENDPOINT_UNREACHABLE: 'Сервер не смог соединиться с OAuth-сервером провайдера. Проверьте Token URL и сетевой доступ сервера.',
  INVALID_TOKEN_URL: 'Некорректный Token URL провайдера — проверьте адрес в параметрах OAuth.',
  INVALID_TOKEN_FORMAT: 'Формат токена не подходит — проверьте, что скопировали значение токена целиком и без лишних символов.',
  MISSING_CLIENT_ID: 'Не указан Client ID приложения OAuth — заполните поле Client ID выше и сохраните параметры.',
  MISSING_OAUTH_ENDPOINTS: 'Заполните Authorization URL и Token URL в параметрах OAuth или нажмите «Найти автоматически».',
  internal_error: 'На сервере произошла внутренняя ошибка при завершении OAuth. Попробуйте ещё раз или используйте ручной ввод кода/токена.',
  upstream_oauth_error: 'Внешний сервис вернул ошибку при входе OAuth. Попробуйте ещё раз или используйте ручной ввод кода/токена.',
}

export function mapUpstreamErrorMessage(code: string | null | undefined): string | null {
  if (!code || typeof code !== 'string') return null
  const key = code.trim()
  if (!key) return null
  const known = UPSTREAM_ERROR_MESSAGES[key]
  if (known) return known
  const safeCode = /^[A-Z0-9_:-]{1,40}$/i.test(key) ? key : null
  return safeCode
    ? `Не удалось завершить операцию OAuth (${safeCode}). Попробуйте ещё раз или используйте ручной ввод кода или токена ниже.`
    : 'Не удалось завершить операцию OAuth. Попробуйте ещё раз или используйте ручной ввод кода или токена ниже.'
}

const AUDIT_EVENT_LABELS: Record<string, string> = {
  token_issued: 'Выдан токен',
  token_refreshed: 'Обновлён токен',
  token_revoked: 'Токен отозван',
  consent_allowed: 'Доступ разрешён',
  consent_denied: 'Доступ отклонён',
  authorize_requested: 'Запрошен вход OAuth',
  token_code_issued: 'Выдан код авторизации',
  tool_call: 'Вызов ручки клиентом',
  admin_tool_test: 'Проверка ручки в админке',
  upstream_synced: 'Ручки синхронизированы',
  upstream_reauth_required: 'Нужно переподключить токен upstream',
  upstream_connected: 'Подключён токен upstream',
  upstream_disconnected: 'Отключён токен upstream',
  client_registered: 'Клиент зарегистрирован (DCR)',
  client_created: 'Клиент создан вручную',
  client_updated: 'Клиент обновлён',
  client_disabled: 'Клиент отключён',
  client_enabled: 'Клиент включён',
  client_secret_rotated: 'Секрет клиента перевыпущен',
  client_deleted: 'Клиент удалён',
  grant_revoked: 'Доступ клиента отозван',
  grants_revoked_all: 'Массовый отзыв доступов',
  code_replay: 'Повторное использование кода',
  refresh_token_reuse: 'Повторное использование refresh-токена',
  integration_created: 'Подключение создано',
  integration_updated: 'Подключение обновлено',
  integration_deleted: 'Подключение удалено',
  settings_updated: 'Настройки OAuth обновлены',
  oauth_self_check: 'Проверка OAuth-обнаружения',
}

export function getAuditEventLabel(eventType: string): string {
  return AUDIT_EVENT_LABELS[eventType] ?? eventType
}

export function getAuditOutcomeBadge(outcome: string): { label: string; tone: BadgeTone } {
  if (outcome === 'ok') return { label: 'Успех', tone: 'emerald' }
  if (outcome === 'denied') return { label: 'Отклонено', tone: 'amber' }
  if (outcome === 'error') return { label: 'Ошибка', tone: 'red' }
  return { label: outcome || '—', tone: 'slate' }
}

export function getToolTestErrorHint(kind: string | null | undefined): string {
  switch (kind) {
    case 'upstream_auth':
      return 'Проблема токена внешнего сервиса — проверьте блок «1. OAuth и токен» выше и переподключите токен при необходимости.'
    case 'rate_limit':
      return 'Превышен лимит внешнего сервиса — подождите минуту и повторите проверку.'
    case 'network':
      return 'Внешний сервер не ответил или соединение прервалось. Проверьте доступность сервиса и повторите позже.'
    default:
      return 'Внешний сервис вернул ошибку выполнения ручки — проверьте аргументы и описание ручки.'
  }
}

export function getTokenExpiryNotice(expiresAt: string | null, nowMs: number): string | null {
  if (!expiresAt) return null
  const ts = Date.parse(expiresAt)
  if (Number.isNaN(ts)) return null
  const fourteenDaysMs = 14 * 24 * 60 * 60 * 1000
  if (ts <= nowMs) return 'Срок действия access-токена истёк. Если включено авто-обновление, оно сработает при запросе; иначе переподключите токен.'
  if (ts - nowMs < fourteenDaysMs) return 'Access-токен истекает менее чем через 14 дней. При наличии refresh-токена он обновится автоматически.'
  return null
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function getToolInputFields(inputSchema: unknown, limit = 50): ToolFieldInfo[] {
  if (!isPlainObject(inputSchema) || !isPlainObject(inputSchema.properties)) return []
  const requiredRaw = Array.isArray(inputSchema.required) ? inputSchema.required : []
  const requiredSet = new Set(requiredRaw.filter((item): item is string => typeof item === 'string'))
  const fields: ToolFieldInfo[] = []

  for (const [name, rawProp] of Object.entries(inputSchema.properties)) {
    if (fields.length >= limit) break
    if (!isPlainObject(rawProp)) {
      fields.push({ name, type: 'any', required: requiredSet.has(name) })
      continue
    }
    let typeLabel = 'any'
    if (typeof rawProp.type === 'string' && rawProp.type) typeLabel = rawProp.type
    else if (Array.isArray(rawProp.type)) typeLabel = rawProp.type.filter((t): t is string => typeof t === 'string').join(' | ') || 'any'
    else if (Array.isArray(rawProp.enum)) typeLabel = `enum (${rawProp.enum.slice(0, 5).map((v) => String(v)).join(', ')})`

    const description = typeof rawProp.description === 'string' ? rawProp.description.trim() : ''
    fields.push({
      name,
      type: typeLabel,
      required: requiredSet.has(name),
      ...(description ? { description: description.slice(0, 500) } : {}),
    })
  }
  return fields
}

export function parseToolArguments(jsonText: string): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  try {
    const parsed: unknown = JSON.parse(jsonText)
    if (!isPlainObject(parsed)) {
      return { ok: false, error: 'Аргументы должны быть JSON-объектом вида {"ключ": "значение"}, без массива или простого числа снаружи.' }
    }
    return { ok: true, value: parsed }
  } catch {
    return { ok: false, error: 'Некорректный JSON — проверьте скобки, кавычки и запятые.' }
  }
}

export function computeToolUpdates(
  tools: McpToolDto[],
  savedTools: McpToolDto[],
): Array<{ id: string; enabled?: boolean; isReadOnly?: boolean }> {
  const savedById = new Map(savedTools.map((tool) => [tool.id, tool]))
  const updates: Array<{ id: string; enabled?: boolean; isReadOnly?: boolean }> = []
  for (const tool of tools) {
    const saved = savedById.get(tool.id)
    if (!saved) continue
    const patch: { id: string; enabled?: boolean; isReadOnly?: boolean } = { id: tool.id }
    if (tool.enabled !== saved.enabled) patch.enabled = tool.enabled
    if (tool.isReadOnly !== saved.isReadOnly) patch.isReadOnly = tool.isReadOnly
    if (patch.enabled !== undefined || patch.isReadOnly !== undefined) updates.push(patch)
  }
  return updates
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

export function reapplyLocalToolEdits(
  nextServerTools: McpToolDto[],
  localEdits: McpToolDto[],
  savedTools: McpToolDto[],
): { mergedTools: McpToolDto[]; stillDirty: boolean } {
  const localUpdates = computeToolUpdates(localEdits, savedTools)
  const overridesById = new Map(localUpdates.map((patch) => [patch.id, patch]))

  const mergedTools = nextServerTools.map((serverTool) => {
    const override = overridesById.get(serverTool.id)
    if (!override) return serverTool
    const merged = { ...serverTool }
    if (override.enabled !== undefined) merged.enabled = override.enabled
    if (override.isReadOnly !== undefined) merged.isReadOnly = override.isReadOnly
    return merged
  })

  const stillDirty = computeToolUpdates(mergedTools, nextServerTools).length > 0
  return { mergedTools, stillDirty }
}

export function extractTextFromContent(content: unknown): string {
  if (!Array.isArray(content)) return ''
  const texts: string[] = []
  for (const item of content) {
    if (isPlainObject(item) && typeof item.text === 'string' && item.text.trim().length > 0) {
      texts.push(item.text.trim())
    }
  }
  return texts.join('\n\n')
}

function safeStringifyJson(value: unknown): string {
  try {
    const text = JSON.stringify(value, null, 2)
    return typeof text === 'string' ? text : String(value)
  } catch {
    return String(value)
  }
}

export function formatToolResultForDisplay(result: unknown): string {
  if (isPlainObject(result)) {
    const textContent = extractTextFromContent(result.content)
    if (textContent) {
      try {
        const parsed: unknown = JSON.parse(textContent)
        const pretty = safeStringifyJson(parsed)
        return pretty || textContent
      } catch {
        return textContent
      }
    }
    if (result.structuredContent !== undefined && result.structuredContent !== null) {
      return safeStringifyJson(result.structuredContent)
    }
  }
  return safeStringifyJson(result)
}

export type ToolTestDisplayResult = {
  ok: boolean
  isToolError: boolean
  errorText: string | null
  kind?: string
  durationMs?: number
  displayText: string
  rawJsonText: string
}

export function summarizeToolTestResponse(data: unknown): ToolTestDisplayResult {
  const record = isPlainObject(data) ? data : {}
  const resultObj = isPlainObject(record.result) ? record.result : null
  const apiOk = record.ok !== false
  const isToolError = !apiOk || Boolean(resultObj && resultObj.isError === true)

  const durationMs = typeof record.durationMs === 'number' ? record.durationMs : undefined
  const kind = typeof record.kind === 'string' ? record.kind : undefined

  const rawSource = record.result !== undefined ? record.result : data
  const rawJsonText = safeStringifyJson(rawSource)
  const displayText = formatToolResultForDisplay(rawSource)

  if (isToolError) {
    const contentText = resultObj ? extractTextFromContent(resultObj.content) : ''
    const fallbackError = typeof record.error === 'string' && record.error.trim() ? record.error.trim() : ''
    const errorText = contentText || fallbackError || 'Инструмент вернул ошибку'
    return {
      ok: false,
      isToolError: true,
      errorText,
      ...(kind ? { kind } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      displayText,
      rawJsonText,
    }
  }

  return {
    ok: true,
    isToolError: false,
    errorText: null,
    ...(durationMs !== undefined ? { durationMs } : {}),
    displayText,
    rawJsonText,
  }
}

export function filterActiveGrantsList(grants: SafeGrantDto[], nowMs: number): SafeGrantDto[] {
  return grants.filter((grant) => {
    if (grant.revokedAt) return false
    if (!grant.expiresAt) return true
    const expiresMs = Date.parse(grant.expiresAt)
    return Number.isNaN(expiresMs) || expiresMs > nowMs
  })
}

export function buildCurlExample(mcpUrl: string, token?: string | null): string {
  const authHeader = token && token.trim()
    ? shellSingleQuote(`Bearer ${token.trim()}`)
    : '"Authorization: Bearer $MCP_TOKEN"'
  return [
    `curl -sS -X POST ${shellSingleQuote(mcpUrl)} \\`,
    `  -H ${authHeader} \\`,
    `  -H 'Content-Type: application/json' \\`,
    `  -H 'Accept: application/json, text/event-stream' \\`,
    `  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'`,
  ].join('\n')
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function asNullableString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function asIsoOrEmpty(value: unknown): string {
  if (typeof value === 'string' && value) return value
  return ''
}

export function normalizeToolDto(raw: unknown): McpToolDto {
  const record = isPlainObject(raw) ? raw : {}
  let inputSchema: Record<string, unknown> = {}
  if (isPlainObject(record.inputSchema)) {
    inputSchema = record.inputSchema
  } else if (typeof record.inputSchema === 'string') {
    try {
      const parsed: unknown = JSON.parse(record.inputSchema)
      if (isPlainObject(parsed)) inputSchema = parsed
    } catch {
      inputSchema = {}
    }
  }
  return {
    id: asString(record.id),
    name: asString(record.name),
    title: asNullableString(record.title),
    description: asString(record.description),
    inputSchema,
    isReadOnly: Boolean(record.isReadOnly),
    enabled: Boolean(record.enabled),
    customized: Boolean(record.customized),
    lastSeenAt: asIsoOrEmpty(record.lastSeenAt),
  }
}

export function normalizeGrantDto(raw: unknown, fallbackIntegrationName = ''): SafeGrantDto {
  const record = isPlainObject(raw) ? raw : {}
  const client = isPlainObject(record.client) ? record.client : null
  const integration = isPlainObject(record.integration) ? record.integration : null

  let scopes: string[] = []
  if (Array.isArray(record.scopes)) scopes = record.scopes.filter((item): item is string => typeof item === 'string')
  else if (typeof record.scopes === 'string') scopes = splitScopes(record.scopes)

  return {
    id: asString(record.id),
    clientName: asString(record.clientName, client ? asString(client.clientName, 'Клиент') : 'Клиент'),
    clientId: asString(record.clientId, client ? asString(client.clientId) : ''),
    ...(typeof record.clientKind === 'string' ? { clientKind: record.clientKind } : {}),
    integrationId: asString(record.integrationId),
    integrationName: asString(record.integrationName, integration ? asString(integration.name, fallbackIntegrationName) : fallbackIntegrationName),
    scopes,
    subjectEmail: asString(record.subjectEmail),
    createdAt: asIsoOrEmpty(record.createdAt),
    lastUsedAt: asNullableString(record.lastUsedAt),
    revokedAt: asNullableString(record.revokedAt),
    expiresAt: asNullableString(record.expiresAt),
  }
}

export function normalizeClientDto(raw: unknown, fallback?: Partial<SafeClientDto>): SafeClientDto {
  const record = isPlainObject(raw) ? raw : {}
  const redirectUris = Array.isArray(record.redirectUris)
    ? record.redirectUris.filter((item): item is string => typeof item === 'string')
    : typeof record.redirectUris === 'string'
      ? record.redirectUris.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
      : (fallback?.redirectUris ?? [])

  const hasSecret = typeof record.hasClientSecret === 'boolean'
    ? record.hasClientSecret
    : (typeof record.clientSecret === 'string' && record.clientSecret.length > 0) || (fallback?.hasClientSecret ?? false)

  return {
    id: asString(record.id, fallback?.id ?? ''),
    clientId: asString(record.clientId, fallback?.clientId ?? ''),
    clientName: asString(record.clientName, fallback?.clientName ?? 'MCP client'),
    kind: asString(record.kind, fallback?.kind ?? 'preregistered'),
    redirectUris,
    tokenEndpointAuthMethod: asString(record.tokenEndpointAuthMethod, fallback?.tokenEndpointAuthMethod ?? 'none'),
    hasClientSecret: hasSecret,
    disabledAt: record.disabledAt === null ? null : asNullableString(record.disabledAt) ?? fallback?.disabledAt ?? null,
    createdAt: typeof record.createdAt === 'string' && record.createdAt ? record.createdAt : (fallback?.createdAt ?? ''),
    activeGrantsCount: typeof record.activeGrantsCount === 'number' ? record.activeGrantsCount : (fallback?.activeGrantsCount ?? 0),
  }
}

export function parseRedirectUrisLines(text: string): string[] {
  return Array.from(new Set(text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)))
}

export function mergeIntegrationDto(
  previous: McpIntegrationDto,
  next: McpIntegrationDto,
  counts?: { toolsCount: number; enabledToolsCount: number },
): McpIntegrationDto {
  return {
    ...next,
    toolsCount: counts ? counts.toolsCount : (next.toolsCount ?? previous.toolsCount ?? 0),
    enabledToolsCount: counts ? counts.enabledToolsCount : (next.enabledToolsCount ?? previous.enabledToolsCount ?? 0),
  }
}

export function formatTokenExpiresLabel(integration: Pick<McpIntegrationDto, 'tokenExpiresAt' | 'hasRefreshToken' | 'hasAccessToken'>): string {
  if (!integration.hasAccessToken) return 'Токен не подключён'
  if (!integration.tokenExpiresAt) return integration.hasRefreshToken ? 'Срок не указан, обновление по необходимости' : 'Срок не задан провайдером'
  return `${formatDateMsk(integration.tokenExpiresAt)} МСК`
}
