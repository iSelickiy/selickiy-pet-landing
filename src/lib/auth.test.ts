import { afterEach, describe, expect, it, vi } from 'vitest'
import { getServerSession } from 'next-auth'
import { isAllowedAdminEmail } from '@/lib/auth'
import { requireAdmin } from '@/lib/api'

vi.mock('next-auth', () => ({
  getServerSession: vi.fn(),
}))
vi.mock('next-auth/providers/google', () => ({
  default: () => ({ id: 'google', name: 'Google', type: 'oauth' }),
}))

afterEach(() => {
  vi.clearAllMocks()
  delete process.env.ADMIN_EMAILS
})

describe('admin email authorization', () => {
  it('checks email case-insensitively against ADMIN_EMAILS', () => {
    process.env.ADMIN_EMAILS = 'Owner@Example.com, second@example.com '
    expect(isAllowedAdminEmail('owner@example.com')).toBe(true)
    expect(isAllowedAdminEmail('SECOND@example.com')).toBe(true)
    expect(isAllowedAdminEmail('stranger@example.com')).toBe(false)
    expect(isAllowedAdminEmail(null)).toBe(false)
  })

  it('requireAdmin rejects sessions whose email was removed from ADMIN_EMAILS', async () => {
    process.env.ADMIN_EMAILS = 'owner@example.com'
    vi.mocked(getServerSession).mockResolvedValueOnce({ user: { email: 'owner@example.com' } } as never)
    await expect(requireAdmin()).resolves.toBe(true)

    vi.mocked(getServerSession).mockResolvedValueOnce({ user: { email: 'removed@example.com' } } as never)
    await expect(requireAdmin()).resolves.toBe(false)

    vi.mocked(getServerSession).mockResolvedValueOnce(null)
    await expect(requireAdmin()).resolves.toBe(false)
  })
})
