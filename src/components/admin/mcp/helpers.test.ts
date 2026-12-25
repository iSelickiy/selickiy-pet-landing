import { describe, expect, it } from 'vitest'
import { OAUTH_FORM_TEMPLATES } from '@/lib/mcp/formTemplates'
import { getPreselectedConsentScopes } from '@/lib/mcp/scopes'
import type { McpIntegrationDto, McpToolDto } from '@/lib/mcp/types'
import {
  applyTemplateToFormValues,
  buildCurlExample,
  computeToolUpdates,
  createBlankOAuthFormValues,
  filterActiveGrantsList,
  formatDateMsk,
  formatToolResultForDisplay,
  getAuditEventLabel,
  getAuditOutcomeBadge,
  getIntegrationAccountLabel,
  getIntegrationBadges,
  getTokenExpiryNotice,
  getToolInputFields,
  getToolTestErrorHint,
  isSafeHttpsUrl,
  mapUpstreamErrorMessage,
  mergeIntegrationDto,
  normalizeClientDto,
  normalizeGrantDto,
  normalizeToolDto,
  parseRedirectUrisLines,
  parseToolArguments,
  reapplyLocalToolEdits,
  summarizeToolTestResponse,
} from './helpers'
import type { SafeGrantDto } from './types'

function makeTool(partial: Partial<McpToolDto> & Pick<McpToolDto, 'id' | 'name'>): McpToolDto {
  return {
    title: null,
    description: '',
    inputSchema: {},
    isReadOnly: true,
    enabled: true,
    customized: false,
    lastSeenAt: '2026-12-25T00:00:00.000Z',
    ...partial,
  }
}

function makeIntegration(partial: Partial<McpIntegrationDto> = {}): McpIntegrationDto {
  return {
    id: 'int-1',
    slug: 'team-tool',
    name: 'Командный инструмент',
    description: '',
    enabled: true,
    mcpUrl: 'https://example.com/mcp/team-tool',
    resourceMetadataUrl: 'https://example.com/.well-known/oauth-protected-resource/mcp/team-tool',
    upstreamUrl: 'https://mcp.example.com/mcp',
    upstreamAuthScheme: 'Bearer',
    oauthClientId: 'client-123',
    hasClientSecret: false,
    authorizeUrl: 'https://auth.example.com/authorize',
    tokenUrl: 'https://auth.example.com/token',
    upstreamScopes: '',
    upstreamRedirectUri: '',
    userInfoUrl: '',
    extraAuthParams: '',
    providerAccessUrl: '',
    loginHint: '',
    forceConfirm: false,
    allowPrivateUpstream: false,
    upstreamCallbackUrl: 'https://example.com/api/admin/mcp/oauth-callback',
    upstreamMode: null,
    hasAccessToken: false,
    hasRefreshToken: false,
    tokenExpiresAt: null,
    tokenScopes: '',
    subjectLogin: null,
    credentialStatus: 'disconnected',
    lastErrorCode: null,
    lastCheckedAt: null,
    lastSyncedAt: null,
    defaultScopes: 'mcp:read',
    toolsCount: 5,
    enabledToolsCount: 3,
    ...partial,
  }
}

describe('formatDateMsk', () => {
  it('formats dates in Europe/Moscow deterministically', () => {
    const result = formatDateMsk('2026-12-25T12:30:00.000Z')
    expect(result).toContain('25.12.2026')
    expect(result).toContain('15:30')
    expect(formatDateMsk('2026-12-25T12:30:00.000Z')).toBe(result)
  })

  it('handles null and invalid values without throwing', () => {
    expect(formatDateMsk(null)).toBe('—')
    expect(formatDateMsk('')).toBe('—')
    expect(formatDateMsk('not-a-date')).toBe('—')
  })
})

describe('getIntegrationBadges', () => {
  it('returns only proxy and token status badges without service-brand labels', () => {
    const base = { enabled: true, hasAccessToken: true, credentialStatus: 'active', upstreamAuthScheme: 'Bearer' as const }
    const badges = getIntegrationBadges(base)
    expect(Object.keys(badges).sort()).toEqual(['proxy', 'token'])
    expect(badges).toEqual({
      proxy: { label: 'Работает', tone: 'emerald' },
      token: { label: 'Токен активен', tone: 'emerald' },
    })
    expect(getIntegrationBadges({ ...base, enabled: false }).proxy).toEqual({ label: 'Выключен', tone: 'slate' })
    expect(getIntegrationBadges({ ...base, hasAccessToken: false }).token).toEqual({ label: 'Подключите токен', tone: 'amber' })
    expect(getIntegrationBadges({ ...base, credentialStatus: 'reauth_required' }).token).toEqual({ label: 'Нужно переподключить', tone: 'red' })
    expect(getIntegrationBadges({ ...base, upstreamAuthScheme: 'None', hasAccessToken: false }).token).toEqual({ label: 'Токен не нужен', tone: 'slate' })
  })
})

describe('getIntegrationAccountLabel', () => {
  it('shows login when known, calm connected text when token has no profile and disconnected text otherwise', () => {
    expect(getIntegrationAccountLabel({ subjectLogin: 'user@example.com', hasAccessToken: true })).toBe('user@example.com')
    const noLoginLabel = getIntegrationAccountLabel({ subjectLogin: null, hasAccessToken: true })
    expect(noLoginLabel).toBe('Подключён (без указания логина)')
    expect(noLoginLabel.toLowerCase()).not.toContain('неизвест')
    expect(getIntegrationAccountLabel({ subjectLogin: '   ', hasAccessToken: true })).toBe('Подключён (без указания логина)')
    expect(getIntegrationAccountLabel({ subjectLogin: null, hasAccessToken: false })).toBe('Токен не подключён')
    expect(getIntegrationAccountLabel({ subjectLogin: 'user@example.com', hasAccessToken: false })).toBe('user@example.com')
  })
})

describe('isSafeHttpsUrl', () => {
  it('accepts clean https URLs without credentials', () => {
    expect(isSafeHttpsUrl('https://id.example.com/access')).toBe(true)
    expect(isSafeHttpsUrl('https://example.com')).toBe(true)
    expect(isSafeHttpsUrl('https://sub.example.com/path?tab=1')).toBe(true)
  })

  it('rejects non-https schemes, userinfo, whitespace/control chars and invalid values', () => {
    for (const bad of [
      'javascript:alert(1)',
      'http://example.com/access',
      'data:text/html,1',
      '',
      '   ',
      'not a url',
      'https://user:pass@example.com/access',
      'https://user@example.com/access',
      'https://exa\nmple.com/access',
      'https://example.com/\tpath',
      ' https://example.com/access',
      'ftp://example.com/file',
    ]) {
      expect(isSafeHttpsUrl(bad)).toBe(false)
    }
    expect(isSafeHttpsUrl(null)).toBe(false)
    expect(isSafeHttpsUrl(undefined)).toBe(false)
  })
})

describe('createBlankOAuthFormValues and applyTemplateToFormValues', () => {
  it('creates blank defaults with Bearer scheme and fresh object instances', () => {
    const blank = createBlankOAuthFormValues()
    expect(blank).toEqual({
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
    })
    blank.name = 'mutated'
    expect(createBlankOAuthFormValues().name).toBe('')
  })

  it('fills template values without prefilling third-party oauthClientId (only user-owned client_id works with our callback)', () => {
    const nonManual = OAUTH_FORM_TEMPLATES.filter((t) => t.key !== 'manual')
    expect(nonManual.length).toBeGreaterThan(0)

    for (const template of nonManual) {
      const values = applyTemplateToFormValues(template.key)
      expect(values.oauthClientSecret).toBe('')
      expect(values.oauthClientId).toBe('')
      for (const [key, expected] of Object.entries(template.values)) {
        expect(values[key as keyof typeof values]).toBe(expected)
      }
      // Fields not supplied by template stay at blank defaults
      if (template.values.upstreamRedirectUri === undefined) expect(values.upstreamRedirectUri).toBe('')
      if (template.values.userInfoUrl === undefined) expect(values.userInfoUrl).toBe('')
      if (template.values.upstreamAuthScheme === undefined) expect(values.upstreamAuthScheme).toBe('Bearer')
    }

    const richTemplate = nonManual.find((t) => t.values.upstreamRedirectUri && t.values.userInfoUrl)
    if (richTemplate) {
      const values = applyTemplateToFormValues(richTemplate.key)
      expect(values.upstreamRedirectUri).toBe(richTemplate.values.upstreamRedirectUri)
      expect(values.userInfoUrl).toBe(richTemplate.values.userInfoUrl)
      expect(values.upstreamRedirectUri.length).toBeGreaterThan(0)
    }
  })

  it('resets all template fields back to blank defaults when switching to manual or unknown key', () => {
    const nonManual = OAUTH_FORM_TEMPLATES.find((t) => t.key !== 'manual' && Object.keys(t.values).length > 0)
    expect(nonManual).toBeDefined()
    if (!nonManual) return

    const filled = applyTemplateToFormValues(nonManual.key)
    expect(Object.values(filled).some((v) => v !== '' && v !== false && v !== 'Bearer')).toBe(true)

    const manual = applyTemplateToFormValues('manual')
    expect(manual).toEqual(createBlankOAuthFormValues())
    expect(manual.upstreamAuthScheme).toBe('Bearer')
    expect(manual.upstreamRedirectUri).toBe('')
    expect(manual.userInfoUrl).toBe('')
    expect(manual.providerAccessUrl).toBe('')
    expect(manual.extraAuthParams).toBe('')
    expect(manual.oauthClientId).toBe('')

    expect(applyTemplateToFormValues('does-not-exist-key')).toEqual(createBlankOAuthFormValues())
  })

  it('never carries a manually typed oauthClientSecret when switching templates', () => {
    const first = OAUTH_FORM_TEMPLATES.find((t) => t.key !== 'manual')
    const second = OAUTH_FORM_TEMPLATES.filter((t) => t.key !== 'manual')[1] ?? OAUTH_FORM_TEMPLATES[0]
    expect(first).toBeDefined()
    if (!first) return

    // Simulate user typing a secret into local form state for the first template
    const userEditedForm = { ...applyTemplateToFormValues(first.key), oauthClientSecret: 'user-typed-secret-123' }
    expect(userEditedForm.oauthClientSecret).toBe('user-typed-secret-123')

    const switched = applyTemplateToFormValues(second.key)
    expect(switched.oauthClientSecret).toBe('')

    const backToManual = applyTemplateToFormValues('manual')
    expect(backToManual.oauthClientSecret).toBe('')
  })
})

describe('mapUpstreamErrorMessage', () => {
  it('maps known codes to universal Russian phrases without brand names or env key hints', () => {
    expect(mapUpstreamErrorMessage('access_denied')).toContain('отклонён')
    expect(mapUpstreamErrorMessage('invalid_grant')).toContain('Код авторизации')
    expect(mapUpstreamErrorMessage('invalid_client')).toContain('client_id')
    expect(mapUpstreamErrorMessage('MISSING_CLIENT_ID')).toContain('Client ID')
    expect(mapUpstreamErrorMessage('MISSING_OAUTH_ENDPOINTS')).toBe(
      'Заполните Authorization URL и Token URL в параметрах OAuth или нажмите «Найти автоматически».',
    )
    expect(mapUpstreamErrorMessage('UPSTREAM_UNAUTHORIZED')).toContain('Сервис не принял токен (401)')
    expect(mapUpstreamErrorMessage('UPSTREAM_PROBE_FAILED')).toContain('Сервис')
    expect(mapUpstreamErrorMessage('UPSTREAM_REAUTH_REQUIRED')).toContain('повторной авторизации')
    expect(mapUpstreamErrorMessage('TOKEN_ENDPOINT_TRANSPORT_ERROR')).toContain('Временная ошибка связи с сервером авторизации')
    expect(mapUpstreamErrorMessage('NO_ACTIVE_ATTEMPT')).toContain('1. Получить код у провайдера')
    expect(mapUpstreamErrorMessage('ATTEMPT_CONSUMED')).toContain('уже обработана')
    expect(mapUpstreamErrorMessage('ATTEMPT_EXPIRED')).toContain('истекло')
    expect(mapUpstreamErrorMessage('SESSION_MISMATCH')).toContain('учётной записи')
    expect(mapUpstreamErrorMessage('TOKEN_EXCHANGE_FAILED')).toContain('обменять')

    const allCodes = [
      'MISSING_CLIENT_ID',
      'MISSING_OAUTH_ENDPOINTS',
      'UPSTREAM_UNAUTHORIZED',
      'UPSTREAM_PROBE_FAILED',
      'UPSTREAM_REAUTH_REQUIRED',
      'TOKEN_ENDPOINT_TRANSPORT_ERROR',
      'invalid_grant',
      'invalid_client',
      'NO_ACTIVE_ATTEMPT',
      'ATTEMPT_CONSUMED',
      'SECRET_DECRYPT_FAILED',
    ]
    for (const phrase of allCodes.map((c) => mapUpstreamErrorMessage(c))) {
      expect(phrase).toBeTruthy()
      expect(phrase).not.toContain('<')
      expect(phrase).not.toContain('SECRETS')
    }
  })

  it('shows safe token-like unknown codes in parentheses and never echoes untrusted input', () => {
    const unknownSafe = mapUpstreamErrorMessage('CUSTOM_PROVIDER_ERROR:1')
    expect(unknownSafe).toContain('(CUSTOM_PROVIDER_ERROR:1)')

    for (const evil of ['<script>alert(1)</script>', 'foo bar', 'code\nwith\nlines', 'x'.repeat(100)]) {
      const result = mapUpstreamErrorMessage(evil)
      expect(result).toBeTruthy()
      expect(result).not.toContain(evil)
      expect(result).not.toContain('<script>')
      expect(result).not.toContain('(')
    }
    expect(mapUpstreamErrorMessage('')).toBeNull()
    expect(mapUpstreamErrorMessage('   ')).toBeNull()
    expect(mapUpstreamErrorMessage(null)).toBeNull()
    expect(mapUpstreamErrorMessage(undefined)).toBeNull()
  })
})

describe('audit helpers', () => {
  it('maps known events and falls back to raw event key', () => {
    expect(getAuditEventLabel('token_issued')).toBe('Выдан токен')
    expect(getAuditEventLabel('consent_allowed')).toBe('Доступ разрешён')
    expect(getAuditEventLabel('tool_call')).toBe('Вызов ручки клиентом')
    expect(getAuditEventLabel('custom_new_event')).toBe('custom_new_event')
    expect(getAuditOutcomeBadge('ok')).toEqual({ label: 'Успех', tone: 'emerald' })
    expect(getAuditOutcomeBadge('denied').tone).toBe('amber')
    expect(getAuditOutcomeBadge('error').tone).toBe('red')
  })
})

describe('tool input schema and args helpers', () => {
  it('extracts fields with required flags, types and descriptions', () => {
    const fields = getToolInputFields({
      type: 'object',
      required: ['query'],
      properties: {
        query: { type: 'string', description: 'Поисковый запрос' },
        limit: { type: 'integer' },
      },
    })
    expect(fields).toEqual([
      { name: 'query', type: 'string', required: true, description: 'Поисковый запрос' },
      { name: 'limit', type: 'integer', required: false },
    ])
    expect(getToolInputFields(null)).toEqual([])
    expect(getToolInputFields({ properties: 'broken' })).toEqual([])
  })

  it('validates tool arguments JSON as plain object', () => {
    expect(parseToolArguments('{"a": 1}')).toEqual({ ok: true, value: { a: 1 } })
    expect(parseToolArguments('{}')).toEqual({ ok: true, value: {} })
    const bad = parseToolArguments('{broken')
    expect(bad.ok).toBe(false)
    if (!bad.ok) expect(bad.error).toContain('Некорректный JSON')
    for (const nonObject of ['[]', 'null', '"text"', '42']) {
      const parsed = parseToolArguments(nonObject)
      expect(parsed.ok).toBe(false)
    }
  })

  it('computes only changed tool fields and ignores unchanged rows', () => {
    const saved = [
      makeTool({ id: '1', name: 'a', enabled: true, isReadOnly: true }),
      makeTool({ id: '2', name: 'b', enabled: false, isReadOnly: false }),
    ]
    const untouched = [makeTool({ id: '1', name: 'a', enabled: true, isReadOnly: true }), makeTool({ id: '2', name: 'b', enabled: false, isReadOnly: false })]
    expect(computeToolUpdates(untouched, saved)).toEqual([])

    const revertedBack = [saved[0], saved[1]]
    expect(computeToolUpdates(revertedBack, saved)).toEqual([])

    const changed = [
      makeTool({ id: '1', name: 'a', enabled: false, isReadOnly: false }),
      makeTool({ id: '2', name: 'b', enabled: true, isReadOnly: false }),
    ]
    expect(computeToolUpdates(changed, saved)).toEqual([
      { id: '1', enabled: false, isReadOnly: false },
      { id: '2', enabled: true },
    ])
  })

  it('maps tool test error kinds to helpful hints', () => {
    expect(getToolTestErrorHint('upstream_auth')).toContain('токена')
    expect(getToolTestErrorHint('rate_limit')).toContain('лимит')
    expect(getToolTestErrorHint('network')).toContain('не ответил')
    expect(getToolTestErrorHint('tool_error')).toBeTruthy()
  })
})

describe('getTokenExpiryNotice', () => {
  const now = Date.parse('2026-12-25T00:00:00.000Z')
  it('warns only when expired or expiring within 14 days', () => {
    expect(getTokenExpiryNotice('2026-12-20T00:00:00.000Z', now)).toContain('истёк')
    expect(getTokenExpiryNotice('2026-12-30T00:00:00.000Z', now)).toContain('14 дней')
    expect(getTokenExpiryNotice('2027-02-25T00:00:00.000Z', now)).toBeNull()
    expect(getTokenExpiryNotice(null, now)).toBeNull()
  })
})

describe('buildCurlExample', () => {
  const mcpUrl = 'https://example.com/mcp/team-tool'
  it('uses $MCP_TOKEN placeholder by default and never embeds hidden secrets', () => {
    const cmd = buildCurlExample(mcpUrl)
    expect(cmd).toContain('"Authorization: Bearer $MCP_TOKEN"')
    expect(cmd).toContain("'https://example.com/mcp/team-tool'")
    expect(cmd).toContain('tools/list')
  })

  it('shell-quotes explicit token safely when called intentionally', () => {
    const secret = "tok'en$weird"
    const cmd = buildCurlExample(mcpUrl, secret)
    expect(cmd).not.toContain('$MCP_TOKEN')
    expect(cmd).toContain(`'Bearer tok'\\''en$weird'`)
  })
})

describe('API normalizers', () => {
  it('normalizes tools from string or object inputSchema', () => {
    const fromString = normalizeToolDto({
      id: 't1',
      name: 'tasks.list_items',
      inputSchema: '{"type":"object","properties":{}}',
      enabled: true,
      isReadOnly: true,
      lastSeenAt: '2026-12-25T00:00:00.000Z',
    })
    expect(fromString.inputSchema).toEqual({ type: 'object', properties: {} })
    expect(fromString.title).toBeNull()

    const broken = normalizeToolDto({ id: 't2', name: 'x', inputSchema: '{bad json' })
    expect(broken.inputSchema).toEqual({})
    expect(broken.lastSeenAt).toBe('')
  })

  it('normalizes grants with scopes string or array and fallback integration name', () => {
    const g = normalizeGrantDto({
      id: 'g1',
      clientId: 'public-client-1',
      clientName: 'ChatGPT',
      integrationId: 'i1',
      scopes: 'mcp:read  mcp:write mcp:read',
      createdAt: '2026-12-25T00:00:00.000Z',
    }, 'Мой инструмент')
    expect(g.scopes).toEqual(['mcp:read', 'mcp:write'])
    expect(g.integrationName).toBe('Мой инструмент')
    expect(g.revokedAt).toBeNull()

    const g2 = normalizeGrantDto({ id: 'g2', scopes: ['mcp:read'], client: { clientName: 'DCR App', clientId: 'cid' }, integration: { name: 'Tasks' } })
    expect(g2.clientName).toBe('DCR App')
    expect(g2.integrationName).toBe('Tasks')
  })

  it('normalizes clients and preserves fallback counters when API omits them', () => {
    const fallback = { id: 'c1', clientId: 'cid-1', activeGrantsCount: 3, redirectUris: ['https://chatgpt.com/a'], kind: 'preregistered' }
    const updated = normalizeClientDto({ id: 'c1', clientId: 'cid-1', clientName: 'New name', disabledAt: '2026-12-25T00:00:00.000Z' }, fallback)
    expect(updated.activeGrantsCount).toBe(3)
    expect(updated.clientName).toBe('New name')
    expect(updated.disabledAt).toBe('2026-12-25T00:00:00.000Z')
    expect(updated.redirectUris).toEqual(['https://chatgpt.com/a'])
  })

  it('merges integration DTOs without losing tool counters omitted by PATCH endpoints', () => {
    const prev = makeIntegration({ toolsCount: 13, enabledToolsCount: 7, upstreamRedirectUri: 'https://provider.example.com/code' })
    const next = { ...prev, enabled: false, toolsCount: undefined, enabledToolsCount: undefined }
    const merged = mergeIntegrationDto(prev, next)
    expect(merged.enabled).toBe(false)
    expect(merged.toolsCount).toBe(13)
    expect(merged.enabledToolsCount).toBe(7)
    expect(merged.upstreamRedirectUri).toBe('https://provider.example.com/code')
    expect(mergeIntegrationDto(prev, next, { toolsCount: 10, enabledToolsCount: 4 }).enabledToolsCount).toBe(4)
  })

  it('parses redirect URI lines without duplicates', () => {
    expect(parseRedirectUrisLines(' https://a.example/cb \n\nhttps://a.example/cb\r\nhttps://b.example/cb ')).toEqual([
      'https://a.example/cb',
      'https://b.example/cb',
    ])
  })
})

describe('reapplyLocalToolEdits', () => {
  const saved = [
    makeTool({ id: '1', name: 'read.a', enabled: true, isReadOnly: true }),
    makeTool({ id: '2', name: 'write.b', enabled: false, isReadOnly: false }),
    makeTool({ id: '3', name: 'removed.c', enabled: false, isReadOnly: true }),
  ]

  it('reapplies unsaved local edits over fresh server tools and keeps stillDirty true', () => {
    const localEdits = [
      makeTool({ id: '1', name: 'read.a', enabled: false, isReadOnly: true }),
      makeTool({ id: '2', name: 'write.b', enabled: true, isReadOnly: true }),
      saved[2],
    ]
    const nextServerTools = [
      makeTool({ id: '1', name: 'read.a', enabled: true, isReadOnly: true, description: 'updated from server' }),
      makeTool({ id: '2', name: 'write.b', enabled: false, isReadOnly: false }),
      makeTool({ id: '4', name: 'new.d', enabled: true, isReadOnly: true }),
    ]

    const res = reapplyLocalToolEdits(nextServerTools, localEdits, saved)
    expect(res.stillDirty).toBe(true)
    expect(res.mergedTools).toHaveLength(3)
    expect(res.mergedTools[0]).toMatchObject({ id: '1', enabled: false, description: 'updated from server' })
    expect(res.mergedTools[1]).toMatchObject({ id: '2', enabled: true, isReadOnly: true })
    expect(res.mergedTools[2]).toMatchObject({ id: '4', enabled: true })
  })

  it('does not touch rows without local edits and clears dirty when server already matches', () => {
    const localEdits = [makeTool({ id: '1', name: 'read.a', enabled: false, isReadOnly: true }), saved[1], saved[2]]
    const nextServerSame = [saved[0], saved[1]]
    const res1 = reapplyLocalToolEdits(nextServerSame, localEdits, saved)
    expect(res1.mergedTools).toEqual([makeTool({ id: '1', name: 'read.a', enabled: false, isReadOnly: true }), saved[1]])
    expect(res1.stillDirty).toBe(true)

    const nextServerMatchesLocal = [makeTool({ id: '1', name: 'read.a', enabled: false, isReadOnly: true }), saved[1]]
    const res2 = reapplyLocalToolEdits(nextServerMatchesLocal, localEdits, saved)
    expect(res2.stillDirty).toBe(false)
    expect(computeToolUpdates(res2.mergedTools, nextServerMatchesLocal)).toEqual([])
  })

  it('returns clean server tools unchanged when there are no local edits', () => {
    const nextServerTools = [makeTool({ id: '9', name: 'fresh', enabled: false, isReadOnly: false })]
    const res = reapplyLocalToolEdits(nextServerTools, saved, saved)
    expect(res).toEqual({ mergedTools: nextServerTools, stillDirty: false })
  })
})

describe('tool test result formatting and error detection', () => {
  it('detects result.isError=true inside ok:true response and extracts plain content text', () => {
    const view = summarizeToolTestResponse({
      ok: true,
      durationMs: 42,
      result: {
        isError: true,
        content: [
          { type: 'text', text: 'Поиск только по периоду не поддерживается.' },
          { type: 'text', text: 'Добавьте дополнительный фильтр.' },
        ],
      },
    })
    expect(view.ok).toBe(false)
    expect(view.isToolError).toBe(true)
    expect(view.errorText).toBe('Поиск только по периоду не поддерживается.\n\nДобавьте дополнительный фильтр.')
    expect(view.errorText).not.toContain('"text"')
    expect(view.displayText).toContain('Поиск только по периоду')
    expect(view.rawJsonText).toContain('"isError": true')
    expect(view.durationMs).toBe(42)
  })

  it('formats text content cleanly and pretty-prints embedded JSON without literal \\n or \\"', () => {
    const jsonInsideText = JSON.stringify({ items: [{ id: 'm1', title: 'Привет' }] })
    const view = summarizeToolTestResponse({
      ok: true,
      durationMs: 15,
      result: { content: [{ type: 'text', text: jsonInsideText }] },
    })
    expect(view.ok).toBe(true)
    expect(view.isToolError).toBe(false)
    expect(view.displayText).toContain('"title": "Привет"')
    expect(view.displayText).toContain('\n  "items"')
    expect(view.displayText).not.toContain('\\"')
    expect(view.rawJsonText).toContain('\\"title\\"')
  })

  it('returns plain text content as plain text (not JSON-quoted string)', () => {
    const text = formatToolResultForDisplay({ content: [{ type: 'text', text: 'Элементы: A, B' }] })
    expect(text).toBe('Элементы: A, B')
  })

  it('falls back to structuredContent when content text is absent, and to full JSON otherwise', () => {
    expect(formatToolResultForDisplay({ content: [], structuredContent: { count: 3 } })).toBe('{\n  "count": 3\n}')
    expect(formatToolResultForDisplay({ isError: false, content: [] })).toContain('"isError"')
  })

  it('handles ok:false API result with kind hint', () => {
    const view = summarizeToolTestResponse({ ok: false, error: 'Токен внешнего сервиса отклонён', kind: 'upstream_auth', durationMs: 5 })
    expect(view.ok).toBe(false)
    expect(view.errorText).toBe('Токен внешнего сервиса отклонён')
    expect(view.kind).toBe('upstream_auth')
  })
})

describe('consent preselection helper from @/lib/mcp/scopes', () => {
  it('selects intersection of requested and defaults (requested first, defaults second), or all requested when empty intersection', () => {
    expect(getPreselectedConsentScopes(['mcp:read', 'mcp:write'], 'mcp:read')).toEqual(['mcp:read'])
    expect(getPreselectedConsentScopes(['mcp:write'], 'mcp:read')).toEqual(['mcp:write'])
    expect(getPreselectedConsentScopes(['mcp:read', 'mcp:write'], 'mcp:read mcp:write').sort()).toEqual(['mcp:read', 'mcp:write'])
    expect(getPreselectedConsentScopes(['mcp:read'], '')).toEqual(['mcp:read'])
  })
})

describe('filterActiveGrantsList', () => {
  it('excludes revoked and expired grants but keeps open-ended and future ones', () => {
    const now = Date.parse('2026-12-25T12:00:00.000Z')
    const base: SafeGrantDto = {
      id: 'g1', clientName: 'c', clientId: 'cid', integrationId: 'i', integrationName: 'MCP', scopes: ['mcp:read'],
      subjectEmail: 'a@b.c', createdAt: '2026-12-25T00:00:00.000Z', lastUsedAt: null, revokedAt: null, expiresAt: null,
    }
    const list = filterActiveGrantsList([
      { ...base, id: 'open' },
      { ...base, id: 'future', expiresAt: '2026-12-25T12:15:00.000Z' },
      { ...base, id: 'expired', expiresAt: '2026-12-25T11:59:00.000Z' },
      { ...base, id: 'exact-now', expiresAt: '2026-12-25T12:00:00.000Z' },
      { ...base, id: 'revoked', revokedAt: '2026-12-25T01:00:00.000Z' },
    ], now)
    expect(list.map((g) => g.id)).toEqual(['open', 'future'])
  })
})
