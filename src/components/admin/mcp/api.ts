'use client'

import { readApiError } from '@/lib/clientApi'

export class ApiClientError extends Error {
  fields?: Record<string, string>
  status?: number

  constructor(message: string, options?: { fields?: Record<string, string>; status?: number }) {
    super(message)
    this.name = 'ApiClientError'
    if (options?.fields) this.fields = options.fields
    if (options?.status !== undefined) this.status = options.status
  }
}

type ApiFetchOptions = {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE'
  body?: unknown
  fallbackMessage?: string
}

export async function apiFetch<T>(url: string, options: ApiFetchOptions = {}): Promise<T> {
  const { method = 'GET', body, fallbackMessage = 'Не удалось выполнить запрос' } = options
  const init: RequestInit = {
    method,
    cache: 'no-store',
    credentials: 'same-origin',
  }
  if (body !== undefined) {
    init.headers = { 'Content-Type': 'application/json' }
    init.body = JSON.stringify(body)
  } else if (method !== 'GET') {
    init.headers = { 'Content-Type': 'application/json' }
    init.body = '{}'
  }

  let response: Response
  try {
    response = await fetch(url, init)
  } catch {
    throw new ApiClientError('Не удалось выполнить запрос — проверьте соединение и попробуйте ещё раз')
  }

  if (!response.ok) {
    let fields: Record<string, string> | undefined
    try {
      const cloned = response.clone()
      const data: unknown = await cloned.json()
      if (data && typeof data === 'object' && 'error' in data) {
        const err = (data as { error?: unknown }).error
        if (err && typeof err === 'object' && 'fields' in err) {
          const rawFields = (err as { fields?: unknown }).fields
          if (rawFields && typeof rawFields === 'object' && !Array.isArray(rawFields)) {
            const cleaned: Record<string, string> = {}
            for (const [key, value] of Object.entries(rawFields)) {
              if (typeof value === 'string') cleaned[key] = value
            }
            if (Object.keys(cleaned).length > 0) fields = cleaned
          }
        }
      }
    } catch {
      // readApiError ниже прочитает основной текст ошибки
    }
    const message = await readApiError(response, fallbackMessage)
    throw new ApiClientError(typeof message === 'string' && message ? message : fallbackMessage, { fields, status: response.status })
  }

  try {
    return (await response.json()) as T
  } catch {
    throw new ApiClientError('Сервер вернул неожиданный ответ — попробуйте обновить страницу')
  }
}

export function getErrorMessage(caught: unknown, fallback = 'Не удалось выполнить действие'): string {
  if (caught instanceof Error && caught.message) return caught.message
  return fallback
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      // Переходим к резервному способу ниже
    }
  }
  if (typeof document === 'undefined') return false
  try {
    const textarea = document.createElement('textarea')
    textarea.value = text
    textarea.setAttribute('readonly', '')
    textarea.style.position = 'fixed'
    textarea.style.top = '-9999px'
    textarea.style.opacity = '0'
    document.body.appendChild(textarea)
    textarea.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(textarea)
    return Boolean(ok)
  } catch {
    return false
  }
}

export function openBlankTabSafely(): Window | null {
  if (typeof window === 'undefined') return null
  try {
    const tab = window.open('about:blank', '_blank')
    if (tab) {
      try {
        tab.opener = null
      } catch {
        // Некоторые браузеры запрещают запись opener — окно всё равно открыто безопасно
      }
    }
    return tab
  } catch {
    return null
  }
}

export function closeTabSafely(tab: Window | null): void {
  if (!tab) return
  try {
    if (!tab.closed) tab.close()
  } catch {
    // Игнорируем ошибки закрытия уже закрытой вкладки
  }
}

export function navigateTabSafely(tab: Window | null, url: string): boolean {
  if (!tab) return false
  try {
    if (tab.closed) return false
    tab.location.href = url
    return true
  } catch {
    return false
  }
}

export function isSafeExternalAuthorizeUrl(value: unknown): value is string {
  if (typeof value !== 'string' || !value.trim()) return false
  try {
    const url = new URL(value.trim())
    if (url.protocol === 'https:') return true
    if (url.protocol === 'http:' && ['localhost', '127.0.0.1', '::1', '[::1]'].includes(url.hostname)) return true
    return false
  } catch {
    return false
  }
}
