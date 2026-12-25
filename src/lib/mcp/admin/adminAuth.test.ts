import { afterAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'

vi.mock('next-auth', () => ({
  getServerSession: vi.fn(),
}))

vi.mock('@/lib/prisma', async () => {
  const mod = await import('./inMemoryPrismaMock')
  return { prisma: mod.getPrismaHarness().prismaMock }
})

import { getServerSession } from 'next-auth'
import { authorizeMcpAdmin, getMcpAdminSession, mcpPrivateJson } from '@/lib/mcp/adminAuth'

const sessionMock = getServerSession as unknown as Mock

const savedEnv = {
  ADMIN_EMAILS: process.env.ADMIN_EMAILS,
  MCP_OAUTH_ADMIN_EMAILS: process.env.MCP_OAUTH_ADMIN_EMAILS,
  MCP_OAUTH_ISSUER: process.env.MCP_OAUTH_ISSUER,
}

beforeEach(() => {
  sessionMock.mockReset()
  process.env.ADMIN_EMAILS = 'admin@example.com'
  process.env.MCP_OAUTH_ISSUER = 'https://selickiy.space'
  delete process.env.MCP_OAUTH_ADMIN_EMAILS
})

afterAll(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

describe('authorizeMcpAdmin', () => {
  it('returns 401 when there is no session or email is not an admin', async () => {
    sessionMock.mockResolvedValue(null)
    const res = await authorizeMcpAdmin(
      new Request('https://selickiy.space/api/admin/mcp/overview'),
      false,
    )
    expect(res).not.toBeNull()
    expect(res!.status).toBe(401)

    sessionMock.mockResolvedValue({ user: { email: 'stranger@example.com' } })
    const res2 = await authorizeMcpAdmin(
      new Request('https://selickiy.space/api/admin/mcp/integrations', { method: 'POST' }),
      true,
    )
    expect(res2!.status).toBe(401)
  })

  it('returns 403 for foreign Origin, malformed Origin or cross-site Sec-Fetch-Site on mutations', async () => {
    sessionMock.mockResolvedValue({ user: { email: 'Admin@Example.com' } })

    const foreignOrigin = await authorizeMcpAdmin(
      new Request('https://selickiy.space/api/admin/mcp/integrations', {
        method: 'POST',
        headers: { Origin: 'https://evil.example.com', Host: 'selickiy.space' },
      }),
      true,
    )
    expect(foreignOrigin!.status).toBe(403)

    const crossSite = await authorizeMcpAdmin(
      new Request('https://selickiy.space/api/admin/mcp/integrations', {
        method: 'POST',
        headers: { 'Sec-Fetch-Site': 'cross-site' },
      }),
      true,
    )
    expect(crossSite!.status).toBe(403)

    const badOrigin = await authorizeMcpAdmin(
      new Request('https://selickiy.space/api/admin/mcp/integrations', {
        method: 'POST',
        headers: { Origin: 'not-a-valid-url' },
      }),
      true,
    )
    expect(badOrigin!.status).toBe(403)

    // GET (non-mutation) does not enforce Origin
    const getOk = await authorizeMcpAdmin(
      new Request('https://selickiy.space/api/admin/mcp/overview', {
        headers: { Origin: 'https://evil.example.com' },
      }),
      false,
    )
    expect(getOk).toBeNull()
  })

  it('allows mutations from matching Host Origin or canonical issuer Origin', async () => {
    sessionMock.mockResolvedValue({ user: { email: 'admin@example.com' } })

    const sameOrigin = await authorizeMcpAdmin(
      new Request('https://selickiy.space/api/admin/mcp/integrations', {
        method: 'POST',
        headers: {
          Origin: 'https://selickiy.space',
          Host: 'selickiy.space',
          'Sec-Fetch-Site': 'same-origin',
        },
      }),
      true,
    )
    expect(sameOrigin).toBeNull()

    // Behind reverse proxy: internal Host differs, but Origin matches canonical issuer
    const viaIssuer = await authorizeMcpAdmin(
      new Request('http://127.0.0.1:3000/api/admin/mcp/settings', {
        method: 'POST',
        headers: {
          Origin: 'https://selickiy.space',
          Host: '127.0.0.1:3000',
        },
      }),
      true,
    )
    expect(viaIssuer).toBeNull()

    const session = await getMcpAdminSession()
    expect(session).toEqual({ email: 'admin@example.com' })
  })

  it('mcpPrivateJson sets private no-store headers', () => {
    const res = mcpPrivateJson({ ok: true })
    expect(res.headers.get('Cache-Control')).toBe('private, no-store, max-age=0')
    expect(res.headers.get('Pragma')).toBe('no-cache')
  })
})
