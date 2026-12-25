import { describe, expect, it } from 'vitest'
import { IncompleteToolsListError, InsufficientScopeError, UpstreamAuthError, UpstreamRateLimitError } from './errors'

describe('proxy error classes', () => {
  it('UpstreamAuthError carries status, code and name', () => {
    const err = new UpstreamAuthError()
    expect(err).toBeInstanceOf(Error)
    expect(err.name).toBe('UpstreamAuthError')
    expect(err.status).toBe(401)
    expect(err.code).toBe('UPSTREAM_AUTH_FAILED')

    const custom = new UpstreamAuthError('custom', 401, 'CUSTOM_CODE')
    expect(custom.message).toBe('custom')
    expect(custom.code).toBe('CUSTOM_CODE')
  })

  it('UpstreamRateLimitError carries optional retryAfterSec', () => {
    const err = new UpstreamRateLimitError(25)
    expect(err).toBeInstanceOf(Error)
    expect(err.name).toBe('UpstreamRateLimitError')
    expect(err.status).toBe(429)
    expect(err.retryAfterSec).toBe(25)
    expect(new UpstreamRateLimitError().retryAfterSec).toBeUndefined()
  })

  it('InsufficientScopeError carries requiredScopes', () => {
    const err = new InsufficientScopeError(['mcp:read', 'mcp:write'])
    expect(err).toBeInstanceOf(Error)
    expect(err.name).toBe('InsufficientScopeError')
    expect(err.requiredScopes).toEqual(['mcp:read', 'mcp:write'])
  })

  it('IncompleteToolsListError exposes code INCOMPLETE_TOOLS_LIST', () => {
    const err = new IncompleteToolsListError()
    expect(err).toBeInstanceOf(Error)
    expect(err.name).toBe('IncompleteToolsListError')
    expect(err.code).toBe('INCOMPLETE_TOOLS_LIST')
  })
})
