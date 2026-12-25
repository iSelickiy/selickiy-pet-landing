import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  SecretsKeyMissingError,
  decryptSecret,
  encryptSecret,
  hashToken,
  randomToken,
  redactSecrets,
  safeEqual,
} from '@/lib/mcp/crypto'

beforeEach(() => {
  delete process.env.MCP_SECRETS_KEY
  process.env.NEXTAUTH_SECRET = 'test-nextauth-secret-value-at-least-32-chars-long'
})

afterEach(() => {
  delete process.env.MCP_SECRETS_KEY
  delete process.env.NEXTAUTH_SECRET
})

describe('mcp crypto (zero-config key derivation)', () => {
  it('derives AES-256-GCM key from NEXTAUTH_SECRET without any MCP_SECRETS_KEY env', () => {
    const a = encryptSecret('AQAAA-secret-token')
    const b = encryptSecret('AQAAA-secret-token')
    expect(a).not.toBe(b)
    expect(a.startsWith('v1.')).toBe(true)
    expect(a).not.toContain('AQAAA')
    expect(decryptSecret(a)).toBe('AQAAA-secret-token')
    expect(decryptSecret(b)).toBe('AQAAA-secret-token')
  })

  it('also supports optional explicit MCP_SECRETS_KEY override', () => {
    process.env.MCP_SECRETS_KEY = Buffer.alloc(32, 7).toString('base64')
    const a = encryptSecret('explicit-key-payload')
    expect(decryptSecret(a)).toBe('explicit-key-payload')
    delete process.env.MCP_SECRETS_KEY
    expect(() => decryptSecret(a)).toThrow()
  })

  it('rejects tampered ciphertext', () => {
    const encoded = encryptSecret('super-secret-value')
    const parts = encoded.split('.')
    const cipher = parts[3]
    const mutated = (cipher.startsWith('A') ? 'B' : 'A') + cipher.slice(1)
    parts[3] = mutated
    expect(() => decryptSecret(parts.join('.'))).toThrow()
  })

  it('fails closed only when neither secret is configured and never decrypts after secret change', () => {
    const encoded = encryptSecret('hello-secret')
    delete process.env.NEXTAUTH_SECRET
    expect(() => encryptSecret('abc')).toThrow(SecretsKeyMissingError)
    process.env.NEXTAUTH_SECRET = 'different-nextauth-secret-value-for-other-install'
    expect(() => decryptSecret(encoded)).toThrow()
  })

  it('provides hashing, random tokens, safe comparison and redaction', () => {
    expect(hashToken('abc')).toHaveLength(64)
    const t1 = randomToken('mcp_at_')
    const t2 = randomToken('mcp_at_')
    expect(t1.startsWith('mcp_at_')).toBe(true)
    expect(t1).not.toBe(t2)
    expect(safeEqual('abc', 'abc')).toBe(true)
    expect(safeEqual('abc', 'abd')).toBe(false)
    expect(safeEqual('abc', 'abcd')).toBe(false)
    expect(redactSecrets('token=secret123 ok', ['secret123'])).toBe('token=[redacted] ok')
    expect(redactSecrets('keep ab short', ['ab'])).toBe('keep ab short')
  })
})
