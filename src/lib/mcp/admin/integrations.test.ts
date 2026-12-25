import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ZodError } from 'zod'
import { decryptSecret } from '@/lib/mcp/crypto'
import { SLUG_REGEX } from './validation'

vi.mock('@/lib/prisma', async () => {
  const mod = await import('./inMemoryPrismaMock')
  return { prisma: mod.getPrismaHarness().prismaMock }
})

import { getPrismaHarness } from './inMemoryPrismaMock'
import {
  createIntegration,
  disconnectUpstream,
  getIntegrationDetails,
  updateIntegration,
  updateIntegrationTools,
} from './integrations'
import { testCallIntegrationTool } from './tools'
import { AdminServiceError } from './errors'
import type { GetUpstreamTokenFn, ToolTestCallResult } from '@/lib/mcp/types'

const harness = getPrismaHarness()
const NEXTAUTH_SECRET_TEST = 'admin-unit-test-nextauth-secret-32-chars'
const savedEnv = {
  MCP_SECRETS_KEY: process.env.MCP_SECRETS_KEY,
  NEXTAUTH_SECRET: process.env.NEXTAUTH_SECRET,
  MCP_OAUTH_ISSUER: process.env.MCP_OAUTH_ISSUER,
  NEXT_PUBLIC_SITE_URL: process.env.NEXT_PUBLIC_SITE_URL,
  NEXTAUTH_URL: process.env.NEXTAUTH_URL,
}

beforeEach(() => {
  harness.reset()
  delete process.env.MCP_SECRETS_KEY
  process.env.NEXTAUTH_SECRET = NEXTAUTH_SECRET_TEST
  process.env.MCP_OAUTH_ISSUER = 'https://selickiy.space'
  delete process.env.NEXT_PUBLIC_SITE_URL
  delete process.env.NEXTAUTH_URL
})

afterEach(() => {
  delete process.env.MCP_SECRETS_KEY
})

afterAll(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

describe('MCP admin integration services', () => {
  it('PATCH integration preserves empty secret, rotates new secret, clears with clearClientSecret, never leaks *Enc', async () => {
    harness.seed('mcpIntegration', {
      id: 'int-1',
      slug: 'mail',
      name: 'Почта',
      oauthClientSecretEnc: 'enc-secret-marker-111',
      accessTokenEnc: 'enc-access-marker-222',
      refreshTokenEnc: 'enc-refresh-marker-333',
    })

    const r1 = await updateIntegration('int-1', { name: '  Почта обновлена  ', oauthClientSecret: '' })
    expect(harness.tables.mcpIntegration[0].oauthClientSecretEnc).toBe('enc-secret-marker-111')
    expect(r1.integration.name).toBe('Почта обновлена')
    expect(r1.integration.hasClientSecret).toBe(true)
    expect(r1.integration.hasAccessToken).toBe(true)
    expect(r1.integration.hasRefreshToken).toBe(true)
    const json1 = JSON.stringify(r1.integration)
    expect(json1).not.toContain('enc-secret-marker-111')
    expect(json1).not.toContain('enc-access-marker-222')
    expect(json1).not.toContain('enc-refresh-marker-333')
    expect('oauthClientSecretEnc' in r1.integration).toBe(false)
    expect('accessTokenEnc' in r1.integration).toBe(false)
    expect('preset' in r1.integration).toBe(false)

    await updateIntegration('int-1', { oauthClientSecret: '    ' })
    expect(harness.tables.mcpIntegration[0].oauthClientSecretEnc).toBe('enc-secret-marker-111')

    const r2 = await updateIntegration('int-1', { oauthClientSecret: '  fresh-plain-secret  ' })
    const storedEnc = String(harness.tables.mcpIntegration[0].oauthClientSecretEnc)
    expect(storedEnc.startsWith('v1.')).toBe(true)
    expect(decryptSecret(storedEnc)).toBe('fresh-plain-secret')
    expect(JSON.stringify(r2.integration)).not.toContain('fresh-plain-secret')

    const r3 = await updateIntegration('int-1', {
      oauthClientSecret: 'ignored-due-to-clear',
      clearClientSecret: true,
    })
    expect(harness.tables.mcpIntegration[0].oauthClientSecretEnc).toBeNull()
    expect(r3.integration.hasClientSecret).toBe(false)

    await expect(updateIntegration('missing-id', { name: 'X' })).rejects.toMatchObject({
      status: 404,
      code: 'NOT_FOUND',
    })
  })

  it('PATCH integration validates URLs, SSRF and defaultScopes', async () => {
    harness.seed('mcpIntegration', {
      id: 'int-1',
      slug: 'custom',
      name: 'Custom',
      upstreamUrl: 'https://93.184.216.34/mcp',
      allowPrivateUpstream: false,
    })

    await expect(
      updateIntegration('int-1', { authorizeUrl: 'http://evil.com/authorize' }),
    ).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' })
    await expect(
      updateIntegration('int-1', { tokenUrl: 'https://user:pw@93.184.216.34/token' }),
    ).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' })
    await expect(
      updateIntegration('int-1', { upstreamUrl: 'http://169.254.169.254/latest/meta-data' }),
    ).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' })

    // Loopback OAuth URL allowed outside production, but http on non-loopback forbidden even in dev
    await updateIntegration('int-1', { authorizeUrl: 'http://localhost:9999/auth' })
    expect(harness.tables.mcpIntegration[0].authorizeUrl).toBe('http://localhost:9999/auth')
    await expect(
      updateIntegration('int-1', { tokenUrl: 'http://192.168.1.50/token' }),
    ).rejects.toMatchObject({ status: 400 })

    const scopes = await updateIntegration('int-1', { defaultScopes: 'openid admin' })
    expect(scopes.integration.defaultScopes).toBe('mcp:read')
    const scopes2 = await updateIntegration('int-1', { defaultScopes: 'mcp:write mcp:read' })
    expect(scopes2.integration.defaultScopes).toBe('mcp:write mcp:read')

    await expect(
      updateIntegration('int-1', { upstreamUrl: 'https://10.0.0.5/mcp', allowPrivateUpstream: false }),
    ).rejects.toMatchObject({ status: 400 })
  })

  it('PATCH resets the 4 new fields on explicit empty string, preserves them when omitted, keeps slug unchanged', async () => {
    harness.seed('mcpIntegration', {
      id: 'int-1',
      slug: 'stable-slug',
      name: 'Tool',
      upstreamUrl: 'https://93.184.216.34/mcp',
      upstreamRedirectUri: 'https://oauth.example.com/verification_code',
      userInfoUrl: 'https://93.184.216.34/userinfo',
      providerAccessUrl: 'https://provider.example.com/settings',
      extraAuthParams: 'access_type=offline',
    })

    const r1 = await updateIntegration('int-1', {
      name: 'Renamed',
      slug: 'should-not-change',
      upstreamScopes: 'docs:read',
    } as Record<string, unknown>)
    expect(r1.integration.slug).toBe('stable-slug')
    expect(r1.integration.upstreamRedirectUri).toBe('https://oauth.example.com/verification_code')
    expect(r1.integration.userInfoUrl).toBe('https://93.184.216.34/userinfo')
    expect(r1.integration.providerAccessUrl).toBe('https://provider.example.com/settings')
    expect(r1.integration.extraAuthParams).toBe('access_type=offline')
    expect(r1.integration.upstreamScopes).toBe('docs:read')

    const r2 = await updateIntegration('int-1', { upstreamRedirectUri: '', userInfoUrl: '' })
    expect(r2.integration.upstreamRedirectUri).toBe('')
    expect(r2.integration.userInfoUrl).toBe('')
    expect(harness.tables.mcpIntegration[0].upstreamRedirectUri).toBe('')
    expect(harness.tables.mcpIntegration[0].userInfoUrl).toBe('')
    expect(r2.integration.providerAccessUrl).toBe('https://provider.example.com/settings')
    expect(r2.integration.extraAuthParams).toBe('access_type=offline')

    const r3 = await updateIntegration('int-1', { providerAccessUrl: '', extraAuthParams: '' })
    expect(r3.integration.providerAccessUrl).toBe('')
    expect(r3.integration.extraAuthParams).toBe('')

    const r4 = await updateIntegration('int-1', {
      upstreamRedirectUri: '  https://oauth.example.com/code  ',
      userInfoUrl: 'http://127.0.0.1:8080/userinfo',
      providerAccessUrl: 'https://provider.example.com/settings/apps',
      extraAuthParams: 'access_type=offline\nprompt=consent',
    })
    expect(r4.integration.upstreamRedirectUri).toBe('https://oauth.example.com/code')
    expect(r4.integration.userInfoUrl).toBe('http://127.0.0.1:8080/userinfo')
    expect(r4.integration.providerAccessUrl).toBe('https://provider.example.com/settings/apps')
    expect(r4.integration.extraAuthParams).toBe('access_type=offline\nprompt=consent')
  })

  it('PATCH tools rejects foreign integration tool ids atomically and sets customized=true on success', async () => {
    harness.seed('mcpIntegration', { id: 'int-a', slug: 'a', name: 'A' })
    harness.seed('mcpIntegration', { id: 'int-b', slug: 'b', name: 'B' })
    harness.seed('mcpTool', {
      id: 'tool-1',
      integrationId: 'int-a',
      name: 'b_tool',
      enabled: false,
      isReadOnly: false,
      inputSchemaJson: '{"type":"object","properties":{"q":{"type":"string"}}}',
    })
    harness.seed('mcpTool', {
      id: 'tool-2',
      integrationId: 'int-a',
      name: 'a_tool',
      enabled: true,
      isReadOnly: true,
      inputSchemaJson: '{broken',
    })
    harness.seed('mcpTool', {
      id: 'tool-foreign',
      integrationId: 'int-b',
      name: 'foreign_tool',
      enabled: false,
    })

    await expect(
      updateIntegrationTools('int-a', {
        updates: [
          { id: 'tool-1', enabled: true },
          { id: 'tool-foreign', enabled: true },
        ],
      }),
    ).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' })

    const t1AfterFail = harness.tables.mcpTool.find((t) => t.id === 'tool-1')!
    const tForeignAfterFail = harness.tables.mcpTool.find((t) => t.id === 'tool-foreign')!
    expect(t1AfterFail.enabled).toBe(false)
    expect(t1AfterFail.customized).toBe(false)
    expect(tForeignAfterFail.enabled).toBe(false)
    expect(tForeignAfterFail.customized).toBe(false)

    const result = await updateIntegrationTools('int-a', {
      updates: [
        { id: 'tool-1', enabled: true, isReadOnly: true },
        { id: 'tool-2', enabled: true },
      ],
    })

    expect(result.tools.map((t) => t.name)).toEqual(['a_tool', 'b_tool'])
    const toolA = result.tools.find((t) => t.id === 'tool-1')!
    const toolB = result.tools.find((t) => t.id === 'tool-2')!
    expect(toolA.enabled).toBe(true)
    expect(toolA.isReadOnly).toBe(true)
    expect(toolA.customized).toBe(true)
    expect(toolA.inputSchema).toEqual({
      type: 'object',
      properties: { q: { type: 'string' } },
    })
    expect(toolB.enabled).toBe(true)
    expect(toolB.customized).toBe(true)
    expect(toolB.inputSchema).toEqual({})
    expect('inputSchemaJson' in toolA).toBe(false)
    expect(harness.tables.mcpTool.find((t) => t.id === 'tool-foreign')!.customized).toBe(false)
  })

  it('test-call passes args into deps.testCallTool and returns result as-is (including ok: false)', async () => {
    const getUpstreamToken: GetUpstreamTokenFn = async () => ({
      ok: true,
      accessToken: 'upstream-token',
    })
    const fakeResult: ToolTestCallResult = {
      ok: false,
      error: 'Ручка вернула ошибку валидации',
      durationMs: 17,
      kind: 'tool_error',
    }
    const testCallTool = vi.fn(async () => fakeResult)

    const result = await testCallIntegrationTool(
      'int-1',
      { toolName: 'mail.search_messages', arguments: { query: 'from:ivan', limit: 10 } },
      { getValidUpstreamToken: getUpstreamToken, testCallTool },
    )

    expect(testCallTool).toHaveBeenCalledTimes(1)
    expect(testCallTool).toHaveBeenCalledWith({
      integrationId: 'int-1',
      toolName: 'mail.search_messages',
      args: { query: 'from:ivan', limit: 10 },
      getUpstreamToken,
    })
    expect(result).toBe(fakeResult)
    expect(result.ok).toBe(false)

    await testCallIntegrationTool('int-1', { toolName: 'mail.list_folders' }, {
      getValidUpstreamToken: getUpstreamToken,
      testCallTool,
    })
    expect(testCallTool).toHaveBeenLastCalledWith(
      expect.objectContaining({ args: {} }),
    )

    await expect(
      testCallIntegrationTool('int-1', { toolName: 'x', arguments: ['not-an-object'] }, {
        getValidUpstreamToken: getUpstreamToken,
        testCallTool,
      }),
    ).rejects.toBeInstanceOf(ZodError)
    await expect(
      testCallIntegrationTool('int-1', { toolName: '' }, {
        getValidUpstreamToken: getUpstreamToken,
        testCallTool,
      }),
    ).rejects.toBeInstanceOf(ZodError)
    expect(testCallTool).toHaveBeenCalledTimes(2)
  })

  it('POST createIntegration saves all universal fields and encrypted secret in one call without preset', async () => {
    const res = await createIntegration({
      preset: 'yandex-mail', // legacy key must be ignored/stripped
      name: '  Задачи Альфа  ',
      slug: 'tasks-alpha',
      description: 'Задачи команды',
      oauthClientId: '  client-id-123  ',
      oauthClientSecret: '  plain-oauth-secret-42  ',
      upstreamUrl: 'https://93.184.216.34/mcp',
      authorizeUrl: 'https://93.184.216.34/authorize',
      tokenUrl: 'https://93.184.216.34/token',
      upstreamScopes: '  docs:read docs:write  ',
      upstreamRedirectUri: '  https://oauth.example.com/verification_code  ',
      userInfoUrl: 'https://93.184.216.34/userinfo',
      extraAuthParams: 'access_type=offline\nprompt=consent',
      providerAccessUrl: 'https://provider.example.com/settings/apps',
      loginHint: '  owner@example.com  ',
      forceConfirm: true,
      defaultScopes: 'mcp:write',
    } as Record<string, unknown>)

    const dto = res.integration
    expect(dto.name).toBe('Задачи Альфа')
    expect(dto.slug).toBe('tasks-alpha')
    expect(dto.description).toBe('Задачи команды')
    expect(dto.enabled).toBe(false) // default false on POST
    expect(dto.upstreamAuthScheme).toBe('Bearer') // default Bearer on POST
    expect(dto.oauthClientId).toBe('client-id-123')
    expect(dto.hasClientSecret).toBe(true)
    expect(dto.upstreamScopes).toBe('docs:read docs:write')
    expect(dto.upstreamRedirectUri).toBe('https://oauth.example.com/verification_code')
    expect(dto.userInfoUrl).toBe('https://93.184.216.34/userinfo')
    expect(dto.extraAuthParams).toBe('access_type=offline\nprompt=consent')
    expect(dto.providerAccessUrl).toBe('https://provider.example.com/settings/apps')
    expect(dto.loginHint).toBe('owner@example.com')
    expect(dto.forceConfirm).toBe(true)
    expect(dto.allowPrivateUpstream).toBe(false)
    expect(dto.defaultScopes).toBe('mcp:write')
    expect('preset' in dto).toBe(false)
    expect(JSON.stringify(dto)).not.toContain('plain-oauth-secret-42')

    const row = harness.tables.mcpIntegration[0]
    expect('preset' in row).toBe(false)
    const enc = String(row.oauthClientSecretEnc)
    expect(enc.startsWith('v1.')).toBe(true)
    expect(enc).not.toBe('plain-oauth-secret-42')
    expect(enc).not.toContain('plain-oauth-secret-42')
    expect(decryptSecret(enc)).toBe('plain-oauth-secret-42')

    // Private IP integration with allowPrivateUpstream: true saves both upstreamUrl and userInfoUrl
    const priv = await createIntegration({
      name: 'Локальный контур',
      upstreamUrl: 'https://10.1.2.3/mcp',
      userInfoUrl: 'https://10.1.2.3/userinfo',
      allowPrivateUpstream: true,
      enabled: true,
    })
    expect(priv.integration.allowPrivateUpstream).toBe(true)
    expect(priv.integration.userInfoUrl).toBe('https://10.1.2.3/userinfo')
    expect(priv.integration.enabled).toBe(true)
    expect(priv.integration.oauthClientId).toBe('')
    expect(priv.integration.upstreamScopes).toBe('')
    expect(priv.integration.hasClientSecret).toBe(false)
  })

  it('createIntegration generates unique slugs and rejects duplicates and invalid input', async () => {
    const c1 = await createIntegration({
      name: 'Мой сервис',
      upstreamUrl: 'https://93.184.216.34/mcp',
    })
    const c2 = await createIntegration({
      name: 'Мой сервис',
      upstreamUrl: 'https://93.184.216.34/mcp',
    })
    expect(SLUG_REGEX.test(c1.integration.slug)).toBe(true)
    expect(SLUG_REGEX.test(c2.integration.slug)).toBe(true)
    expect(c1.integration.slug).not.toBe(c2.integration.slug)
    expect(c1.integration.upstreamAuthScheme).toBe('Bearer')
    expect(c1.integration.enabled).toBe(false)
    expect('preset' in c1.integration).toBe(false)

    await expect(
      createIntegration({
        name: 'Duplicate',
        slug: c1.integration.slug,
        upstreamUrl: 'https://93.184.216.34/mcp',
      }),
    ).rejects.toMatchObject({ status: 409, code: 'CONFLICT' })

    await expect(
      createIntegration({ name: '   ', upstreamUrl: 'https://93.184.216.34/mcp' }),
    ).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' })
    await expect(
      createIntegration({ upstreamUrl: 'https://93.184.216.34/mcp' }),
    ).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' })
    await expect(
      createIntegration({ name: 'No URL' }),
    ).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' })

    await expect(
      createIntegration({
        name: 'SSRF',
        upstreamUrl: 'http://169.254.169.254/latest/meta-data',
      }),
    ).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' })

    await expect(
      createIntegration({
        name: 'Bad slug',
        slug: 'Bad_Slug!',
        upstreamUrl: 'https://93.184.216.34/mcp',
      }),
    ).rejects.toBeInstanceOf(AdminServiceError)
  })

  it('rejects SSRF/unsafe userInfoUrl, providerAccessUrl, upstreamRedirectUri, extraAuthParams and accepts valid ones', async () => {
    const base = { name: 'SecTest', upstreamUrl: 'https://93.184.216.34/mcp' }

    const badInputs: Array<Record<string, unknown>> = [
      { userInfoUrl: 'http://169.254.169.254/user' },
      { userInfoUrl: 'https://169.254.169.254/user' },
      { userInfoUrl: 'https://10.0.0.5/internal', allowPrivateUpstream: false },
      { userInfoUrl: 'http://192.168.1.10/user', allowPrivateUpstream: true }, // non-loopback http
      { userInfoUrl: 'https://user:pw@93.184.216.34/user' },
      { userInfoUrl: 'https://93.184.216.34/user#' },
      { userInfoUrl: 'https://93.184.216.34/user#frag' },
      { userInfoUrl: 'javascript:alert(1)' },
      { providerAccessUrl: 'javascript:alert(1)' },
      { providerAccessUrl: 'http://insecure.example' },
      { providerAccessUrl: 'https://user:pw@provider.example.com/settings' },
      { providerAccessUrl: 'https://provider.example.com/a b' },
      { upstreamRedirectUri: 'https://oauth.example.com/cb#' },
      { upstreamRedirectUri: 'https://oauth.example.com/cb#frag' },
      { upstreamRedirectUri: 'https://user:pw@oauth.example.com/cb' },
      { upstreamRedirectUri: 'http://evil.example.com/cb' },
      { extraAuthParams: 'noequals' },
      { extraAuthParams: 'redirect_uri=https://evil.example.com/cb' },
      { extraAuthParams: 'access_type=offline\nclient_id=evil' },
      { extraAuthParams: 'scope=admin' },
      { extraAuthParams: Array.from({ length: 21 }, (_, i) => `k${i}=v`).join('\n') },
      { authorizeUrl: 'https://93.184.216.34/auth#' },
      { authorizeUrl: 'javascript:alert(1)' },
    ]

    for (const extra of badInputs) {
      await expect(createIntegration({ ...base, ...extra })).rejects.toMatchObject({
        status: 400,
        code: 'VALIDATION_ERROR',
      })
    }
    expect(harness.tables.mcpIntegration).toHaveLength(0)

    // Same validation applies on PATCH
    harness.seed('mcpIntegration', {
      id: 'int-sec',
      slug: 'sec',
      name: 'Sec',
      upstreamUrl: 'https://93.184.216.34/mcp',
      allowPrivateUpstream: false,
    })
    for (const extra of badInputs) {
      await expect(updateIntegration('int-sec', extra)).rejects.toMatchObject({
        status: 400,
        code: 'VALIDATION_ERROR',
      })
    }
    expect(harness.tables.mcpIntegration[0].userInfoUrl).toBe('')

    const ok = await createIntegration({
      ...base,
      userInfoUrl: 'http://127.0.0.1:8080/userinfo',
      providerAccessUrl: 'https://provider.example.com/settings/apps',
      extraAuthParams: 'access_type=offline\nprompt=consent',
      upstreamRedirectUri: 'https://oauth.example.com/verification_code',
    })
    expect(ok.integration.userInfoUrl).toBe('http://127.0.0.1:8080/userinfo')
    expect(ok.integration.providerAccessUrl).toBe('https://provider.example.com/settings/apps')
    expect(ok.integration.extraAuthParams).toBe('access_type=offline\nprompt=consent')
  })

  it('getIntegrationDetails and disconnectUpstream return clean DTOs without secrets', async () => {
    harness.seed('mcpIntegration', {
      id: 'int-1',
      slug: 'mail',
      name: 'Mail',
      accessTokenEnc: 'super-secret-access-enc',
      refreshTokenEnc: 'super-secret-refresh-enc',
      subjectLogin: 'user@yandex.ru',
      credentialStatus: 'active',
      credentialsVersion: 3,
    })
    harness.seed('mcpTool', { id: 't1', integrationId: 'int-1', name: 'zeta' })
    harness.seed('mcpTool', { id: 't2', integrationId: 'int-1', name: 'alpha' })

    const details = await getIntegrationDetails('int-1')
    expect(details.tools.map((t) => t.name)).toEqual(['alpha', 'zeta'])
    expect(details.integration.mcpUrl).toBe('https://selickiy.space/mcp/mail')
    expect(details.integration.resourceMetadataUrl).toBe(
      'https://selickiy.space/.well-known/oauth-protected-resource/mcp/mail',
    )
    expect(details.tools[0].lastSeenAt).toBeTruthy()
    expect(JSON.stringify(details)).not.toContain('super-secret-access-enc')

    const disc = await disconnectUpstream('int-1')
    expect(disc.integration.hasAccessToken).toBe(false)
    expect(disc.integration.hasRefreshToken).toBe(false)
    expect(disc.integration.credentialStatus).toBe('disconnected')
    const row = harness.tables.mcpIntegration[0]
    expect(row.accessTokenEnc).toBeNull()
    expect(row.refreshTokenEnc).toBeNull()
    expect(row.tokenExpiresAt).toBeNull()
    expect(row.credentialsVersion).toBe(4)
  })
})
