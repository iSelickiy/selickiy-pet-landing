import { describe, expect, it } from 'vitest'
import {
  filterDownstreamScopes,
  joinScopes,
  parseStringArray,
  sameResource,
  splitScopes,
  stringifyStringArray,
} from '@/lib/mcp/serialization'

describe('mcp serialization', () => {
  it('parses string arrays safely with fallback', () => {
    expect(parseStringArray('["https://a.example","https://b.example"]')).toEqual(['https://a.example', 'https://b.example'])
    expect(parseStringArray('bad json')).toEqual([])
    expect(parseStringArray('{"a":1}')).toEqual([])
    expect(parseStringArray(null)).toEqual([])
    expect(stringifyStringArray(['a', 'a', ' b ', ''])).toBe('["a","b"]')
  })

  it('normalizes and filters scopes', () => {
    expect(splitScopes('mcp:read  mcp:write mcp:read')).toEqual(['mcp:read', 'mcp:write'])
    expect(joinScopes(['mcp:read', 'mcp:read'])).toBe('mcp:read')
    expect(filterDownstreamScopes(['mcp:read', 'openid', 'mcp:write', 'admin'])).toEqual(['mcp:read', 'mcp:write'])
  })

  it('compares resource URIs ignoring one trailing slash and rejecting fragments', () => {
    expect(sameResource('https://selickiy.space/mcp/mail', 'https://selickiy.space/mcp/mail/')).toBe(true)
    expect(sameResource('https://selickiy.space/mcp/a', 'https://selickiy.space/mcp/b')).toBe(false)
    expect(sameResource('https://selickiy.space/mcp/a#x', 'https://selickiy.space/mcp/a')).toBe(false)
  })
})
