import { lookup } from 'node:dns/promises'
import ipaddr from 'ipaddr.js'

export class SsrfBlockedError extends Error {
  code = 'SSRF_BLOCKED'
  constructor(message = 'Адрес заблокирован политикой безопасности (разрешены только публичные HTTPS-адреса).') {
    super(message)
    this.name = 'SsrfBlockedError'
  }
}

export class UpstreamRedirectBlockedError extends Error {
  code = 'UPSTREAM_REDIRECT_BLOCKED'
  constructor() {
    super('Внешний сервер вернул перенаправление (3xx), которое прокси не выполняет.')
    this.name = 'UpstreamRedirectBlockedError'
  }
}

const ALLOWED_PUBLIC_RANGES = new Set(['unicast'])
const ALWAYS_ALLOWED_WITH_PRIVATE_FLAG = new Set(['unicast', 'private', 'loopback', 'carrierGradeNat'])
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])
const LINK_LOCAL_V4_CIDR = ipaddr.IPv4.parseCIDR('169.254.0.0/16')
const UNSPECIFIED_V4_CIDR = ipaddr.IPv4.parseCIDR('0.0.0.0/32')
const BROADCAST_V4_CIDR = ipaddr.IPv4.parseCIDR('255.255.255.255/32')

function stripBrackets(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname
}

export function classifyIp(ipString: string): 'public' | 'private' | 'blocked' {
  const clean = stripBrackets(ipString.trim())
  if (!ipaddr.isValid(clean)) return 'blocked'
  let addr = ipaddr.parse(clean)
  if (addr.kind() === 'ipv6') {
    const ipv6 = addr as ipaddr.IPv6
    if (ipv6.isIPv4MappedAddress()) {
      addr = ipv6.toIPv4Address()
    } else {
      const range = ipv6.range()
      if (range === 'unicast') return 'public'
      if (range === 'loopback') return 'private'
      return 'blocked'
    }
  }
  const ipv4 = addr as ipaddr.IPv4
  const range = ipv4.range()
  // Explicitly never allow cloud metadata / link-local / unspecified / broadcast even with allowPrivate.
  if (
    ipv4.match(LINK_LOCAL_V4_CIDR) ||
    ipv4.match(UNSPECIFIED_V4_CIDR) ||
    ipv4.match(BROADCAST_V4_CIDR)
  ) {
    return 'blocked'
  }
  if (ALLOWED_PUBLIC_RANGES.has(range)) return 'public'
  if (ALWAYS_ALLOWED_WITH_PRIVATE_FLAG.has(range)) return 'private'
  return 'blocked'
}

export function isIpAllowed(ipString: string, allowPrivate = false): boolean {
  const kind = classifyIp(ipString)
  if (kind === 'public') return true
  if (kind === 'private' && allowPrivate) return true
  return false
}

export type UrlSafetyOptions = {
  allowPrivate?: boolean
  allowHttp?: boolean // allow http:// (loopback always allowed outside production)
}

export async function assertUrlAllowed(
  rawUrl: string,
  options: UrlSafetyOptions = {},
  deps: { dnsLookup?: typeof lookup } = {},
): Promise<URL> {
  const trimmed = (rawUrl || '').trim()
  if (!trimmed || trimmed.length > 2048) throw new SsrfBlockedError('Пустой или слишком длинный URL.')
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    throw new SsrfBlockedError('Некорректный URL.')
  }
  if (url.username || url.password) throw new SsrfBlockedError('URL не должен содержать логин и пароль.')
  if (url.hash) throw new SsrfBlockedError('URL не должен содержать фрагмент (#).')
  const isLoopbackHttp = url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname.toLowerCase())
  const allowHttp = options.allowHttp || (isLoopbackHttp && process.env.NODE_ENV !== 'production')
  if (url.protocol !== 'https:' && !(allowHttp && url.protocol === 'http:')) {
    throw new SsrfBlockedError('Разрешены только HTTPS-адреса (http допустим только для localhost вне production).')
  }

  const hostname = url.hostname.toLowerCase()
  const bareHost = stripBrackets(hostname)
  if (!bareHost) throw new SsrfBlockedError('Пустое имя хоста.')
  if (bareHost === 'metadata.google.internal' || bareHost.endsWith('.metadata.google.internal')) {
    throw new SsrfBlockedError('Доступ к metadata-серверам облаков запрещён.')
  }

  if (ipaddr.isValid(bareHost)) {
    const isLoopbackIp = classifyIp(bareHost) === 'private' && LOOPBACK_HOSTS.has(bareHost)
    if (!isIpAllowed(bareHost, options.allowPrivate) && !(isLoopbackIp && allowHttp)) {
      throw new SsrfBlockedError('IP-адрес запрещён политикой безопасности.')
    }
    return url
  }

  const dns = deps.dnsLookup || lookup
  let records: Array<{ address: string }>
  try {
    const resolved = await dns(bareHost, { all: true, verbatim: true })
    records = Array.isArray(resolved) ? resolved : [resolved]
  } catch {
    throw new SsrfBlockedError('Не удалось определить IP-адрес домена.')
  }
  if (!records.length) throw new SsrfBlockedError('Домен не имеет IP-адресов.')
  const allowLoopbackHttp = allowHttp && isLoopbackHttp
  for (const record of records) {
    const bareRecord = stripBrackets(record.address)
    const isLoopbackIp = classifyIp(bareRecord) === 'private' && LOOPBACK_HOSTS.has(bareRecord)
    if (!isIpAllowed(bareRecord, options.allowPrivate) && !(isLoopbackIp && allowLoopbackHttp)) {
      throw new SsrfBlockedError('Домен указывает на приватный или служебный IP-адрес.')
    }
  }
  return url
}

export async function readResponseTextLimited(response: Response, maxBytes: number): Promise<string> {
  const contentLength = response.headers.get('content-length')
  if (contentLength && Number(contentLength) > maxBytes) {
    throw new Error('Ответ внешнего сервера превышает допустимый размер.')
  }
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  let completed = false
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) {
        completed = true
        break
      }
      if (value) {
        total += value.byteLength
        if (total > maxBytes) throw new Error('Ответ внешнего сервера превышает допустимый размер.')
        chunks.push(value)
      }
    }
  } finally {
    if (!completed) {
      await reader.cancel().catch(() => undefined)
    }
    reader.releaseLock()
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(merged)
}

export async function fetchSafeText(
  rawUrl: string,
  init: RequestInit = {},
  options: UrlSafetyOptions & { timeoutMs?: number; maxBytes?: number } = {},
): Promise<{ status: number; headers: Headers; text: string; finalUrl: URL }> {
  const safeUrl = await assertUrlAllowed(rawUrl, options)
  const response = await fetch(safeUrl.toString(), {
    ...init,
    redirect: 'manual',
    signal: init.signal ?? AbortSignal.timeout(options.timeoutMs ?? 8000),
  })
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => undefined)
    throw new UpstreamRedirectBlockedError()
  }
  const text = await readResponseTextLimited(response, options.maxBytes ?? 256 * 1024)
  return { status: response.status, headers: response.headers, text, finalUrl: safeUrl }
}
