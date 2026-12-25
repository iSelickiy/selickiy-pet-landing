import { z } from 'zod'
import { SsrfBlockedError, assertUrlAllowed } from '@/lib/mcp/ssrf'
import { filterDownstreamScopes, splitScopes } from '@/lib/mcp/serialization'
import { AdminServiceError } from './errors'

export const SLUG_REGEX = /^[a-z0-9][a-z0-9-]{0,62}$/

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/
const EXTRA_AUTH_KEY_RE = /^[A-Za-z0-9_-]{1,64}=.*$/
const FORBIDDEN_EXTRA_AUTH_KEYS = new Set([
  'client_id',
  'redirect_uri',
  'response_type',
  'code_challenge',
  'code_challenge_method',
  'state',
  'scope',
])

export function isLoopbackHostname(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.trim().toLowerCase())
}

export function isLoopbackHttpUrl(url: URL): boolean {
  return url.protocol === 'http:' && isLoopbackHostname(url.hostname)
}

function fieldValidationError(field: string, message: string): AdminServiceError {
  return new AdminServiceError(400, 'VALIDATION_ERROR', message, { [field]: message })
}

function assertCleanUrlString(rawUrl: string, maxLength = 2048): string {
  const trimmed = (rawUrl || '').trim()
  if (!trimmed || trimmed.length > maxLength) {
    throw new SsrfBlockedError(`URL не должен быть пустым и превышать ${maxLength} символов.`)
  }
  if (rawUrl.includes('#') || trimmed.includes('#')) {
    throw new SsrfBlockedError('URL не должен содержать фрагмент (#), включая пустой # в конце.')
  }
  if (CONTROL_CHARS_RE.test(rawUrl)) {
    throw new SsrfBlockedError('URL не должен содержать управляющие символы или переносы строк.')
  }
  return trimmed
}

/**
 * OAuth endpoints (authorize/token/registration) must be https without userinfo or fragment.
 * http is allowed only for loopback hosts outside production.
 */
export async function assertOAuthEndpointUrl(rawUrl: string): Promise<void> {
  const trimmed = assertCleanUrlString(rawUrl, 1000)
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new SsrfBlockedError('Некорректный URL.')
  }
  if (parsed.username || parsed.password || parsed.hash || !parsed.hostname) {
    throw new SsrfBlockedError('URL не должен содержать логин, пароль или фрагмент (#).')
  }
  const loopbackHost = isLoopbackHostname(parsed.hostname)
  const loopbackHttp = isLoopbackHttpUrl(parsed)
  if (loopbackHttp && process.env.NODE_ENV === 'production') {
    throw new SsrfBlockedError('В production OAuth URL должен использовать HTTPS.')
  }
  if (parsed.protocol !== 'https:' && !loopbackHttp) {
    throw new SsrfBlockedError('OAuth URL должен использовать HTTPS (http допустим только для localhost вне production).')
  }
  await assertUrlAllowed(trimmed, {
    allowPrivate: loopbackHost,
    allowHttp: loopbackHttp && process.env.NODE_ENV !== 'production',
  })
}

export async function assertIntegrationUpstreamUrl(rawUrl: string, allowPrivate: boolean): Promise<void> {
  await assertUrlAllowed(rawUrl, { allowPrivate })
}

/**
 * userInfoUrl receives the upstream access token in the Authorization header,
 * so it must pass the strict SSRF policy (HTTPS or loopback HTTP outside prod,
 * no cloud metadata / link-local IPs, private IPs only when allowPrivate=true).
 */
export async function validateUserInfoUrlValue(raw: string, allowPrivate: boolean): Promise<string> {
  if (!raw || !raw.trim()) return ''
  let trimmed: string
  try {
    trimmed = assertCleanUrlString(raw, 2048)
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Некорректный URL профиля'
    throw fieldValidationError('userInfoUrl', message)
  }
  try {
    await assertUrlAllowed(trimmed, { allowPrivate })
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : 'Адрес профиля заблокирован политикой безопасности (разрешены только публичные HTTPS-адреса).'
    throw fieldValidationError('userInfoUrl', message)
  }
  return trimmed
}

/**
 * upstreamRedirectUri goes into the provider's redirect_uri query parameter;
 * our server never fetches it, so format checks (https or loopback http outside prod) suffice.
 */
export function validateUpstreamRedirectUriValue(raw: string): string {
  if (!raw || !raw.trim()) return ''
  if (raw.length > 2048 || raw.includes('#') || CONTROL_CHARS_RE.test(raw)) {
    throw fieldValidationError(
      'upstreamRedirectUri',
      'Redirect URI для ручного кода не должен содержать #, пробелы или управляющие символы и превышать 2048 символов',
    )
  }
  const trimmed = raw.trim()
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    throw fieldValidationError('upstreamRedirectUri', 'Некорректный Redirect URI для ручного кода')
  }
  const allowedHttp = url.protocol === 'http:' && isLoopbackHostname(url.hostname) && process.env.NODE_ENV !== 'production'
  if (
    (url.protocol !== 'https:' && !allowedHttp) ||
    url.username ||
    url.password ||
    url.hash ||
    !url.hostname ||
    /\s/.test(trimmed)
  ) {
    throw fieldValidationError(
      'upstreamRedirectUri',
      'Redirect URI должен использовать https: (или http://localhost вне production) и не содержать # или логин/пароль',
    )
  }
  return trimmed
}

/**
 * providerAccessUrl is rendered as a browser <a href> link for the owner: strict https only.
 */
export function validateProviderAccessUrlValue(raw: string): string {
  if (!raw || !raw.trim()) return ''
  const trimmed = raw.trim()
  if (trimmed.length > 1000 || CONTROL_CHARS_RE.test(raw) || /\s/.test(trimmed)) {
    throw fieldValidationError(
      'providerAccessUrl',
      'Ссылка на управление доступами должна быть корректным https:// URL без пробелов и управляющих символов (до 1000 символов)',
    )
  }
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    throw fieldValidationError('providerAccessUrl', 'Некорректная ссылка на управление доступами (нужен https:// URL)')
  }
  if (url.protocol !== 'https:' || url.username || url.password || !url.hostname) {
    throw fieldValidationError(
      'providerAccessUrl',
      'Ссылка на управление доступами должна начинаться с https:// и не содержать логин/пароль',
    )
  }
  return trimmed
}

/**
 * extraAuthParams: one key=value per line. Standard OAuth params cannot be overridden.
 */
export function validateExtraAuthParamsValue(raw: string): string {
  if (!raw || !raw.trim()) return ''
  if (raw.length > 2000) {
    throw fieldValidationError('extraAuthParams', 'Доп. параметры входа не должны превышать 2000 символов')
  }
  const lines = raw
    .replace(/\r/g, '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)

  if (lines.length > 20) {
    throw fieldValidationError('extraAuthParams', 'Доп. параметров входа может быть не более 20 строк')
  }
  for (const line of lines) {
    if (!EXTRA_AUTH_KEY_RE.test(line) || CONTROL_CHARS_RE.test(line)) {
      throw fieldValidationError(
        'extraAuthParams',
        `Неверный формат доп. параметра «${line.slice(0, 60)}». Формат: по одному ключ=значение в строке (ключ: латинские буквы, цифры, _ или -)`,
      )
    }
    const key = line.slice(0, line.indexOf('='))
    if (FORBIDDEN_EXTRA_AUTH_KEYS.has(key)) {
      throw fieldValidationError(
        'extraAuthParams',
        'В доп. параметрах нельзя переопределять стандартные параметры OAuth (client_id, redirect_uri, scope, state и т.д.)',
      )
    }
  }
  return lines.join('\n')
}

const redirectUrisShapeSchema = z
  .array(z.string().max(2048))
  .min(1, 'Укажите хотя бы один redirect URI')
  .max(20, 'Можно указать не более 20 redirect URI')

export function validateRedirectUris(input: unknown): string[] {
  const parsed = redirectUrisShapeSchema.safeParse(input)
  if (!parsed.success) {
    const message = parsed.error.issues[0]?.message || 'Некорректный список redirect URI'
    throw new AdminServiceError(400, 'VALIDATION_ERROR', message, { redirectUris: message })
  }

  const result: string[] = []
  for (const raw of parsed.data) {
    const value = raw.trim()
    if (value.length === 0 || value.length > 2048) {
      const message = 'Redirect URI не должен быть пустым и не должен превышать 2048 символов'
      throw new AdminServiceError(400, 'VALIDATION_ERROR', message, { redirectUris: message })
    }
    if (value.includes('#')) {
      const message = 'Redirect URI не должен содержать фрагмент (#), включая пустой # в конце'
      throw new AdminServiceError(400, 'VALIDATION_ERROR', message, { redirectUris: message })
    }
    if (/[\s\u0000-\u001f\u007f]/.test(value)) {
      const message = 'Redirect URI не должен содержать пробелы, переносы строк или управляющие символы'
      throw new AdminServiceError(400, 'VALIDATION_ERROR', message, { redirectUris: message })
    }

    let url: URL
    try {
      url = new URL(value)
    } catch {
      const message = `Некорректный redirect URI: ${value.slice(0, 120)}`
      throw new AdminServiceError(400, 'VALIDATION_ERROR', message, { redirectUris: message })
    }
    const validScheme =
      url.protocol === 'https:' || (url.protocol === 'http:' && isLoopbackHostname(url.hostname))
    if (!validScheme || url.hash || url.username || url.password || !url.hostname) {
      const message =
        'Redirect URI должен использовать https: (или http://localhost, http://127.0.0.1, http://[::1]) и не содержать # или логин/пароль'
      throw new AdminServiceError(400, 'VALIDATION_ERROR', message, { redirectUris: message })
    }
    if (!result.includes(value)) result.push(value)
  }
  return result
}

export function sanitizeClientName(input: unknown): string {
  if (typeof input !== 'string') {
    throw new AdminServiceError(400, 'VALIDATION_ERROR', 'Укажите название клиента', {
      clientName: 'Укажите название клиента',
    })
  }
  const cleaned = input.replace(/[\u0000-\u001f\u007f]/g, '').trim()
  if (cleaned.length < 1 || cleaned.length > 120) {
    throw new AdminServiceError(
      400,
      'VALIDATION_ERROR',
      'Название клиента должно быть от 1 до 120 символов',
      { clientName: 'Название клиента должно быть от 1 до 120 символов' },
    )
  }
  return cleaned
}

export function normalizeDefaultScopes(raw: string | null | undefined): string {
  const filtered = filterDownstreamScopes(splitScopes(raw))
  return filtered.length > 0 ? filtered.join(' ') : 'mcp:read'
}
