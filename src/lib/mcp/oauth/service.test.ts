import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { McpOAuthClient } from '@/generated/prisma/client'
import { hashToken } from '@/lib/mcp/crypto'

const mocks = vi.hoisted(() => ({
  prisma: {
    siteSetting: { findUnique: vi.fn() },
    mcpOAuthClient: {
      findUnique: vi.fn(),
      create: vi.fn(),
      count: vi.fn(),
      deleteMany: vi.fn(),
    },
    mcpOAuthGrant: {
      findUnique: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    mcpAuthorizationCode: {
      findUnique: vi.fn(),
      updateMany: vi.fn(),
    },
    mcpToken: {
      findUnique: vi.fn(),
      create: vi.fn(),
      updateMany: vi.fn(),
    },
    $transaction: vi.fn(),
  },
  checkIpRateLimit: vi.fn(),
  checkRateLimit: vi.fn(),
  recordAuditEvent: vi.fn(),
}))

vi.mock('@/lib/prisma', () => ({ prisma: mocks.prisma }))
vi.mock('@/lib/mcp/rateLimit', () => ({
  checkIpRateLimit: mocks.checkIpRateLimit,
  checkRateLimit: mocks.checkRateLimit,
}))
vi.mock('@/lib/mcp/audit', () => ({ recordAuditEvent: mocks.recordAuditEvent }))

import {
  handleRegisterRequest,
  handleRevokeRequest,
  handleTokenRequest,
} from './service'
import { POST as tokenRoutePost } from '@/app/oauth/token/route'
import { POST as registerRoutePost } from '@/app/oauth/register/route'
import { POST as revokeRoutePost } from '@/app/oauth/revoke/route'

const ORIGINAL_ISSUER = process.env.MCP_OAUTH_ISSUER
const REDIRECT_URI = 'https://chatgpt.com/connector_platform/oauth/redirect_test'
const RESOURCE = 'https://selickiy.space/mcp/yandex-mail'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>

function makeClient(overrides: Partial<McpOAuthClient> = {}): McpOAuthClient {
  const now = new Date('2026-12-25T10:00:00.000Z')
  return {
    id: 'client-pk-1',
    clientId: 'client-public-1',
    kind: 'dcr',
    clientName: 'ChatGPT',
    redirectUris: JSON.stringify([REDIRECT_URI]),
    tokenEndpointAuthMethod: 'none',
    clientSecretHash: null,
    clientIdIssuedAt: now,
    disabledAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

function makeWorld(input: {
  clients: McpOAuthClient[]
  grantOverrides?: Row
  codeOverrides?: Row
  seedTokens?: Row[]
}) {
  const clients = input.clients
  const grant: Row = {
    id: 'grant-1',
    clientRefId: clients[0]?.id ?? 'client-pk-1',
    integrationId: 'int-1',
    subjectEmail: 'admin@example.com',
    scopes: 'mcp:read mcp:write',
    resource: RESOURCE,
    redirectUri: REDIRECT_URI,
    expiresAt: null,
    revokedAt: null,
    lastUsedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...input.grantOverrides,
  }

  const code: Row | null = input.codeOverrides
    ? {
        id: 'code-1',
        clientRefId: clients[0]?.id ?? 'client-pk-1',
        grantId: grant.id,
        integrationId: 'int-1',
        redirectUri: REDIRECT_URI,
        codeChallenge: 'placeholder',
        scopes: 'mcp:read mcp:write',
        resource: RESOURCE,
        subjectEmail: 'admin@example.com',
        expiresAt: new Date(Date.now() + 300_000),
        consumedAt: null,
        createdAt: new Date(),
        ...input.codeOverrides,
      }
    : null

  const tokens: Row[] = (input.seedTokens ?? []).map((t) => ({ ...t }))
  const grantsById: Record<string, Row> = { [grant.id]: grant }
  for (const t of tokens) {
    if (t.grantId && !grantsById[t.grantId]) {
      grantsById[t.grantId] = { ...grant, id: t.grantId, clientRefId: t.clientRefId }
    }
  }

  const clientByPk = (pk: string) => clients.find((c) => c.id === pk) ?? null

  const matchTokenWhere = (row: Row, where: Row): boolean => {
    if (where.id !== undefined && row.id !== where.id) return false
    if (where.tokenHash !== undefined && row.tokenHash !== where.tokenHash) return false
    if (where.grantId !== undefined && row.grantId !== where.grantId) return false
    if (where.familyId !== undefined && row.familyId !== where.familyId) return false
    if (where.codeId !== undefined && row.codeId !== where.codeId) return false
    if ('usedAt' in where && where.usedAt === null && row.usedAt !== null) return false
    if ('revokedAt' in where && where.revokedAt === null && row.revokedAt !== null) return false
    if (where.expiresAt?.gt && !(row.expiresAt.getTime() > where.expiresAt.gt.getTime())) return false
    return true
  }

  mocks.prisma.mcpOAuthClient.findUnique.mockImplementation(async ({ where }: Row) => {
    if (where.clientId) return clients.find((c) => c.clientId === where.clientId) ?? null
    if (where.id) return clientByPk(where.id)
    return null
  })

  mocks.prisma.mcpOAuthGrant.findUnique.mockImplementation(async ({ where }: Row) => {
    const target = grantsById[where.id]
    return target ? { ...target } : null
  })

  mocks.prisma.mcpOAuthGrant.update.mockImplementation(async ({ where, data }: Row) => {
    const target = grantsById[where.id]
    if (target) Object.assign(target, data)
    return target ? { ...target } : null
  })

  mocks.prisma.mcpOAuthGrant.updateMany.mockImplementation(async ({ where, data }: Row) => {
    let count = 0
    for (const g of Object.values(grantsById)) {
      if (where.id !== undefined && g.id !== where.id) continue
      if ('revokedAt' in where && where.revokedAt === null && g.revokedAt !== null) continue
      Object.assign(g, data)
      count += 1
    }
    return { count }
  })

  mocks.prisma.mcpAuthorizationCode.findUnique.mockImplementation(async ({ where }: Row) => {
    if (!code) return null
    if (where.codeHash !== undefined && code.codeHash !== where.codeHash) return null
    if (where.id !== undefined && code.id !== where.id) return null
    return { ...code, grant: { ...(grantsById[code.grantId] ?? grant) }, client: clientByPk(code.clientRefId) }
  })

  mocks.prisma.mcpAuthorizationCode.updateMany.mockImplementation(async ({ where, data }: Row) => {
    if (!code) return { count: 0 }
    if (where.id !== undefined && code.id !== where.id) return { count: 0 }
    if ('consumedAt' in where && where.consumedAt === null && code.consumedAt !== null) return { count: 0 }
    if (where.expiresAt?.gt && !(code.expiresAt.getTime() > where.expiresAt.gt.getTime())) return { count: 0 }
    Object.assign(code, data)
    return { count: 1 }
  })

  mocks.prisma.mcpToken.findUnique.mockImplementation(async ({ where }: Row) => {
    const found = tokens.find((t) => {
      if (where.tokenHash !== undefined) return t.tokenHash === where.tokenHash
      if (where.id !== undefined) return t.id === where.id
      return false
    })
    if (!found) return null
    return {
      ...found,
      grant: { ...(grantsById[found.grantId] ?? grant) },
      client: clientByPk(found.clientRefId),
    }
  })

  mocks.prisma.mcpToken.create.mockImplementation(async ({ data }: Row) => {
    const row: Row = {
      usedAt: null,
      revokedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      ...data,
    }
    tokens.push(row)
    return row
  })

  mocks.prisma.mcpToken.updateMany.mockImplementation(async ({ where, data }: Row) => {
    const matched = tokens.filter((t) => matchTokenWhere(t, where))
    for (const row of matched) Object.assign(row, data)
    return { count: matched.length }
  })

  return { clients, grant, code, tokens, grantsById }
}

function makeFormRequest(
  path: string,
  params: Record<string, string> | string,
  extraHeaders: Record<string, string> = {},
): Request {
  const body = typeof params === 'string' ? params : new URLSearchParams(params).toString()
  return new Request(`https://selickiy.space${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      ...extraHeaders,
    },
    body,
  })
}

function makeJsonRequest(path: string, body: unknown, extraHeaders: Record<string, string> = {}): Request {
  const raw = typeof body === 'string' ? body : JSON.stringify(body)
  return new Request(`https://selickiy.space${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...extraHeaders },
    body: raw,
  })
}

function computeChallenge(verifier: string): string {
  return createHash('sha256').update(verifier, 'utf8').digest('base64url')
}

function setupStandaloneCodeFlow() {
  const validVerifier = 'v'.repeat(43) + '-._~AbC'
  const codePlain = 'mcp_ac_secretcodevalue123'
  const client = makeClient()
  const world = makeWorld({
    clients: [client],
    codeOverrides: {
      codeHash: hashToken(codePlain),
      codeChallenge: computeChallenge(validVerifier),
    },
  })
  const body = {
    grant_type: 'authorization_code',
    client_id: client.clientId,
    code: codePlain,
    code_verifier: validVerifier,
    redirect_uri: REDIRECT_URI,
  }
  return { client, world, body }
}

let grantLocks = new Map<string, Promise<void>>()

beforeEach(() => {
  vi.resetAllMocks()
  grantLocks = new Map<string, Promise<void>>()
  process.env.MCP_OAUTH_ISSUER = 'https://selickiy.space'
  mocks.checkIpRateLimit.mockResolvedValue({ ok: true, remaining: 299, retryAfterSec: 0 })
  mocks.checkRateLimit.mockResolvedValue({ ok: true, remaining: 99, retryAfterSec: 0 })
  mocks.recordAuditEvent.mockResolvedValue(undefined)
  mocks.prisma.siteSetting.findUnique.mockResolvedValue(null)
  mocks.prisma.mcpOAuthClient.findUnique.mockResolvedValue(null)
  mocks.prisma.mcpOAuthClient.count.mockResolvedValue(0)
  mocks.prisma.mcpOAuthClient.deleteMany.mockResolvedValue({ count: 0 })
  mocks.prisma.mcpOAuthClient.create.mockImplementation(async ({ data }: Row) => data)
  mocks.prisma.mcpOAuthGrant.findUnique.mockResolvedValue(null)
  mocks.prisma.mcpOAuthGrant.update.mockResolvedValue({})
  mocks.prisma.mcpOAuthGrant.updateMany.mockResolvedValue({ count: 1 })
  // Simulate PostgreSQL row-level lock on McpOAuthGrant inside $transaction: concurrent
  // transactions touching the same grant serialize, and per-tx releases run on completion.
  mocks.prisma.$transaction.mockImplementation(async (cb: (tx: Row) => Promise<unknown>) => {
    const releases: Array<() => void> = []
    const tx: Row = {
      mcpOAuthGrant: {
        findUnique: (args: Row) => mocks.prisma.mcpOAuthGrant.findUnique(args),
        update: (args: Row) => mocks.prisma.mcpOAuthGrant.update(args),
        updateMany: async (args: Row) => {
          if (args.data && 'lastUsedAt' in args.data && !('revokedAt' in args.data)) {
            const id = String(args.where?.id ?? '')
            const prev = grantLocks.get(id) ?? Promise.resolve()
            let release!: () => void
            const current = new Promise<void>((resolve) => {
              release = resolve
            })
            grantLocks.set(id, prev.then(() => current))
            await prev
            releases.push(release)
          }
          return mocks.prisma.mcpOAuthGrant.updateMany(args)
        },
      },
      mcpToken: {
        findUnique: (args: Row) => mocks.prisma.mcpToken.findUnique(args),
        create: (args: Row) => mocks.prisma.mcpToken.create(args),
        updateMany: (args: Row) => mocks.prisma.mcpToken.updateMany(args),
      },
      mcpAuthorizationCode: {
        findUnique: (args: Row) => mocks.prisma.mcpAuthorizationCode.findUnique(args),
        updateMany: (args: Row) => mocks.prisma.mcpAuthorizationCode.updateMany(args),
      },
    }
    try {
      return await cb(tx)
    } finally {
      for (const release of releases.splice(0).reverse()) release()
    }
  })
})

afterEach(() => {
  if (ORIGINAL_ISSUER === undefined) delete process.env.MCP_OAUTH_ISSUER
  else process.env.MCP_OAUTH_ISSUER = ORIGINAL_ISSUER
  vi.restoreAllMocks()
})

describe('route wiring and transport guards', () => {
  it('exports working POST handlers for token, register and revoke routes', async () => {
    expect(typeof tokenRoutePost).toBe('function')
    expect(typeof registerRoutePost).toBe('function')
    expect(typeof revokeRoutePost).toBe('function')

    mocks.checkIpRateLimit.mockResolvedValueOnce({ ok: false, remaining: 0, retryAfterSec: 30 })
    const tokenRes = await tokenRoutePost(makeFormRequest('/oauth/token', 'grant_type=authorization_code'))
    expect(tokenRes.status).toBe(429)
    expect(tokenRes.headers.get('Retry-After')).toBe('30')

    mocks.checkIpRateLimit.mockResolvedValueOnce({ ok: false, remaining: 0, retryAfterSec: 12 })
    const regRes = await registerRoutePost(makeJsonRequest('/oauth/register', {}))
    expect(regRes.status).toBe(429)

    mocks.checkIpRateLimit.mockResolvedValueOnce({ ok: false, remaining: 0, retryAfterSec: 5 })
    const revRes = await revokeRoutePost(makeFormRequest('/oauth/revoke', 'token=x'))
    expect(revRes.status).toBe(429)
  })

  it('enforces token rate limit scope and returns 429 with Retry-After and no-store', async () => {
    mocks.checkIpRateLimit.mockResolvedValueOnce({ ok: false, remaining: 0, retryAfterSec: 45 })
    const req = makeFormRequest('/oauth/token', { grant_type: 'authorization_code' })
    const res = await handleTokenRequest(req)
    expect(mocks.checkIpRateLimit).toHaveBeenCalledWith('oauth_token', req, 300, 60)
    expect(res.status).toBe(429)
    expect(res.headers.get('Retry-After')).toBe('45')
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    expect(res.headers.get('Pragma')).toBe('no-cache')
    expect(await res.json()).toMatchObject({ error: 'too_many_requests' })
  })

  it('rejects wrong content-type, oversized bodies (including multibyte), and duplicate keys', async () => {
    const jsonCt = await handleTokenRequest(
      makeFormRequest('/oauth/token', 'grant_type=authorization_code', { 'Content-Type': 'application/json' }),
    )
    expect(jsonCt.status).toBe(400)
    expect((await jsonCt.json()).error).toBe('invalid_request')

    const longHeader = await handleTokenRequest(
      makeFormRequest('/oauth/token', 'a=1', { 'Content-Length': '70000' }),
    )
    expect(longHeader.status).toBe(400)

    // Cyrillic string length is ~33k chars (<65536) but >64 KiB in UTF-8 bytes.
    const multibyte = `token=${'я'.repeat(33_000)}`
    expect(multibyte.length).toBeLessThan(65_536)
    const multibyteRes = await handleTokenRequest(
      makeFormRequest('/oauth/token', multibyte, { 'Content-Length': '10' }),
    )
    expect(multibyteRes.status).toBe(400)
    expect((await multibyteRes.json()).error).toBe('invalid_request')

    const dup = await handleTokenRequest(
      makeFormRequest('/oauth/token', 'grant_type=authorization_code&grant_type=refresh_token&code=a&code_verifier=b&redirect_uri=c'),
    )
    expect(dup.status).toBe(400)
    expect((await dup.json()).error).toBe('invalid_request')
  })

  it('returns 400 unsupported_grant_type for client_credentials and other unknown grants', async () => {
    const client = makeClient()
    makeWorld({ clients: [client] })
    for (const grantType of ['client_credentials', 'password', 'urn:ietf:params:oauth:grant-type:device_code']) {
      const res = await handleTokenRequest(
        makeFormRequest('/oauth/token', { grant_type: grantType, client_id: client.clientId }),
      )
      expect(res.status).toBe(400)
      expect(await res.json()).toMatchObject({ error: 'unsupported_grant_type' })
    }
  })

  it('handles unexpected DB errors without leaking details and logs only safe metadata', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    mocks.prisma.mcpOAuthClient.findUnique.mockRejectedValueOnce(
      Object.assign(new Error('DB failure with super-secret-token-123'), { code: 'P1001' }),
    )
    const res = await handleTokenRequest(
      makeFormRequest('/oauth/token', { grant_type: 'authorization_code', client_id: 'abc' }),
    )
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: 'server_error' })
    expect(errorSpy).toHaveBeenCalledWith('mcp.oauth.error', expect.objectContaining({ name: 'Error', code: 'P1001' }))
    const loggedArgs = JSON.stringify(errorSpy.mock.calls[0])
    expect(loggedArgs).not.toContain('super-secret-token-123')
  })
})

describe('/oauth/token client authentication', () => {
  it('returns 401 + Basic WWW-Authenticate for bad Basic credentials and 400 otherwise', async () => {
    const secret = 's'.repeat(64)
    const client = makeClient({
      tokenEndpointAuthMethod: 'client_secret_basic',
      clientSecretHash: hashToken(secret),
    })
    makeWorld({ clients: [client] })

    const badBasic = await handleTokenRequest(
      makeFormRequest(
        '/oauth/token',
        { grant_type: 'refresh_token', refresh_token: 'x' },
        { Authorization: `Basic ${Buffer.from(`${client.clientId}:wrong`).toString('base64')}` },
      ),
    )
    expect(badBasic.status).toBe(401)
    expect(badBasic.headers.get('WWW-Authenticate')).toBe('Basic realm="mcp-oauth"')
    expect(await badBasic.json()).toMatchObject({ error: 'invalid_client' })

    const badPost = await handleTokenRequest(
      makeFormRequest('/oauth/token', {
        grant_type: 'refresh_token',
        refresh_token: 'x',
        client_id: client.clientId,
        client_secret: 'wrong',
      }),
    )
    expect(badPost.status).toBe(400)
    expect(badPost.headers.get('WWW-Authenticate')).toBeNull()
    expect(await badPost.json()).toMatchObject({ error: 'invalid_client' })

    const disabled = makeClient({ disabledAt: new Date() })
    makeWorld({ clients: [disabled] })
    const disabledRes = await handleTokenRequest(
      makeFormRequest('/oauth/token', { grant_type: 'authorization_code', client_id: disabled.clientId }),
    )
    expect(disabledRes.status).toBe(400)
    expect((await disabledRes.json()).error).toBe('invalid_client')
  })
})

describe('authorization_code grant flow', () => {
  function setupCodeFlow(overrides?: { client?: Partial<McpOAuthClient>; code?: Row; grant?: Row }) {
    const validVerifier = 'v'.repeat(43) + '-._~AbC' // 50 chars within RFC 7636 alphabet
    const codePlain = 'mcp_ac_secretcodevalue123'
    const client = makeClient(overrides?.client)
    const code: Row = {
      codeHash: hashToken(codePlain),
      codeChallenge: computeChallenge(validVerifier),
      ...overrides?.code,
    }
    const world = makeWorld({ clients: [client], codeOverrides: code, grantOverrides: overrides?.grant })
    const body = {
      grant_type: 'authorization_code',
      client_id: client.clientId,
      code: codePlain,
      code_verifier: validVerifier,
      redirect_uri: REDIRECT_URI,
    }
    return { client, code, codePlain, verifier: validVerifier, world, body }
  }

  it('exchanges a valid code + PKCE for a token pair with no-store and updates grant.lastUsedAt', async () => {
    const { client, world, body } = setupCodeFlow()
    const res = await handleTokenRequest(makeFormRequest('/oauth/token', body))
    expect(res.status).toBe(200)
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    expect(res.headers.get('Pragma')).toBe('no-cache')

    const json = await res.json()
    expect(json.token_type).toBe('Bearer')
    expect(json.expires_in).toBe(3600)
    expect(json.scope).toBe('mcp:read mcp:write')
    expect(json.access_token).toMatch(/^mcp_at_/)
    expect(json.refresh_token).toMatch(/^mcp_rt_/)

    expect(world.tokens).toHaveLength(2)
    const [at, rt] = world.tokens
    expect(at.kind).toBe('access')
    expect(rt.kind).toBe('refresh')
    expect(at.familyId).toBe(rt.familyId)
    expect(at.codeId).toBe(world.code?.id)
    expect(rt.codeId).toBe(world.code?.id)
    expect(at.tokenHash).toBe(hashToken(json.access_token))
    expect(rt.tokenHash).toBe(hashToken(json.refresh_token))
    // Never store raw tokens in DB rows
    expect(JSON.stringify(world.tokens)).not.toContain(json.access_token)
    expect(JSON.stringify(world.tokens)).not.toContain(json.refresh_token)

    expect(world.code?.consumedAt).toBeInstanceOf(Date)
    expect(world.grant.lastUsedAt).toBeInstanceOf(Date)
    expect(client.disabledAt).toBeNull()
  })

  it('rejects missing required parameters with invalid_request without consuming code', async () => {
    const { world, body } = setupCodeFlow()
    for (const missing of ['code', 'code_verifier', 'redirect_uri'] as const) {
      const partial = { ...body }
      delete partial[missing]
      const res = await handleTokenRequest(makeFormRequest('/oauth/token', partial))
      expect(res.status).toBe(400)
      expect((await res.json()).error).toBe('invalid_request')
    }
    expect(world.code?.consumedAt).toBeNull()
    expect(world.tokens).toHaveLength(0)
  })

  it('burns code on wrong or malformed code_verifier and issues no tokens', async () => {
    for (const badVerifier of ['w'.repeat(50), 'too-short']) {
      const { world, body } = setupCodeFlow()
      const res = await handleTokenRequest(
        makeFormRequest('/oauth/token', { ...body, code_verifier: badVerifier }),
      )
      expect(res.status).toBe(400)
      expect((await res.json()).error).toBe('invalid_grant')
      expect(world.code?.consumedAt).toBeInstanceOf(Date)
      expect(world.tokens).toHaveLength(0)
    }
  })

  it('revokes issued tokens on code replay (second use of consumed code)', async () => {
    const { world, body } = setupCodeFlow()

    const first = await handleTokenRequest(makeFormRequest('/oauth/token', body))
    expect(first.status).toBe(200)
    expect(world.tokens.every((t) => t.revokedAt === null)).toBe(true)

    const replay = await handleTokenRequest(makeFormRequest('/oauth/token', body))
    expect(replay.status).toBe(400)
    expect((await replay.json()).error).toBe('invalid_grant')
    expect(world.tokens).toHaveLength(2)
    expect(world.tokens.every((t) => t.revokedAt instanceof Date)).toBe(true)
    expect(mocks.recordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: 'code_replay', outcome: 'denied' }),
    )
  })

  it('does NOT consume code on redirect_uri mismatch or wrong client ownership', async () => {
    const { world, body, client } = setupCodeFlow()

    const wrongRedirect = await handleTokenRequest(
      makeFormRequest('/oauth/token', { ...body, redirect_uri: 'https://chatgpt.com/evil' }),
    )
    expect(wrongRedirect.status).toBe(400)
    expect((await wrongRedirect.json()).error).toBe('invalid_grant')
    expect(world.code?.consumedAt).toBeNull()
    expect(world.tokens).toHaveLength(0)

    // Original code still works with correct redirect_uri
    const retryOk = await handleTokenRequest(makeFormRequest('/oauth/token', body))
    expect(retryOk.status).toBe(200)

    // Foreign client ownership check: client B cannot redeem client A's code
    const clientB = makeClient({ id: 'client-pk-2', clientId: 'client-public-2' })
    const { world: world2, body: body2 } = setupCodeFlow({
      code: { clientRefId: clientB.id },
    })
    const foreignRes = await handleTokenRequest(
      makeFormRequest('/oauth/token', { ...body2, client_id: client.clientId }),
    )
    expect(foreignRes.status).toBe(400)
    expect((await foreignRes.json()).error).toBe('invalid_grant')
    expect(world2.code?.consumedAt).toBeNull()
  })

  it('rejects unknown, expired, wrong-resource or revoked-grant codes with invalid_grant/invalid_target', async () => {
    const unknownRes = await handleTokenRequest(
      makeFormRequest('/oauth/token', {
        grant_type: 'authorization_code',
        client_id: 'c1',
        code: 'does-not-exist',
        code_verifier: 'v'.repeat(50),
        redirect_uri: REDIRECT_URI,
      }),
    )
    // client c1 not found -> invalid_client 400; with valid client unknown code -> invalid_grant
    expect(unknownRes.status).toBe(400)

    const expired = setupCodeFlow({ code: { expiresAt: new Date(Date.now() - 1000) } })
    const expiredRes = await handleTokenRequest(makeFormRequest('/oauth/token', expired.body))
    expect(expiredRes.status).toBe(400)
    expect((await expiredRes.json()).error).toBe('invalid_grant')
    expect(expired.world.tokens).toHaveLength(0)

    const wrongResource = setupCodeFlow()
    const resWrongTarget = await handleTokenRequest(
      makeFormRequest('/oauth/token', { ...wrongResource.body, resource: 'https://selickiy.space/mcp/other' }),
    )
    expect(resWrongTarget.status).toBe(400)
    expect((await resWrongTarget.json()).error).toBe('invalid_target')

    const revokedGrant = setupCodeFlow({ grant: { revokedAt: new Date(Date.now() - 5000) } })
    const revokedRes = await handleTokenRequest(makeFormRequest('/oauth/token', revokedGrant.body))
    expect(revokedRes.status).toBe(400)
    expect((await revokedRes.json()).error).toBe('invalid_grant')
    expect(revokedGrant.world.tokens).toHaveLength(0)
  })
})

describe('refresh_token grant rotation and reuse detection', () => {
  async function issueInitialPair() {
    const verifier = 'r'.repeat(43) + '-._~Ab'
    const codePlain = 'mcp_ac_initial'
    const client = makeClient()
    const world = makeWorld({
      clients: [client],
      codeOverrides: {
        codeHash: hashToken(codePlain),
        codeChallenge: computeChallenge(verifier),
      },
    })
    const res = await handleTokenRequest(
      makeFormRequest('/oauth/token', {
        grant_type: 'authorization_code',
        client_id: client.clientId,
        code: codePlain,
        code_verifier: verifier,
        redirect_uri: REDIRECT_URI,
      }),
    )
    const tokens = await res.json()
    return { client, world, tokens, codePlain }
  }

  it('rotates refresh token in same family, marks old usedAt and preserves familyExpiresAt/codeId', async () => {
    const { client, world, tokens } = await issueInitialPair()
    const oldRefreshRow = world.tokens.find((t) => t.tokenHash === hashToken(tokens.refresh_token))
    expect(oldRefreshRow).toBeDefined()
    const familyExpiresAt = new Date(Date.now() + 2 * 86_400_000)
    oldRefreshRow!.familyExpiresAt = familyExpiresAt

    const res = await handleTokenRequest(
      makeFormRequest('/oauth/token', {
        grant_type: 'refresh_token',
        client_id: client.clientId,
        refresh_token: tokens.refresh_token,
      }),
    )
    expect(res.status).toBe(200)
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    const json = await res.json()
    expect(json.refresh_token).not.toBe(tokens.refresh_token)
    expect(json.access_token).not.toBe(tokens.access_token)
    expect(json.token_type).toBe('Bearer')
    expect(json.expires_in).toBe(3600)

    expect(oldRefreshRow!.usedAt).toBeInstanceOf(Date)
    const newRefreshRow = world.tokens.find((t) => t.tokenHash === hashToken(json.refresh_token))
    const newAccessRow = world.tokens.find((t) => t.tokenHash === hashToken(json.access_token))
    expect(newRefreshRow).toBeDefined()
    expect(newAccessRow).toBeDefined()
    expect(newRefreshRow!.familyId).toBe(oldRefreshRow!.familyId)
    expect(newAccessRow!.familyId).toBe(oldRefreshRow!.familyId)
    expect(newRefreshRow!.codeId).toBe(oldRefreshRow!.codeId)
    expect(newRefreshRow!.familyExpiresAt.getTime()).toBe(familyExpiresAt.getTime())
    // min(now + 30 days, familyExpiresAt) == familyExpiresAt here
    expect(newRefreshRow!.expiresAt.getTime()).toBe(familyExpiresAt.getTime())
  })

  it('supports scope narrowing and rejects scope escalation or unknown scope with invalid_scope', async () => {
    const narrowed = await issueInitialPair()
    const narrowRes = await handleTokenRequest(
      makeFormRequest('/oauth/token', {
        grant_type: 'refresh_token',
        client_id: narrowed.client.clientId,
        refresh_token: narrowed.tokens.refresh_token,
        scope: 'mcp:read',
      }),
    )
    expect(narrowRes.status).toBe(200)
    expect((await narrowRes.json()).scope).toBe('mcp:read')

    const escalated = await issueInitialPair()
    // Narrow original refresh scope to mcp:read only
    const origRow = escalated.world.tokens.find((t) => t.tokenHash === hashToken(escalated.tokens.refresh_token))
    origRow!.scopes = 'mcp:read'
    const escRes = await handleTokenRequest(
      makeFormRequest('/oauth/token', {
        grant_type: 'refresh_token',
        client_id: escalated.client.clientId,
        refresh_token: escalated.tokens.refresh_token,
        scope: 'mcp:read mcp:write',
      }),
    )
    expect(escRes.status).toBe(400)
    expect((await escRes.json()).error).toBe('invalid_scope')
    // Invalid scope is rejected before consumption: refresh remains usable.
    expect(origRow!.usedAt).toBeNull()
    expect(origRow!.revokedAt).toBeNull()
    expect(escalated.world.grant.revokedAt).toBeNull()

    const bogus = await issueInitialPair()
    const bogusRes = await handleTokenRequest(
      makeFormRequest('/oauth/token', {
        grant_type: 'refresh_token',
        client_id: bogus.client.clientId,
        refresh_token: bogus.tokens.refresh_token,
        scope: 'mcp:admin',
      }),
    )
    expect(bogusRes.status).toBe(400)
    expect((await bogusRes.json()).error).toBe('invalid_scope')
  })

  it('revokes entire token family on refresh token reuse and rejects subsequent use of rotated token', async () => {
    const { client, world, tokens } = await issueInitialPair()
    const familyId = world.tokens[0].familyId

    const rotatedRes = await handleTokenRequest(
      makeFormRequest('/oauth/token', {
        grant_type: 'refresh_token',
        client_id: client.clientId,
        refresh_token: tokens.refresh_token,
      }),
    )
    expect(rotatedRes.status).toBe(200)
    const rotated = await rotatedRes.json()
    expect(world.tokens.every((t) => t.familyId === familyId)).toBe(true)
    expect(world.tokens).toHaveLength(4)
    expect(
      world.tokens.filter((t) => t.kind === 'refresh' && t.usedAt === null && t.revokedAt === null),
    ).toHaveLength(1)

    // Presenting the already-used first refresh token triggers family-wide revocation
    const reuseRes = await handleTokenRequest(
      makeFormRequest('/oauth/token', {
        grant_type: 'refresh_token',
        client_id: client.clientId,
        refresh_token: tokens.refresh_token,
      }),
    )
    expect(reuseRes.status).toBe(400)
    expect((await reuseRes.json()).error).toBe('invalid_grant')
    expect(world.tokens.every((t) => t.revokedAt instanceof Date)).toBe(true)
    expect(world.grant.revokedAt).toBeInstanceOf(Date)
    expect(mocks.recordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: 'refresh_token_reuse', outcome: 'denied' }),
    )

    // The rotated refresh token from the same family is now revoked and cannot be used
    const rotatedAttempt = await handleTokenRequest(
      makeFormRequest('/oauth/token', {
        grant_type: 'refresh_token',
        client_id: client.clientId,
        refresh_token: rotated.refresh_token,
      }),
    )
    expect(rotatedAttempt.status).toBe(400)
    expect((await rotatedAttempt.json()).error).toBe('invalid_grant')
  })

  it('handles atomic race (count !== 1 on usedAt update) by revoking family', async () => {
    const { client, world, tokens } = await issueInitialPair()
    // Force the atomic consume updateMany to report 0 rows updated
    mocks.prisma.mcpToken.updateMany.mockImplementationOnce(async () => ({ count: 0 }))

    const res = await handleTokenRequest(
      makeFormRequest('/oauth/token', {
        grant_type: 'refresh_token',
        client_id: client.clientId,
        refresh_token: tokens.refresh_token,
      }),
    )
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe('invalid_grant')
    // Grant and its tokens were revoked and committed by the race handler
    expect(world.grant.revokedAt).toBeInstanceOf(Date)
    expect(world.tokens.filter((t) => t.revokedAt !== null).length).toBeGreaterThanOrEqual(1)
  })

  it('revokes code tokens and grant on parallel consume race (consumed.count !== 1) and commits revocation', async () => {
    const { body, world, client } = setupStandaloneCodeFlow()
    // Simulate concurrent consume winning the updateMany race inside the transaction.
    mocks.prisma.mcpAuthorizationCode.updateMany.mockImplementationOnce(async () => ({ count: 0 }))
    // Seed a live token issued from this code by a concurrent winner
    world.tokens.push({
      id: 'winner-token',
      tokenHash: hashToken('winner-at'),
      kind: 'access',
      clientRefId: client.id,
      grantId: world.grant.id,
      integrationId: 'int-1',
      familyId: 'winner-fam',
      codeId: world.code!.id,
      resource: RESOURCE,
      scopes: 'mcp:read',
      expiresAt: new Date(Date.now() + 60_000),
      familyExpiresAt: null,
      usedAt: null,
      revokedAt: null,
    })

    const res = await handleTokenRequest(makeFormRequest('/oauth/token', body))
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe('invalid_grant')
    expect(world.tokens.find((t) => t.id === 'winner-token')!.revokedAt).toBeInstanceOf(Date)
    expect(world.grant.revokedAt).toBeInstanceOf(Date)
    // Revocation survived commit (not rolled back by throwing)
    expect(mocks.prisma.$transaction).toHaveBeenCalledTimes(1)
    expect(mocks.recordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: 'code_replay', outcome: 'denied' }),
    )
  })

  it('serializes two parallel authorization_code exchanges so loser revokes winner pair and returns invalid_grant', async () => {
    const { body, world } = setupStandaloneCodeFlow()
    const [r1, r2] = await Promise.all([
      handleTokenRequest(makeFormRequest('/oauth/token', body)),
      handleTokenRequest(makeFormRequest('/oauth/token', body)),
    ])
    const statuses = [r1.status, r2.status].sort()
    expect(statuses).toEqual([200, 400])
    expect(r2.status === 400 ? (await r2.json()).error : (await r1.json()).error).toBe('invalid_grant')
    // Loser treated concurrent consume as replay: no live token survives.
    expect(world.grant.revokedAt).toBeInstanceOf(Date)
    expect(world.tokens.length).toBe(2)
    expect(world.tokens.every((t) => t.revokedAt instanceof Date)).toBe(true)
  })

  it('rejects refresh from another client, expired refresh/family, revoked grant and access token as refresh', async () => {
    const { client, world, tokens } = await issueInitialPair()
    const otherClient = makeClient({ id: 'other-pk', clientId: 'other-client-id' })
    world.clients.push(otherClient)

    // Wrong owner: invalid_grant, family NOT revoked, usedAt NOT set
    const wrongOwner = await handleTokenRequest(
      makeFormRequest('/oauth/token', {
        grant_type: 'refresh_token',
        client_id: otherClient.clientId,
        refresh_token: tokens.refresh_token,
      }),
    )
    expect(wrongOwner.status).toBe(400)
    expect((await wrongOwner.json()).error).toBe('invalid_grant')
    const refreshRow = world.tokens.find((t) => t.kind === 'refresh')!
    expect(refreshRow.usedAt).toBeNull()
    expect(refreshRow.revokedAt).toBeNull()

    // Access token passed as refresh_token
    const accessAsRefresh = await handleTokenRequest(
      makeFormRequest('/oauth/token', {
        grant_type: 'refresh_token',
        client_id: client.clientId,
        refresh_token: tokens.access_token,
      }),
    )
    expect(accessAsRefresh.status).toBe(400)
    expect((await accessAsRefresh.json()).error).toBe('invalid_grant')

    // Expired refresh token
    refreshRow.expiresAt = new Date(Date.now() - 1000)
    const expired = await handleTokenRequest(
      makeFormRequest('/oauth/token', {
        grant_type: 'refresh_token',
        client_id: client.clientId,
        refresh_token: tokens.refresh_token,
      }),
    )
    expect(expired.status).toBe(400)
    expect((await expired.json()).error).toBe('invalid_grant')

    // Missing refresh_token -> invalid_request
    const missing = await handleTokenRequest(
      makeFormRequest('/oauth/token', { grant_type: 'refresh_token', client_id: client.clientId }),
    )
    expect(missing.status).toBe(400)
    expect((await missing.json()).error).toBe('invalid_request')

    // Resource mismatch -> invalid_target
    const { client: c2, tokens: t2 } = await issueInitialPair()
    const wrongTarget = await handleTokenRequest(
      makeFormRequest('/oauth/token', {
        grant_type: 'refresh_token',
        client_id: c2.clientId,
        refresh_token: t2.refresh_token,
        resource: 'https://selickiy.space/mcp/different',
      }),
    )
    expect(wrongTarget.status).toBe(400)
    expect((await wrongTarget.json()).error).toBe('invalid_target')
  })
})

describe('/oauth/register DCR endpoint', () => {
  it('checks IP and global rate limits and returns 429 with Retry-After', async () => {
    mocks.checkIpRateLimit.mockResolvedValueOnce({ ok: false, remaining: 0, retryAfterSec: 55 })
    const res1 = await handleRegisterRequest(
      makeJsonRequest('/oauth/register', { redirect_uris: ['https://example.com/cb'] }),
    )
    expect(mocks.checkIpRateLimit).toHaveBeenCalledWith('oauth_register', expect.any(Request), 10, 60)
    expect(res1.status).toBe(429)
    expect(res1.headers.get('Retry-After')).toBe('55')
    expect((await res1.json()).error).toBe('too_many_requests')

    mocks.checkRateLimit.mockResolvedValueOnce({ ok: false, remaining: 0, retryAfterSec: 120 })
    const res2 = await handleRegisterRequest(
      makeJsonRequest('/oauth/register', { redirect_uris: ['https://example.com/cb'] }),
    )
    expect(mocks.checkRateLimit).toHaveBeenCalledWith('oauth_register:global', 100, 3600)
    expect(res2.status).toBe(429)
    expect(res2.headers.get('Retry-After')).toBe('120')
  })

  it('returns 403 unauthorized_client when dcrEnabled is false', async () => {
    mocks.prisma.siteSetting.findUnique.mockResolvedValue({
      key: 'mcp.oauthSettings',
      value: JSON.stringify({ dcrEnabled: false }),
    })
    const res = await handleRegisterRequest(
      makeJsonRequest('/oauth/register', { redirect_uris: ['https://example.com/cb'] }),
    )
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: 'unauthorized_client' })
    expect(res.headers.get('Cache-Control')).toBe('no-store')
  })

  it('registers public and confidential clients with 201, GC protection and audit', async () => {
    mocks.prisma.mcpOAuthClient.create.mockImplementation(async ({ data }: Row) => ({
      clientIdIssuedAt: new Date(),
      createdAt: new Date(),
      updatedAt: new Date(),
      ...data,
    }))

    const pubRes = await handleRegisterRequest(
      makeJsonRequest('/oauth/register', {
        redirect_uris: ['https://chatgpt.com/cb'],
        client_name: 'ChatGPT\nConnector',
      }),
    )
    expect(pubRes.status).toBe(201)
    expect(pubRes.headers.get('Cache-Control')).toBe('no-store')
    const pub = await pubRes.json()
    expect(pub.token_endpoint_auth_method).toBe('none')
    expect(pub.client_secret).toBeUndefined()
    expect(pub.client_secret_expires_at).toBeUndefined()
    expect(pub.client_name).toBe('ChatGPTConnector')
    expect(pub.grant_types).toEqual(['authorization_code', 'refresh_token'])

    // Lazy GC must only delete unused DCR clients older than 24h with no grants/requests
    expect(mocks.prisma.mcpOAuthClient.deleteMany).toHaveBeenCalledWith({
      where: {
        kind: 'dcr',
        createdAt: { lt: expect.any(Date) },
        grants: { none: {} },
        oauthRequests: { none: {} },
      },
    })

    const confRes = await handleRegisterRequest(
      makeJsonRequest('/oauth/register', {
        redirect_uris: ['http://127.0.0.1:8787/cb'],
        token_endpoint_auth_method: 'client_secret_post',
        client_name: 'Local CLI',
      }),
    )
    expect(confRes.status).toBe(201)
    const conf = await confRes.json()
    expect(conf.client_secret).toMatch(/^[0-9a-f]{64}$/)
    expect(conf.client_secret_expires_at).toBe(0)
    expect(conf.token_endpoint_auth_method).toBe('client_secret_post')
    expect(mocks.recordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: 'client_registered', outcome: 'ok' }),
    )
  })

  it('continues registration even when lazy GC fails, and enforces maxDcrClients limit', async () => {
    mocks.prisma.mcpOAuthClient.deleteMany.mockRejectedValueOnce(new Error('gc failed'))
    mocks.prisma.mcpOAuthClient.create.mockImplementation(async ({ data }: Row) => ({
      ...data,
      clientIdIssuedAt: new Date(),
    }))
    const okRes = await handleRegisterRequest(
      makeJsonRequest('/oauth/register', { redirect_uris: ['https://example.com/cb'] }),
    )
    expect(okRes.status).toBe(201)

    mocks.prisma.mcpOAuthClient.count.mockResolvedValueOnce(500)
    const limitRes = await handleRegisterRequest(
      makeJsonRequest('/oauth/register', { redirect_uris: ['https://example.com/cb'] }),
    )
    expect(limitRes.status).toBe(429)
    expect(await limitRes.json()).toEqual({
      error: 'too_many_requests',
      error_description: 'Too many registered clients',
    })
  })

  it('validates content-type, 32 KiB body limit, JSON and DCR metadata errors', async () => {
    const wrongCt = await handleRegisterRequest(
      new Request('https://selickiy.space/oauth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: '{}',
      }),
    )
    expect(wrongCt.status).toBe(400)

    const tooBig = await handleRegisterRequest(
      makeJsonRequest('/oauth/register', `{"client_name":"${'я'.repeat(17_000)}"}`),
    )
    expect(tooBig.status).toBe(400)

    const badJson = await handleRegisterRequest(makeJsonRequest('/oauth/register', '{not json'))
    expect(badJson.status).toBe(400)
    expect((await badJson.json()).error).toBe('invalid_client_metadata')

    const badUri = await handleRegisterRequest(
      makeJsonRequest('/oauth/register', { redirect_uris: ['http://evil.com/cb'] }),
    )
    expect(badUri.status).toBe(400)
    expect((await badUri.json()).error).toBe('invalid_redirect_uri')

    const badMeta = await handleRegisterRequest(
      makeJsonRequest('/oauth/register', {
        redirect_uris: ['https://example.com/cb'],
        software_statement: 'abc',
      }),
    )
    expect(badMeta.status).toBe(400)
    expect((await badMeta.json()).error).toBe('invalid_client_metadata')
  })
})

describe('/oauth/revoke endpoint', () => {
  function seedRevokeTokens() {
    const secret = 'e'.repeat(64)
    const client = makeClient({
      tokenEndpointAuthMethod: 'client_secret_post',
      clientSecretHash: hashToken(secret),
    })
    const other = makeClient({ id: 'other-pk', clientId: 'other-client' })
    const accessToken = 'mcp_at_revoke_access'
    const refreshToken = 'mcp_rt_revoke_refresh'
    const otherToken = 'mcp_at_other_client'

    const world = makeWorld({
      clients: [client, other],
      seedTokens: [
        {
          id: 'at-1',
          tokenHash: hashToken(accessToken),
          kind: 'access',
          clientRefId: client.id,
          grantId: 'grant-1',
          integrationId: 'int-1',
          familyId: 'fam-shared',
          codeId: 'code-1',
          resource: RESOURCE,
          scopes: 'mcp:read',
          expiresAt: new Date(Date.now() + 60_000),
          familyExpiresAt: null,
          usedAt: null,
          revokedAt: null,
        },
        {
          id: 'rt-1',
          tokenHash: hashToken(refreshToken),
          kind: 'refresh',
          clientRefId: client.id,
          grantId: 'grant-1',
          integrationId: 'int-1',
          familyId: 'fam-shared',
          codeId: 'code-1',
          resource: RESOURCE,
          scopes: 'mcp:read',
          expiresAt: new Date(Date.now() + 86_400_000),
          familyExpiresAt: new Date(Date.now() + 7 * 86_400_000),
          usedAt: null,
          revokedAt: null,
        },
        {
          id: 'at-other',
          tokenHash: hashToken(otherToken),
          kind: 'access',
          clientRefId: other.id,
          grantId: 'grant-other',
          integrationId: 'int-1',
          familyId: 'fam-other',
          codeId: null,
          resource: RESOURCE,
          scopes: 'mcp:read',
          expiresAt: new Date(Date.now() + 60_000),
          familyExpiresAt: null,
          usedAt: null,
          revokedAt: null,
        },
      ],
    })
    const authBody = { client_id: client.clientId, client_secret: secret }
    return { client, other, secret, accessToken, refreshToken, otherToken, world, authBody }
  }

  it('always returns 200 {} on valid client auth even for unknown or foreign tokens, without touching foreign tokens', async () => {
    const { otherToken, world, authBody } = seedRevokeTokens()

    const unknownRes = await handleRevokeRequest(
      makeFormRequest('/oauth/revoke', { ...authBody, token: 'totally-unknown' }),
    )
    expect(unknownRes.status).toBe(200)
    expect(await unknownRes.json()).toEqual({})

    const foreignRes = await handleRevokeRequest(
      makeFormRequest('/oauth/revoke', { ...authBody, token: otherToken }),
    )
    expect(foreignRes.status).toBe(200)
    expect(await foreignRes.json()).toEqual({})
    const foreignRow = world.tokens.find((t) => t.id === 'at-other')!
    expect(foreignRow.revokedAt).toBeNull()
    expect(mocks.recordAuditEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ eventType: 'token_revoked' }),
    )
  })

  it('revokes own access token only, and revokes entire grant for own refresh token', async () => {
    const { accessToken, refreshToken, world, authBody } = seedRevokeTokens()

    const revAccess = await handleRevokeRequest(
      makeFormRequest('/oauth/revoke', { ...authBody, token: accessToken }),
    )
    expect(revAccess.status).toBe(200)
    expect(world.tokens.find((t) => t.id === 'at-1')!.revokedAt).toBeInstanceOf(Date)
    expect(world.tokens.find((t) => t.id === 'rt-1')!.revokedAt).toBeNull()
    expect(world.grantsById['grant-1'].revokedAt).toBeNull()

    const revRefresh = await handleRevokeRequest(
      makeFormRequest('/oauth/revoke', { ...authBody, token: refreshToken }),
    )
    expect(revRefresh.status).toBe(200)
    expect(world.tokens.find((t) => t.id === 'rt-1')!.revokedAt).toBeInstanceOf(Date)
    expect(world.grantsById['grant-1'].revokedAt).toBeInstanceOf(Date)
    expect(world.tokens.find((t) => t.id === 'at-other')!.revokedAt).toBeNull()
    expect(world.grantsById['grant-other'].revokedAt).toBeNull()
    expect(mocks.recordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: 'token_revoked', outcome: 'ok' }),
    )
  })

  it('rejects missing token with 400 and invalid client auth without revoking anything', async () => {
    const { accessToken, world, authBody } = seedRevokeTokens()

    const missing = await handleRevokeRequest(makeFormRequest('/oauth/revoke', authBody))
    expect(missing.status).toBe(400)
    expect((await missing.json()).error).toBe('invalid_request')

    const badAuth = await handleRevokeRequest(
      makeFormRequest('/oauth/revoke', { client_id: 'c', token: accessToken, client_secret: 'wrong' }),
    )
    expect(badAuth.status).toBe(400)
    expect((await badAuth.json()).error).toBe('invalid_client')
    expect(world.tokens.every((t) => t.revokedAt === null)).toBe(true)

    mocks.checkIpRateLimit.mockResolvedValueOnce({ ok: false, remaining: 0, retryAfterSec: 10 })
    const limited = await handleRevokeRequest(makeFormRequest('/oauth/revoke', { ...authBody, token: accessToken }))
    expect(limited.status).toBe(429)
    expect(mocks.checkIpRateLimit).toHaveBeenLastCalledWith('oauth_revoke', expect.any(Request), 300, 60)
  })
})

describe('P1 R-Sec bounded streaming body reads (OOM prevention)', () => {
  function makeOversizedStreamRequest(
    path: string,
    contentType: string,
    maxExpectedPulls = 1000,
  ): { request: Request; stats: { pulls: number; cancelled: boolean } } {
    const stats = { pulls: 0, cancelled: false }
    const chunk = new Uint8Array(16 * 1024).fill(97) // 16 KiB per chunk
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        stats.pulls += 1
        if (stats.pulls > maxExpectedPulls) {
          controller.close()
          return
        }
        controller.enqueue(chunk)
      },
      cancel() {
        stats.cancelled = true
      },
    })
    const request = new Request(`https://selickiy.space${path}`, {
      method: 'POST',
      headers: { 'Content-Type': contentType },
      body: stream,
      duplex: 'half',
    } as RequestInit)
    expect(request.headers.get('content-length')).toBeNull()
    return { request, stats }
  }

  it('rejects oversized chunked /oauth/token body without Content-Length before any client lookup', async () => {
    const { request, stats } = makeOversizedStreamRequest(
      '/oauth/token',
      'application/x-www-form-urlencoded',
      100_000, // would be ~1.6 GB if read fully
    )
    const res = await handleTokenRequest(request)
    expect([400, 413]).toContain(res.status)
    const body = await res.json()
    expect(body).toEqual({ error: 'invalid_request', error_description: 'Request body too large' })
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    expect(res.headers.get('Pragma')).toBe('no-cache')

    // Reader cancelled early after reading only a few chunks instead of draining the stream.
    expect(stats.cancelled).toBe(true)
    expect(stats.pulls).toBeLessThan(20)

    // Client lookup / token operations never ran
    expect(mocks.prisma.mcpOAuthClient.findUnique).not.toHaveBeenCalled()
    expect(mocks.prisma.mcpToken.findUnique).not.toHaveBeenCalled()
    expect(mocks.prisma.mcpAuthorizationCode.findUnique).not.toHaveBeenCalled()
    expect(mocks.prisma.$transaction).not.toHaveBeenCalled()
  })

  it('rejects oversized chunked /oauth/revoke body before token lookup', async () => {
    const { request, stats } = makeOversizedStreamRequest('/oauth/revoke', 'application/x-www-form-urlencoded')
    const res = await handleRevokeRequest(request)
    expect([400, 413]).toContain(res.status)
    expect((await res.json()).error).toBe('invalid_request')
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    expect(stats.cancelled).toBe(true)
    expect(stats.pulls).toBeLessThan(20)
    expect(mocks.prisma.mcpOAuthClient.findUnique).not.toHaveBeenCalled()
    expect(mocks.prisma.mcpToken.findUnique).not.toHaveBeenCalled()
    expect(mocks.prisma.mcpToken.updateMany).not.toHaveBeenCalled()
  })

  it('rejects oversized chunked /oauth/register JSON body without Content-Length before client creation', async () => {
    const { request, stats } = makeOversizedStreamRequest('/oauth/register', 'application/json')
    const res = await handleRegisterRequest(request)
    expect([400, 413]).toContain(res.status)
    expect((await res.json()).error).toBe('invalid_client_metadata')
    expect(res.headers.get('Cache-Control')).toBe('no-store')
    expect(stats.cancelled).toBe(true)
    expect(stats.pulls).toBeLessThan(20)
    expect(mocks.prisma.mcpOAuthClient.create).not.toHaveBeenCalled()
    expect(mocks.prisma.mcpOAuthClient.count).not.toHaveBeenCalled()
    expect(mocks.prisma.mcpOAuthClient.deleteMany).not.toHaveBeenCalled()
  })

  it('returns safe 400 (not 500) when stream reading fails with a non-limit error', async () => {
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error('ECONNRESET socket hang up'))
      },
    })
    const request = new Request('https://selickiy.space/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: stream,
      duplex: 'half',
    } as RequestInit)
    const res = await handleTokenRequest(request)
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe('invalid_request')
    expect(mocks.prisma.mcpOAuthClient.findUnique).not.toHaveBeenCalled()
  })
})

describe('P2 R-Sec concurrent refresh rotation serialization', () => {
  it('two parallel refresh_token exchanges with same token produce one 200 and one 400 with full grant revocation', async () => {
    const verifier = 'p'.repeat(43) + '-._~Ab'
    const codePlain = 'mcp_ac_parallel_refresh'
    const client = makeClient()
    const world = makeWorld({
      clients: [client],
      codeOverrides: {
        codeHash: hashToken(codePlain),
        codeChallenge: computeChallenge(verifier),
      },
    })
    const initialRes = await handleTokenRequest(
      makeFormRequest('/oauth/token', {
        grant_type: 'authorization_code',
        client_id: client.clientId,
        code: codePlain,
        code_verifier: verifier,
        redirect_uri: REDIRECT_URI,
      }),
    )
    expect(initialRes.status).toBe(200)
    const initial = await initialRes.json()

    const makeReq = () =>
      makeFormRequest('/oauth/token', {
        grant_type: 'refresh_token',
        client_id: client.clientId,
        refresh_token: initial.refresh_token,
      })

    const [r1, r2] = await Promise.all([handleTokenRequest(makeReq()), handleTokenRequest(makeReq())])
    expect([r1.status, r2.status].sort()).toEqual([200, 400])

    // Under grant row lock, the second request observed usedAt !== null -> reuse -> revoked grant + all tokens.
    expect(world.grant.revokedAt).toBeInstanceOf(Date)
    expect(world.tokens.every((t) => t.revokedAt instanceof Date)).toBe(true)
    expect(mocks.recordAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: 'refresh_token_reuse', outcome: 'denied' }),
    )
  })
})
