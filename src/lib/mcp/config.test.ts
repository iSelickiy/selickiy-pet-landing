import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  getCanonicalIssuer,
  getMcpResourceUrl,
  getPrmUrl,
  mcpSettingsPatchSchema,
  validateIssuerUrl,
} from '@/lib/mcp/config'

beforeEach(() => {
  delete process.env.MCP_OAUTH_ISSUER
  process.env.NEXTAUTH_URL = 'https://selickiy.space'
  process.env.NEXT_PUBLIC_SITE_URL = 'https://www.selickiy.space'
})

afterEach(() => {
  delete process.env.MCP_OAUTH_ISSUER
  delete process.env.NEXTAUTH_URL
  delete process.env.NEXT_PUBLIC_SITE_URL
})

describe('mcp config URLs', () => {
  it('normalizes issuer without trailing slash and enforces https outside loopback dev', () => {
    expect(validateIssuerUrl('https://selickiy.space/', 'production')).toBe('https://selickiy.space')
    expect(validateIssuerUrl('http://localhost:3000', 'development')).toBe('http://localhost:3000')
    expect(() => validateIssuerUrl('http://selickiy.space', 'production')).toThrow()
    expect(() => validateIssuerUrl('https://selickiy.space/path', 'production')).toThrow()
  })

  it('prefers runtime NEXTAUTH_URL over build-time NEXT_PUBLIC_SITE_URL without any extra env', () => {
    expect(getCanonicalIssuer()).toBe('https://selickiy.space')
    expect(getMcpResourceUrl('my-tool')).toBe('https://selickiy.space/mcp/my-tool')
    expect(getPrmUrl('https://selickiy.space/mcp/my-tool')).toBe(
      'https://selickiy.space/.well-known/oauth-protected-resource/mcp/my-tool',
    )
  })

  it('partial settings schema never injects defaults for omitted keys', () => {
    expect(mcpSettingsPatchSchema.parse({ codeTtlSeconds: 120 })).toEqual({ codeTtlSeconds: 120 })
  })
})
