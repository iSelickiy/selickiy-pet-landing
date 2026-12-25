import { describe, expect, it, vi } from 'vitest'
import {
  SsrfBlockedError,
  UpstreamRedirectBlockedError,
  assertUrlAllowed,
  classifyIp,
  fetchSafeText,
  isIpAllowed,
} from '@/lib/mcp/ssrf'

describe('mcp ssrf protections', () => {
  it('classifies public, private and special IPs correctly', () => {
    expect(classifyIp('8.8.8.8')).toBe('public')
    expect(classifyIp('10.0.0.5')).toBe('private')
    expect(classifyIp('172.16.1.1')).toBe('private')
    expect(classifyIp('192.168.1.1')).toBe('private')
    expect(classifyIp('127.0.0.1')).toBe('private')
    expect(classifyIp('::1')).toBe('private')
    expect(classifyIp('::ffff:127.0.0.1')).toBe('private')
    expect(classifyIp('::ffff:8.8.8.8')).toBe('public')
    expect(classifyIp('169.254.169.254')).toBe('blocked')
    expect(classifyIp('fe80::1')).toBe('blocked')
    expect(classifyIp('0.0.0.0')).toBe('blocked')
  })

  it('never allows metadata IPs even when allowPrivate is true', () => {
    expect(isIpAllowed('169.254.169.254', true)).toBe(false)
    expect(isIpAllowed('10.1.2.3', true)).toBe(true)
    expect(isIpAllowed('10.1.2.3', false)).toBe(false)
  })

  it('rejects credentials, fragments, unsafe schemes and private DNS targets', async () => {
    await expect(assertUrlAllowed('http://example.com/mcp')).rejects.toThrow(SsrfBlockedError)
    await expect(assertUrlAllowed('https://user:pass@example.com/mcp')).rejects.toThrow(SsrfBlockedError)
    await expect(assertUrlAllowed('https://example.com/mcp#frag')).rejects.toThrow(SsrfBlockedError)
    await expect(assertUrlAllowed('https://169.254.169.254/latest')).rejects.toThrow(SsrfBlockedError)

    const fakeDns = vi.fn(async () => [{ address: '192.168.0.10' }]) as never
    await expect(
      assertUrlAllowed('https://internal.example.com/mcp', {}, { dnsLookup: fakeDns }),
    ).rejects.toThrow(SsrfBlockedError)

    const publicDns = vi.fn(async () => [{ address: '8.8.8.8' }]) as never
    const ok = await assertUrlAllowed('https://public.example.com/mcp', {}, { dnsLookup: publicDns })
    expect(ok.hostname).toBe('public.example.com')
  })

  it('allows localhost http outside production for local tests (both literal IP and DNS localhost)', async () => {
    const url = await assertUrlAllowed('http://127.0.0.1:9999/mcp')
    expect(url.port).toBe('9999')
    const fakeLocalDns = vi.fn(async () => [{ address: '127.0.0.1' }]) as never
    const viaHostname = await assertUrlAllowed('http://localhost:9999/mcp', {}, { dnsLookup: fakeLocalDns })
    expect(viaHostname.hostname).toBe('localhost')
    await expect(
      assertUrlAllowed('https://localhost:9999/mcp', {}, { dnsLookup: fakeLocalDns }),
    ).rejects.toThrow(SsrfBlockedError)
  })

  it('blocks HTTP redirects and oversized bodies in fetchSafeText', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { Location: 'http://127.0.0.1/' } }),
    )
    await expect(fetchSafeText('http://127.0.0.1:12345/start')).rejects.toThrow(UpstreamRedirectBlockedError)

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('x'.repeat(500), { status: 200, headers: { 'Content-Length': '500' } }),
    )
    await expect(fetchSafeText('http://127.0.0.1:12345/big', {}, { maxBytes: 100 })).rejects.toThrow()

    vi.restoreAllMocks()
  })
})
