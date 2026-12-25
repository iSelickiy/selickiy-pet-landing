import { describe, expect, it } from 'vitest'
import { safeAdminCallbackUrl } from '@/lib/authRedirect'

describe('safeAdminCallbackUrl', () => {
  it('allows relative admin, oauth authorize and consent paths', () => {
    expect(safeAdminCallbackUrl('/oauth/authorize?client_id=abc&state=1')).toBe('/oauth/authorize?client_id=abc&state=1')
    expect(safeAdminCallbackUrl('/oauth/consent?req=123')).toBe('/oauth/consent?req=123')
    expect(safeAdminCallbackUrl('/admin/mcp')).toBe('/admin/mcp')
  })

  it('rejects open redirects, login loops and control characters', () => {
    expect(safeAdminCallbackUrl('/admin/login')).toBe('/admin/profile')
    expect(safeAdminCallbackUrl('https://evil.example')).toBe('/admin/profile')
    expect(safeAdminCallbackUrl('//evil.example')).toBe('/admin/profile')
    expect(safeAdminCallbackUrl('/\\evil.example')).toBe('/admin/profile')
    expect(safeAdminCallbackUrl('javascript:alert(1)')).toBe('/admin/profile')
    expect(safeAdminCallbackUrl('/admin/mcp\nInjected: header')).toBe('/admin/profile')
    expect(safeAdminCallbackUrl(null)).toBe('/admin/profile')
  })
})
