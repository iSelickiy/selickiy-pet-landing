import crypto from 'node:crypto'

export class HttpError extends Error {
  constructor(status, message, code = 'CONTROL_ERROR') {
    super(message)
    this.status = status
    this.code = code
  }
}

export function tokensMatch(received, expected) {
  const left = Buffer.from(String(received || ''))
  const right = Buffer.from(String(expected || ''))
  return left.length === right.length && left.length > 0 && crypto.timingSafeEqual(left, right)
}

export const containerActions = new Set(['start', 'stop', 'restart'])
export const protectedContainers = new Set([
  'bigvps-control',
  'obsidian-couchdb',
  'selickiy-landing-app-1',
  'selickiy-landing-db-1',
  'selickiy-landing-migrate-1',
  'traefik',
])

export function assertContainerAction(name, action) {
  if (!/^[/a-zA-Z0-9_.-]+$/.test(String(name))) {
    throw new HttpError(400, 'Некорректное имя контейнера', 'INVALID_CONTAINER')
  }
  if (!containerActions.has(action)) {
    throw new HttpError(400, 'Поддерживаются start, stop и restart', 'INVALID_CONTAINER_ACTION')
  }
  if (protectedContainers.has(String(name).replace(/^\//, ''))) {
    throw new HttpError(409, 'Этот контейнер защищён от действий через админку', 'PROTECTED_CONTAINER')
  }
}
