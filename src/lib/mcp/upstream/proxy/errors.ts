export class UpstreamAuthError extends Error {
  readonly status: number
  readonly code: string

  constructor(
    message = 'Внешний сервис отклонил токен доступа (401).',
    status = 401,
    code = 'UPSTREAM_AUTH_FAILED',
  ) {
    super(message)
    this.name = 'UpstreamAuthError'
    this.status = status
    this.code = code
  }
}

export class UpstreamRateLimitError extends Error {
  readonly retryAfterSec?: number
  readonly status = 429
  readonly code = 'UPSTREAM_RATE_LIMIT'

  constructor(retryAfterSec?: number, message = 'Внешний сервис временно ограничил частоту запросов (429).') {
    super(message)
    this.name = 'UpstreamRateLimitError'
    this.retryAfterSec = retryAfterSec
  }
}

export class InsufficientScopeError extends Error {
  readonly requiredScopes: string[]
  readonly code = 'INSUFFICIENT_SCOPE'

  constructor(requiredScopes: string[], message = 'Insufficient scope to call this tool') {
    super(message)
    this.name = 'InsufficientScopeError'
    this.requiredScopes = requiredScopes
  }
}

export class IncompleteToolsListError extends Error {
  readonly code = 'INCOMPLETE_TOOLS_LIST'

  constructor(message = 'Внешний сервис вернул неполный список инструментов (пагинация не завершена или зациклена).') {
    super(message)
    this.name = 'IncompleteToolsListError'
  }
}
