import type { assertUrlAllowed, fetchSafeText } from '@/lib/mcp/ssrf'
import type { GetUpstreamTokenFn, ToolTestCallResult } from '@/lib/mcp/types'

export type MintTemporaryAccessTokenFn = (input: {
  integrationId: string
  subjectEmail: string
  scopes: string[]
  ttlSeconds: number
}) => Promise<{ tokenId: string; grantId: string; accessToken: string; expiresAt: Date }>

export type StartUpstreamOAuthAttemptFn = (
  integrationId: string,
  createdByEmail: string,
  options: { flowMode: 'callback' | 'verification_code' },
) => Promise<
  | { ok: true; authorizeUrl: string; attemptId: string; redirectUri: string; expiresAt: string }
  | { ok: false; code: string; message: string }
>

export type CompleteUpstreamManualCodeFn = (
  integrationId: string,
  attemptId: string | null | undefined,
  code: string,
  createdByEmail: string,
) => Promise<{ ok: true } | { ok: false; code: string; message: string }>

export type CompleteUpstreamCallbackFn = (
  state: string,
  code: string | null,
  oauthError: string | null,
  sessionEmail: string,
) => Promise<
  | { ok: true; integrationId: string }
  | { ok: false; code: string; message: string; integrationId?: string }
>

export type SaveManualUpstreamTokenFn = (
  integrationId: string,
  rawToken: string,
  createdByEmail: string,
  options?: { skipToolCheck?: boolean; refreshToken?: string },
) => Promise<{ ok: true; subjectLogin: string | null } | { ok: false; code: string; message: string }>

export type SyncIntegrationToolsFn = (
  integrationId: string,
  getUpstreamToken: GetUpstreamTokenFn,
) => Promise<{ ok: true; total: number; enabled: number } | { ok: false; code: string; message: string }>

export type TestCallToolFn = (input: {
  integrationId: string
  toolName: string
  args: Record<string, unknown>
  getUpstreamToken: GetUpstreamTokenFn
}) => Promise<ToolTestCallResult>

export type FetchSafeTextFn = typeof fetchSafeText
export type AssertUrlAllowedFn = typeof assertUrlAllowed

export type DiscoverDeps = {
  fetchSafeText?: FetchSafeTextFn
  assertUrlAllowed?: AssertUrlAllowedFn
}

export type SelfCheckDeps = {
  fetchImpl?: typeof fetch
}
