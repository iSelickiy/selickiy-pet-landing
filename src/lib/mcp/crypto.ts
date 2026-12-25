import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto'

export class SecretsKeyMissingError extends Error {
  code = 'MCP_SECRETS_NOT_CONFIGURED'
  constructor() {
    super('Ключ шифрования недоступен: проверьте настройку секрета сессии приложения (NEXTAUTH_SECRET).')
    this.name = 'SecretsKeyMissingError'
  }
}

export class SecretDecryptError extends Error {
  code = 'SECRET_DECRYPT_FAILED'
  constructor() {
    super('Не удалось расшифровать сохранённый секрет. Проверьте ключ MCP_SECRETS_KEY или переподключите доступ.')
    this.name = 'SecretDecryptError'
  }
}

const KEY_CACHE = new Map<string, Buffer>()

function getEncryptionKey(): Buffer {
  const raw = (process.env.MCP_SECRETS_KEY || '').trim()
  const nextAuthSecret = process.env.NEXTAUTH_SECRET || ''
  const cacheKey = raw ? `raw:${raw}` : `nextauth:${nextAuthSecret}`
  const cached = KEY_CACHE.get(cacheKey)
  if (cached) return cached

  let key: Buffer
  if (raw) {
    key = Buffer.from(raw, 'base64')
    if (key.length !== 32) throw new SecretsKeyMissingError()
  } else {
    if (!nextAuthSecret) throw new SecretsKeyMissingError()
    // Zero-config default: derive an independent 32-byte AES key from the existing server session secret.
    key = Buffer.from(
      hkdfSync(
        'sha256',
        Buffer.from(nextAuthSecret, 'utf8'),
        Buffer.from('selickiy-mcp-proxy-v1', 'utf8'),
        Buffer.from('upstream-token-aes-gcm', 'utf8'),
        32,
      ),
    )
  }
  KEY_CACHE.set(cacheKey, key)
  return key
}

export function encryptSecret(plaintext: string): string {
  const key = getEncryptionKey()
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `v1.${iv.toString('base64url')}.${tag.toString('base64url')}.${encrypted.toString('base64url')}`
}

export function decryptSecret(encoded: string): string {
  const key = getEncryptionKey()
  try {
    const parts = encoded.split('.')
    if (parts.length !== 4 || parts[0] !== 'v1') throw new SecretDecryptError()
    const iv = Buffer.from(parts[1], 'base64url')
    const tag = Buffer.from(parts[2], 'base64url')
    const data = Buffer.from(parts[3], 'base64url')
    if (iv.length !== 12 || tag.length !== 16) throw new SecretDecryptError()
    const decipher = createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8')
  } catch {
    throw new SecretDecryptError()
  }
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

export function hashToken(token: string): string {
  return sha256Hex(token)
}

export function randomToken(prefix = ''): string {
  return `${prefix}${randomBytes(32).toString('base64url')}`
}

export function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

export function redactSecrets(text: string, secrets: Array<string | null | undefined>): string {
  let result = text
  for (const secret of secrets) {
    if (secret && secret.trim().length >= 4) {
      result = result.split(secret).join('[redacted]')
    }
  }
  return result
}

export function safeLogErrorMeta(error: unknown): { name: string; code?: string; status?: number } {
  if (!error || typeof error !== 'object') return { name: typeof error }
  const record = error as Record<string, unknown>
  const code = typeof record.code === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(record.code) ? record.code : undefined
  const status = typeof record.status === 'number' && Number.isInteger(record.status) ? record.status : undefined
  return {
    name: typeof record.name === 'string' ? record.name.slice(0, 60) : 'Error',
    ...(code ? { code } : {}),
    ...(status !== undefined ? { status } : {}),
  }
}
