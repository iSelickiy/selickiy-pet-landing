const ALLOWED_PREFIXES = ['/admin/', '/oauth/authorize', '/oauth/consent']
const MAX_CALLBACK_LEN = 2048

export function safeAdminCallbackUrl(raw: string | null | undefined): string {
  if (!raw || typeof raw !== 'string') return '/admin/profile'
  if (raw.length > MAX_CALLBACK_LEN) return '/admin/profile'
  if (!raw.startsWith('/') || raw.startsWith('//') || raw.startsWith('/\\')) return '/admin/profile'
  if (/[\u0000-\u001f\u007f]/.test(raw)) return '/admin/profile'
  const pathPart = raw.split(/[?#]/)[0]
  if (pathPart === '/admin/login' || pathPart.startsWith('/admin/login?')) return '/admin/profile'
  if (!ALLOWED_PREFIXES.some((prefix) => pathPart.startsWith(prefix))) return '/admin/profile'
  return raw
}
