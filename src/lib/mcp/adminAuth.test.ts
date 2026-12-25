import { afterEach, describe, expect, it, vi } from 'vitest'
import { getServerSession } from 'next-auth'
import { authorizeMcpAdmin } from '@/lib/mcp/adminAuth'

vi.mock('next-auth', () => ({
  getServerSession: vi.fn(),
}))
vi.mock('next-auth/providers/google', () => ({
  default: () => ({ id: 'google', name: 'Google', type: 'oauth' }),
}))

afterEach(() => {
  vi.clearAllMocks()
  vi.unstubAllEnvs()
})

function post(headers: Record<string, string> = {}) {
  return new Request('https://selickiy.space/api/admin/mcp/settings', { method: 'POST', headers })
}

describe('authorizeMcpAdmin CSRF hardening', () => {
  it('rejects downgrade http Origin in production, missing Origin+Sec-Fetch-Site, and cross-site Sec-Fetch-Site with valid Origin', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('MCP_OAUTH_ISSUER', 'https://selickiy.space')
    vi.stubEnv('ADMIN_EMAILS', 'admin@example.com')
    vi.mocked(getServerSession).mockResolvedValue({ user: { email: 'admin@example.com' } })

    const downgrade = await authorizeMcpAdmin(post({ Origin: 'http://selickiy.space', Host: 'selickiy.space' }), true)
    expect(downgrade?.status).toBe(403)

    const missingBoth = await authorizeMcpAdmin(post({ Host: 'selickiy.space' }), true)
    expect(missingBoth?.status).toBe(403)

    const crossSiteWithOrigin = await authorizeMcpAdmin(
      post({ Origin: 'https://selickiy.space', Host: 'selickiy.space', 'Sec-Fetch-Site': 'cross-site' }),
      true,
    )
    expect(crossSiteWithOrigin?.status).toBe(403)
  })

  it('allows matching https Origin+Host and canonical issuer behind internal proxy host', async () => {
    vi.stubEnv('MCP_OAUTH_ISSUER', 'https://selickiy.space')
    vi.stubEnv('ADMIN_EMAILS', 'admin@example.com')
    vi.mocked(getServerSession).mockResolvedValue({ user: { email: 'admin@example.com' } })

    await expect(
      authorizeMcpAdmin(post({ Origin: 'https://selickiy.space', Host: 'selickiy.space', 'Sec-Fetch-Site': 'same-origin' }), true),
    ).resolves.toBeNull()
    await expect(
      authorizeMcpAdmin(post({ Origin: 'https://selickiy.space', Host: '127.0.0.1:3000' }), true),
    ).resolves.toBeNull()
  })
})
