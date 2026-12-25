import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { prisma } from '@/lib/prisma'
import { hashToken } from '@/lib/mcp/crypto'
import type { McpIntegrationDto } from '@/lib/mcp/types'
import { startAppBridge } from '@/test-utils/appRouter'
import { cleanMcpTables } from '@/test-utils/cleanup'
import { startMockUpstream, type MockUpstreamHandle } from '@/test-utils/mockUpstream'
import {
  LoginRequiredError,
  TestOAuthProvider,
  connectWithInteractiveOAuth,
  withMcpClient,
} from '@/test-utils/testClientProvider'
import {
  apiRequest,
  mcpPost,
  readJson,
  readMcpEnvelope,
  rpcListToolsRequest,
  toolNames,
} from '@/test-utils/testHttp'
import {
  createYandexIntegration,
  expectOkJson,
  findTool,
  patchTools,
  saveManualToken,
  syncTools,
} from '@/test-utils/testProvisioning'
import {
  DEFAULT_REDIRECT_URI,
  buildAuthorizeUrl,
  completeOAuthCodeFlow,
  exchangeToken,
  generatePkce,
  postConsentDecision,
  registerDcrClient,
  startAuthorize,
} from '@/test-utils/oauthFlow'

const authMock = vi.hoisted(() => ({ getServerSession: vi.fn() }))
vi.mock('next-auth', () => ({ getServerSession: authMock.getServerSession }))
vi.mock('next-auth/providers/google', () => ({
  default: () => ({ id: 'google', name: 'Google', type: 'oauth' }),
}))

const ADMIN_SESSION = { user: { email: 'admin@example.com' } }

describe('MCP OAuth Proxy — Security integration (OAuth 2.1, sessions, CSRF, isolation)', () => {
  let appBridge: { url: string; close: () => Promise<void> }
  let mocks: MockUpstreamHandle[]

  async function newMock(opts?: Parameters<typeof startMockUpstream>[0]): Promise<MockUpstreamHandle> {
    const mock = await startMockUpstream(opts)
    mocks.push(mock)
    return mock
  }

  beforeEach(async () => {
    await cleanMcpTables()
    authMock.getServerSession.mockReset()
    authMock.getServerSession.mockResolvedValue(ADMIN_SESSION)
    process.env.ADMIN_EMAILS = 'admin@example.com'
    process.env.MCP_OAUTH_ADMIN_EMAILS = ''
    mocks = []
    appBridge = await startAppBridge()
  })

  afterEach(async () => {
    for (const mock of mocks.splice(0)) {
      await mock.close().catch(() => {})
    }
    await appBridge?.close().catch(() => {})
    authMock.getServerSession.mockReset()
    authMock.getServerSession.mockResolvedValue(ADMIN_SESSION)
    process.env.MCP_OAUTH_ADMIN_EMAILS = ''
    await cleanMcpTables()
  })

  describe('PKCE, code replay, redirect_uri and iss', () => {
    it('Manual authorize -> consent -> token returns code + state + exact iss and PKCE exchange works', async () => {
      const { integration } = await createYandexIntegration(appBridge.url, await newMock())
      const { clientId, redirectUri } = await registerDcrClient(appBridge.url)
      const pkce = generatePkce()
      const state = 'my-state-12345'

      const authStep = await startAuthorize(appBridge.url, {
        clientId,
        redirectUri,
        codeChallenge: pkce.codeChallenge,
        scope: 'mcp:read',
        state,
        resource: `${appBridge.url}/mcp/${integration.slug}`,
      })
      expect(authStep.response.status).toBe(302)
      expect(authStep.reqId).toBeTruthy()
      expect(authStep.response.headers.get('cache-control')).toContain('no-store')
      expect(authStep.response.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin')

      const consent = await postConsentDecision(appBridge.url, {
        reqId: authStep.reqId!,
        scopes: ['mcp:read'],
      })
      expect(consent.response.status).toBe(302)
      expect(consent.response.headers.get('cache-control')).toContain('no-store')
      expect(consent.response.headers.get('pragma')).toBe('no-cache')
      expect(consent.response.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin')
      expect(consent.callbackUrl).toBeTruthy()
      const cb = consent.callbackUrl!
      expect(cb.origin + cb.pathname).toBe(new URL(redirectUri).origin + new URL(redirectUri).pathname)
      expect(cb.searchParams.get('state')).toBe(state)
      expect(cb.searchParams.get('iss')).toBe(appBridge.url)
      expect(String(cb.searchParams.get('iss')).endsWith('/')).toBe(false)
      expect(cb.searchParams.get('code')).toBeTruthy()

      const token = await exchangeToken(appBridge.url, {
        grant_type: 'authorization_code',
        code: cb.searchParams.get('code')!,
        code_verifier: pkce.codeVerifier,
        redirect_uri: redirectUri,
        client_id: clientId,
        resource: `${appBridge.url}/mcp/${integration.slug}`,
      })
      expect(token.response.status).toBe(200)
      expect(token.response.headers.get('cache-control')).toContain('no-store')
      expect(token.response.headers.get('pragma')).toBe('no-cache')
      expect(token.body.token_type).toBe('Bearer')
      expect(typeof token.body.access_token).toBe('string')
      expect(typeof token.body.refresh_token).toBe('string')
      expect(token.body.scope).toBe('mcp:read')

      const mcpRes = await mcpPost(appBridge.url, integration.slug, String(token.body.access_token), rpcListToolsRequest(1))
      expect(mcpRes.status).toBe(200)
    })

    it('Wrong code_verifier burns the authorization code: correct verifier afterwards also gets invalid_grant', async () => {
      const { integration } = await createYandexIntegration(appBridge.url, await newMock())
      const { clientId, redirectUri } = await registerDcrClient(appBridge.url)
      const pkce = generatePkce()
      const wrongPkce = generatePkce()

      const authStep = await startAuthorize(appBridge.url, {
        clientId,
        redirectUri,
        codeChallenge: pkce.codeChallenge,
        scope: 'mcp:read',
        resource: `${appBridge.url}/mcp/${integration.slug}`,
      })
      const consent = await postConsentDecision(appBridge.url, { reqId: authStep.reqId!, scopes: ['mcp:read'] })
      const code = consent.code!

      const badAttempt = await exchangeToken(appBridge.url, {
        grant_type: 'authorization_code',
        code,
        code_verifier: wrongPkce.codeVerifier,
        redirect_uri: redirectUri,
        client_id: clientId,
      })
      expect(badAttempt.response.status).toBe(400)
      expect(badAttempt.body.error).toBe('invalid_grant')

      const goodAttemptAfterBurn = await exchangeToken(appBridge.url, {
        grant_type: 'authorization_code',
        code,
        code_verifier: pkce.codeVerifier,
        redirect_uri: redirectUri,
        client_id: clientId,
      })
      expect(goodAttemptAfterBurn.response.status).toBe(400)
      expect(goodAttemptAfterBurn.body.error).toBe('invalid_grant')

      // No tokens were minted for the burned code
      const codes = await prisma.mcpAuthorizationCode.findMany({ where: { clientRefId: (await prisma.mcpOAuthClient.findUniqueOrThrow({ where: { clientId } })).id } })
      expect(codes.length).toBe(1)
      expect(codes[0].consumedAt).not.toBeNull()
      expect(await prisma.mcpToken.count({ where: { codeId: codes[0].id } })).toBe(0)
    })

    it('Authorization code replay returns invalid_grant AND revokes previously issued access_token', async () => {
      const { integration } = await createYandexIntegration(appBridge.url, await newMock())
      const oauth = await completeOAuthCodeFlow(appBridge.url, { slug: integration.slug })

      // Sanity: access token works before replay
      const before = await mcpPost(appBridge.url, integration.slug, oauth.accessToken, rpcListToolsRequest(1))
      expect(before.status).toBe(200)

      // Replay the exact same code
      const replay = await exchangeToken(appBridge.url, {
        grant_type: 'authorization_code',
        code: oauth.code,
        code_verifier: oauth.codeVerifier,
        redirect_uri: oauth.redirectUri,
        client_id: oauth.clientId,
      })
      expect(replay.response.status).toBe(400)
      expect(replay.body.error).toBe('invalid_grant')

      // Token minted from the replayed code must now be rejected
      const after = await mcpPost(appBridge.url, integration.slug, oauth.accessToken, rpcListToolsRequest(2))
      expect(after.status).toBe(401)
      expect(after.headers.get('www-authenticate')).toContain('invalid_token')
    })

    it('Invalid redirect_uri on /oauth/authorize returns 400 WITHOUT Location; DCR rejects fragments and non-loopback http', async () => {
      await createYandexIntegration(appBridge.url, await newMock())
      const { clientId } = await registerDcrClient(appBridge.url)
      const pkce = generatePkce()

      for (const badRedirect of [
        'https://evil.example/callback',
        DEFAULT_REDIRECT_URI + '#fragment',
        'http://evil.example/callback',
      ]) {
        const url = buildAuthorizeUrl(appBridge.url, {
          clientId,
          redirectUri: badRedirect,
          codeChallenge: pkce.codeChallenge,
        })
        const res = await fetch(url.toString(), { redirect: 'manual' })
        expect(res.status).toBe(400)
        expect(res.headers.get('location')).toBeNull()
        expect(res.headers.get('content-type')).toContain('text/html')
      }

      const badDcrFragment = await fetch(`${appBridge.url}/oauth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ redirect_uris: ['https://ok.example/cb#frag'], token_endpoint_auth_method: 'none' }),
      })
      expect(badDcrFragment.status).toBe(400)
      expect((await readJson<{ error: string }>(badDcrFragment)).error).toBe('invalid_redirect_uri')

      const badDcrHttp = await fetch(`${appBridge.url}/oauth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ redirect_uris: ['http://not-loopback.example/cb'], token_endpoint_auth_method: 'none' }),
      })
      expect(badDcrHttp.status).toBe(400)
      expect((await readJson<{ error: string }>(badDcrHttp)).error).toBe('invalid_redirect_uri')
    })

    it('redirect_uri mismatch at token exchange is invalid_grant without burning code; unknown client_id & duplicate params -> 400 no Location', async () => {
      const { integration } = await createYandexIntegration(appBridge.url, await newMock())
      const { clientId, redirectUri } = await registerDcrClient(appBridge.url)
      const pkce = generatePkce()
      const resource = `${appBridge.url}/mcp/${integration.slug}`

      const authStep = await startAuthorize(appBridge.url, { clientId, redirectUri, codeChallenge: pkce.codeChallenge, scope: 'mcp:read', resource })
      const consent = await postConsentDecision(appBridge.url, { reqId: authStep.reqId!, scopes: ['mcp:read'] })

      const wrongRedirect = await exchangeToken(appBridge.url, {
        grant_type: 'authorization_code',
        code: consent.code!,
        code_verifier: pkce.codeVerifier,
        redirect_uri: 'http://127.0.0.1:18931/different-cb',
        client_id: clientId,
      })
      expect(wrongRedirect.response.status).toBe(400)
      expect(wrongRedirect.body.error).toBe('invalid_grant')

      // Code is NOT consumed on redirect_uri mismatch per contract
      const rightRedirect = await exchangeToken(appBridge.url, {
        grant_type: 'authorization_code',
        code: consent.code!,
        code_verifier: pkce.codeVerifier,
        redirect_uri: redirectUri,
        client_id: clientId,
      })
      expect(rightRedirect.response.status).toBe(200)

      // Unknown client_id -> 400 without Location
      const unknownClient = buildAuthorizeUrl(appBridge.url, {
        clientId: 'nonexistent-client-id-999',
        redirectUri: DEFAULT_REDIRECT_URI,
        codeChallenge: pkce.codeChallenge,
      })
      const unknownRes = await fetch(unknownClient, { redirect: 'manual' })
      expect(unknownRes.status).toBe(400)
      expect(unknownRes.headers.get('location')).toBeNull()

      // Duplicate query parameter -> 400 without Location
      const dupUrl = new URL(buildAuthorizeUrl(appBridge.url, { clientId, redirectUri, codeChallenge: pkce.codeChallenge }))
      dupUrl.searchParams.append('client_id', clientId)
      const dupRes = await fetch(dupUrl.toString(), { redirect: 'manual' })
      expect(dupRes.status).toBe(400)
      expect(dupRes.headers.get('location')).toBeNull()
    })

    it('Consent cannot grant scopes not requested in authorize; deny decision redirects access_denied without code', async () => {
      const mock = await newMock()
      const { integration, tools } = await createYandexIntegration(appBridge.url, mock)
      // Enable a write tool so we can prove token lacks mcp:write on actual tool visibility
      await patchTools(appBridge.url, integration.id, [
        { id: findTool(tools, 'mail.create_draft').id, enabled: true },
      ])

      const { clientId, redirectUri } = await registerDcrClient(appBridge.url)
      const pkce = generatePkce()

      // Request ONLY mcp:read
      const authStep = await startAuthorize(appBridge.url, {
        clientId,
        redirectUri,
        codeChallenge: pkce.codeChallenge,
        scope: 'mcp:read',
        state: 'scope-state',
        resource: `${appBridge.url}/mcp/${integration.slug}`,
      })
      // Attacker/buggy client tries to submit mcp:write in the consent form too
      const consent = await postConsentDecision(appBridge.url, {
        reqId: authStep.reqId!,
        scopes: ['mcp:read', 'mcp:write'],
      })
      expect(consent.code).toBeTruthy()

      const token = await exchangeToken(appBridge.url, {
        grant_type: 'authorization_code',
        code: consent.code!,
        code_verifier: pkce.codeVerifier,
        redirect_uri: redirectUri,
        client_id: clientId,
      })
      expect(token.response.status).toBe(200)
      expect(token.body.scope).toBe('mcp:read')
      expect(String(token.body.scope)).not.toContain('mcp:write')

      // Effective scope check on tools/list: write tool hidden even though enabled=true
      const listRes = await mcpPost(appBridge.url, integration.slug, String(token.body.access_token), rpcListToolsRequest(1))
      expect(listRes.status).toBe(200)
      const names = toolNames(await readMcpEnvelope(listRes))
      expect(names).toContain('mail.list_folders')
      expect(names).not.toContain('mail.create_draft')

      // Deny decision
      const codesBeforeDeny = await prisma.mcpAuthorizationCode.count()
      const denyAuth = await startAuthorize(appBridge.url, {
        clientId,
        redirectUri,
        codeChallenge: generatePkce().codeChallenge,
        scope: 'mcp:read',
        state: 'deny-state',
        resource: `${appBridge.url}/mcp/${integration.slug}`,
      })
      const denyConsent = await postConsentDecision(appBridge.url, {
        reqId: denyAuth.reqId!,
        decision: 'deny',
        scopes: ['mcp:read'],
      })
      expect(denyConsent.response.status).toBe(302)
      expect(denyConsent.callbackUrl!.searchParams.get('error')).toBe('access_denied')
      expect(denyConsent.callbackUrl!.searchParams.get('state')).toBe('deny-state')
      expect(denyConsent.callbackUrl!.searchParams.get('iss')).toBe(appBridge.url)
      expect(denyConsent.callbackUrl!.searchParams.get('code')).toBeNull()
      expect(await prisma.mcpAuthorizationCode.count()).toBe(codesBeforeDeny)
    })

    it('resource mismatch on authorize redirects error=invalid_target with iss; resource mismatch on token is invalid_target', async () => {
      await createYandexIntegration(appBridge.url, await newMock())
      const { clientId, redirectUri } = await registerDcrClient(appBridge.url)
      const pkce = generatePkce()

      const wrongResourceAuth = await startAuthorize(appBridge.url, {
        clientId,
        redirectUri,
        codeChallenge: pkce.codeChallenge,
        resource: 'https://evil.example/mcp/not-ours',
        state: 'res-state',
      })
      expect(wrongResourceAuth.response.status).toBe(302)
      expect(wrongResourceAuth.targetUrl!.origin + wrongResourceAuth.targetUrl!.pathname).toBe(
        new URL(redirectUri).origin + new URL(redirectUri).pathname,
      )
      expect(wrongResourceAuth.targetUrl!.searchParams.get('error')).toBe('invalid_target')
      expect(wrongResourceAuth.targetUrl!.searchParams.get('iss')).toBe(appBridge.url)
      expect(wrongResourceAuth.targetUrl!.searchParams.get('code')).toBeNull()

      // Valid code + wrong resource on token endpoint
      const authOk = await startAuthorize(appBridge.url, {
        clientId,
        redirectUri,
        codeChallenge: pkce.codeChallenge,
        scope: 'mcp:read',
      })
      const consentOk = await postConsentDecision(appBridge.url, { reqId: authOk.reqId!, scopes: ['mcp:read'] })
      const tokenWrongResource = await exchangeToken(appBridge.url, {
        grant_type: 'authorization_code',
        code: consentOk.code!,
        code_verifier: pkce.codeVerifier,
        redirect_uri: redirectUri,
        client_id: clientId,
        resource: 'https://other-resource.example/mcp/x',
      })
      expect(tokenWrongResource.response.status).toBe(400)
      expect(tokenWrongResource.body.error).toBe('invalid_target')
    })
  })

  describe('Token lifecycle: expiry, refresh rotation, reuse, revoke, audience isolation', () => {
    it('Expired access token and refresh token presented as Bearer are both 401 with invalid_token', async () => {
      const { integration } = await createYandexIntegration(appBridge.url, await newMock())
      const oauth = await completeOAuthCodeFlow(appBridge.url, { slug: integration.slug })

      await prisma.mcpToken.updateMany({
        where: { tokenHash: hashToken(oauth.accessToken) },
        data: { expiresAt: new Date(Date.now() - 60_000) },
      })

      const expired = await mcpPost(appBridge.url, integration.slug, oauth.accessToken, rpcListToolsRequest(1))
      expect(expired.status).toBe(401)
      expect(expired.headers.get('www-authenticate')).toContain('invalid_token')

      const refreshAsBearer = await mcpPost(appBridge.url, integration.slug, oauth.refreshToken, rpcListToolsRequest(2))
      expect(refreshAsBearer.status).toBe(401)
      expect(refreshAsBearer.headers.get('www-authenticate')).toContain('invalid_token')
    })

    it('Refresh rotation issues new pair; reusing old refresh revokes the whole family (new refresh also rejected)', async () => {
      const { integration } = await createYandexIntegration(appBridge.url, await newMock())
      const first = await completeOAuthCodeFlow(appBridge.url, { slug: integration.slug })

      const rotated = await exchangeToken(appBridge.url, {
        grant_type: 'refresh_token',
        refresh_token: first.refreshToken,
        client_id: first.clientId,
      })
      expect(rotated.response.status).toBe(200)
      const rt2 = String(rotated.body.refresh_token)
      const at2 = String(rotated.body.access_token)
      expect(rt2).toBeTruthy()
      expect(rt2).not.toBe(first.refreshToken)
      expect(at2).not.toBe(first.accessToken)

      // New access token works on MCP
      const okList = await mcpPost(appBridge.url, integration.slug, at2, rpcListToolsRequest(1))
      expect(okList.status).toBe(200)

      const rotatedTokenRow = await prisma.mcpToken.findUniqueOrThrow({
        where: { tokenHash: hashToken(at2) },
      })

      // Reuse of OLD refresh token -> invalid_grant and revokes family + entire grant
      const reuse = await exchangeToken(appBridge.url, {
        grant_type: 'refresh_token',
        refresh_token: first.refreshToken,
        client_id: first.clientId,
      })
      expect(reuse.response.status).toBe(400)
      expect(reuse.body.error).toBe('invalid_grant')

      // NEW refresh token in the same family is now also invalid
      const afterReuse = await exchangeToken(appBridge.url, {
        grant_type: 'refresh_token',
        refresh_token: rt2,
        client_id: first.clientId,
      })
      expect(afterReuse.response.status).toBe(400)
      expect(afterReuse.body.error).toBe('invalid_grant')

      const grantAfterReuse = await prisma.mcpOAuthGrant.findUniqueOrThrow({
        where: { id: rotatedTokenRow.grantId },
      })
      expect(grantAfterReuse.revokedAt).not.toBeNull()
    })

    it('Invalid scope or resource on refresh is rejected BEFORE consuming refresh token (old refresh stays valid)', async () => {
      const { integration } = await createYandexIntegration(appBridge.url, await newMock())
      const first = await completeOAuthCodeFlow(appBridge.url, {
        slug: integration.slug,
        scope: 'mcp:read',
        consentScopes: ['mcp:read'],
      })

      const badScope = await exchangeToken(appBridge.url, {
        grant_type: 'refresh_token',
        refresh_token: first.refreshToken,
        client_id: first.clientId,
        scope: 'mcp:write',
      })
      expect(badScope.response.status).toBe(400)
      expect(badScope.body.error).toBe('invalid_scope')

      const badResource = await exchangeToken(appBridge.url, {
        grant_type: 'refresh_token',
        refresh_token: first.refreshToken,
        client_id: first.clientId,
        resource: `${appBridge.url}/mcp/other-resource`,
      })
      expect(badResource.response.status).toBe(400)
      expect(badResource.body.error).toBe('invalid_target')

      // Rejected requests must NOT burn or revoke the refresh token -> normal rotation still succeeds
      const okRotate = await exchangeToken(appBridge.url, {
        grant_type: 'refresh_token',
        refresh_token: first.refreshToken,
        client_id: first.clientId,
      })
      expect(okRotate.response.status).toBe(200)
      expect(okRotate.body.access_token).toBeTruthy()
      expect(okRotate.body.refresh_token).toBeTruthy()
      expect(okRotate.body.refresh_token).not.toBe(first.refreshToken)
    })

    it('/oauth/revoke (RFC 7009) kills refresh family; admin grant revoke immediately kills access_token', async () => {
      const { integration } = await createYandexIntegration(appBridge.url, await newMock())
      const first = await completeOAuthCodeFlow(appBridge.url, { slug: integration.slug })

      const revokeRes = await fetch(`${appBridge.url}/oauth/revoke`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          token: first.refreshToken,
          client_id: first.clientId,
        }).toString(),
      })
      expect(revokeRes.status).toBe(200)

      const refreshAfterRevoke = await exchangeToken(appBridge.url, {
        grant_type: 'refresh_token',
        refresh_token: first.refreshToken,
        client_id: first.clientId,
      })
      expect(refreshAfterRevoke.response.status).toBe(400)
      expect(refreshAfterRevoke.body.error).toBe('invalid_grant')

      const revokedTokenRow = await prisma.mcpToken.findUniqueOrThrow({
        where: { tokenHash: hashToken(first.refreshToken) },
      })
      const grantAfterRevoke = await prisma.mcpOAuthGrant.findUniqueOrThrow({
        where: { id: revokedTokenRow.grantId },
      })
      expect(grantAfterRevoke.revokedAt).not.toBeNull()

      // Second token pair -> revoke grant through Admin API
      const second = await completeOAuthCodeFlow(appBridge.url, {
        slug: integration.slug,
        redirectUri: 'http://127.0.0.1:18932/cb',
      })
      const tokenRow = await prisma.mcpToken.findUniqueOrThrow({
        where: { tokenHash: hashToken(second.accessToken) },
      })
      const revokeGrantRes = await apiRequest(appBridge.url, `/api/admin/mcp/grants/${tokenRow.grantId}/revoke`, {
        method: 'POST',
        body: {},
      })
      expect(revokeGrantRes.status).toBe(200)

      // Not-yet-expired access token must fail immediately
      const afterRevoke = await mcpPost(appBridge.url, integration.slug, second.accessToken, rpcListToolsRequest(1))
      expect(afterRevoke.status).toBe(401)

      // Third token pair -> revoke-all endpoint
      const third = await completeOAuthCodeFlow(appBridge.url, {
        slug: integration.slug,
        redirectUri: 'http://127.0.0.1:18933/cb',
      })
      const revokeAll = await apiRequest(appBridge.url, '/api/admin/mcp/grants/revoke-all', {
        method: 'POST',
        body: { integrationId: integration.id },
      })
      expect(revokeAll.status).toBe(200)
      const revokeAllBody = await readJson<{ revokedCount: number }>(revokeAll)
      expect(revokeAllBody.revokedCount).toBeGreaterThan(0)
      expect((await mcpPost(appBridge.url, integration.slug, third.accessToken, rpcListToolsRequest(1))).status).toBe(401)
    })

    it('Audience and resource isolation: token of integration A rejected on B and vice versa; disabled integration never serves MCP', async () => {
      const mock = await newMock()
      const a = await createYandexIntegration(appBridge.url, mock)
      const integA = a.integration

      const secondCreate = await apiRequest(appBridge.url, '/api/admin/mcp/integrations', {
        method: 'POST',
        body: {
          name: 'Second Audience Service',
          upstreamUrl: mock.mcpUrl,
          upstreamAuthScheme: 'OAuth',
          allowPrivateUpstream: true,
          oauthClientId: 'audience-b-client',
        },
      })
      expect(secondCreate.status).toBe(201)
      const { integration: secondDraft } = await expectOkJson<{ integration: McpIntegrationDto }>(secondCreate)
      expect('preset' in secondDraft).toBe(false)
      const integB = await apiRequest(appBridge.url, `/api/admin/mcp/integrations/${secondDraft.id}`, {
        method: 'PATCH',
        body: { enabled: true, upstreamUrl: mock.mcpUrl, allowPrivateUpstream: true },
      }).then((r) => expectOkJson<{ integration: McpIntegrationDto }>(r))
      await saveManualToken(appBridge.url, integB.integration.id, a.upstreamToken)
      await syncTools(appBridge.url, integB.integration.id)

      expect(integB.integration.slug).not.toBe(integA.slug)
      const slugA = integA.slug
      const slugB = integB.integration.slug

      const tokenA = await completeOAuthCodeFlow(appBridge.url, { slug: slugA })
      const tokenB = await completeOAuthCodeFlow(appBridge.url, {
        slug: slugB,
        redirectUri: 'http://127.0.0.1:18934/cb',
      })

      expect((await mcpPost(appBridge.url, slugA, tokenA.accessToken, rpcListToolsRequest(1))).status).toBe(200)
      expect((await mcpPost(appBridge.url, slugB, tokenB.accessToken, rpcListToolsRequest(2))).status).toBe(200)

      const crossAB = await mcpPost(appBridge.url, slugB, tokenA.accessToken, rpcListToolsRequest(3))
      expect(crossAB.status).toBe(401)
      const crossBA = await mcpPost(appBridge.url, slugA, tokenB.accessToken, rpcListToolsRequest(4))
      expect(crossBA.status).toBe(401)

      // Disabling integration -> valid token gets 503 without WWW-Authenticate (no re-auth loop),
      // while unauthenticated requests still get 401 discovery challenge.
      await apiRequest(appBridge.url, `/api/admin/mcp/integrations/${integA.id}`, {
        method: 'PATCH',
        body: { enabled: false },
      })
      const disabledRes = await mcpPost(appBridge.url, slugA, tokenA.accessToken, rpcListToolsRequest(5))
      expect(disabledRes.status).toBe(503)
      expect(disabledRes.headers.get('www-authenticate')).toBeNull()
      const disabledNoToken = await mcpPost(appBridge.url, slugA, null, rpcListToolsRequest(6))
      expect(disabledNoToken.status).toBe(401)
      expect(disabledNoToken.headers.get('www-authenticate')).toContain('resource_metadata=')
    })

    it('Client auth rules on /oauth/token: Basic+body secret -> invalid_request, wrong Basic -> 401 invalid_client, correct Basic -> 200', async () => {
      const { integration } = await createYandexIntegration(appBridge.url, await newMock())
      const redirectUri = 'http://127.0.0.1:18935/cb'
      const confidential = await registerDcrClient(
        appBridge.url,
        { redirect_uris: [redirectUri], token_endpoint_auth_method: 'client_secret_basic' },
        redirectUri,
      )
      expect(confidential.clientSecret).toBeTruthy()
      expect(confidential.body.client_secret_expires_at).toBe(0)
      const clientSecret = confidential.clientSecret!
      const clientId = confidential.clientId
      const goodBasic = 'Basic ' + Buffer.from(`${clientId}:${clientSecret}`).toString('base64')
      const badBasic = 'Basic ' + Buffer.from(`${clientId}:wrong-secret-value`).toString('base64')

      async function getCodeForClient(): Promise<{ code: string; verifier: string }> {
        const pkce = generatePkce()
        const auth = await startAuthorize(appBridge.url, {
          clientId,
          redirectUri,
          codeChallenge: pkce.codeChallenge,
          scope: 'mcp:read',
          resource: `${appBridge.url}/mcp/${integration.slug}`,
        })
        const consent = await postConsentDecision(appBridge.url, { reqId: auth.reqId!, scopes: ['mcp:read'] })
        return { code: consent.code!, verifier: pkce.codeVerifier }
      }

      // 1) Both Basic header and client_secret in body -> 400 invalid_request
      const both = await getCodeForClient()
      const bothRes = await exchangeToken(
        appBridge.url,
        {
          grant_type: 'authorization_code',
          code: both.code,
          code_verifier: both.verifier,
          redirect_uri: redirectUri,
          client_id: clientId,
          client_secret: clientSecret,
        },
        { Authorization: goodBasic },
      )
      expect(bothRes.response.status).toBe(400)
      expect(bothRes.body.error).toBe('invalid_request')

      // 2) Wrong Basic secret -> 401 invalid_client + WWW-Authenticate Basic
      const wrong = await getCodeForClient()
      const wrongRes = await exchangeToken(
        appBridge.url,
        {
          grant_type: 'authorization_code',
          code: wrong.code,
          code_verifier: wrong.verifier,
          redirect_uri: redirectUri,
          client_id: clientId,
        },
        { Authorization: badBasic },
      )
      expect(wrongRes.response.status).toBe(401)
      expect(wrongRes.body.error).toBe('invalid_client')
      expect(wrongRes.response.headers.get('www-authenticate')).toContain('Basic')

      // 3) Correct Basic secret -> 200 tokens
      const good = await getCodeForClient()
      const goodRes = await exchangeToken(
        appBridge.url,
        {
          grant_type: 'authorization_code',
          code: good.code,
          code_verifier: good.verifier,
          redirect_uri: redirectUri,
          client_id: clientId,
        },
        { Authorization: goodBasic },
      )
      expect(goodRes.response.status).toBe(200)
      expect(goodRes.body.access_token).toBeTruthy()
    })

    it('Official MCP SDK with pre-registered client_secret_post confidential client completes OAuth and calls tools', async () => {
      const { integration } = await createYandexIntegration(appBridge.url, await newMock())
      const redirectUri = 'http://127.0.0.1:18936/cb'
      const createRes = await apiRequest(appBridge.url, '/api/admin/mcp/clients', {
        method: 'POST',
        body: {
          clientName: 'Confidential SDK Client',
          redirectUris: [redirectUri],
          tokenEndpointAuthMethod: 'client_secret_post',
        },
      })
      expect(createRes.status).toBe(201)
      const created = await readJson<{
        client: { id: string; clientId: string; clientName: string }
        clientSecret: string | null
      }>(createRes)
      expect(created.clientSecret).toBeTruthy()

      const provider = new TestOAuthProvider({
        redirectUrl: redirectUri,
        tokenEndpointAuthMethod: 'client_secret_post',
        clientInformation: {
          client_id: created.client.clientId,
          client_secret: created.clientSecret!,
          token_endpoint_auth_method: 'client_secret_post',
          redirect_uris: [redirectUri],
        },
        consentScopes: ['mcp:read'],
      })

      await withMcpClient(`${appBridge.url}/mcp/${integration.slug}`, provider, async (client) => {
        const listed = await client.listTools()
        expect(listed.tools.map((t) => t.name)).toContain('mail.list_folders')
      })
    })
  })

  describe('Sessions, consent CSRF, admin allowlist and stateless isolation', () => {
    it('Unauthenticated /oauth/authorize redirects to /admin/login with callbackUrl and creates no McpOAuthRequest', async () => {
      const { integration } = await createYandexIntegration(appBridge.url, await newMock())
      const { clientId, redirectUri } = await registerDcrClient(appBridge.url)

      authMock.getServerSession.mockResolvedValue(null)
      const requestsBefore = await prisma.mcpOAuthRequest.count()

      const url = buildAuthorizeUrl(appBridge.url, {
        clientId,
        redirectUri,
        scope: 'mcp:read',
        resource: `${appBridge.url}/mcp/${integration.slug}`,
      })
      const res = await fetch(url.toString(), { redirect: 'manual' })
      expect(res.status).toBe(302)
      const location = res.headers.get('location') || ''
      const loginUrl = new URL(location)
      expect(loginUrl.origin).toBe(appBridge.url)
      expect(loginUrl.pathname).toBe('/admin/login')
      const callbackUrl = loginUrl.searchParams.get('callbackUrl') || ''
      expect(callbackUrl.startsWith('/oauth/authorize?')).toBe(true)
      expect(callbackUrl).toContain(encodeURIComponent(clientId))
      expect(await prisma.mcpOAuthRequest.count()).toBe(requestsBefore)

      // Even via SDK provider the interactive leg stops with LoginRequiredError (code is never issued)
      authMock.getServerSession.mockResolvedValue(null)
      await expect(
        withMcpClient(`${appBridge.url}/mcp/${integration.slug}`, new TestOAuthProvider(), async () => {
          throw new Error('should not reach here')
        }),
      ).rejects.toBeInstanceOf(LoginRequiredError)

      authMock.getServerSession.mockResolvedValue(ADMIN_SESSION)
    })

    it('Non-admin session (email outside ADMIN_EMAILS) cannot grant consent or burn McpOAuthRequest; admin afterwards still can', async () => {
      const { integration } = await createYandexIntegration(appBridge.url, await newMock())
      const { clientId, redirectUri } = await registerDcrClient(appBridge.url)

      const authStep = await startAuthorize(appBridge.url, {
        clientId,
        redirectUri,
        scope: 'mcp:read',
        resource: `${appBridge.url}/mcp/${integration.slug}`,
      })
      const reqId = authStep.reqId!

      // Switch session to a non-admin user
      authMock.getServerSession.mockResolvedValue({ user: { email: 'stranger@example.com' } })
      const attackerConsent = await postConsentDecision(appBridge.url, { reqId, scopes: ['mcp:read'] })
      expect(attackerConsent.code).toBeNull()
      if (attackerConsent.response.status === 302) {
        expect(attackerConsent.location).toContain('/admin/login')
      } else {
        expect([400, 401, 403]).toContain(attackerConsent.response.status)
      }
      expect(await prisma.mcpAuthorizationCode.count()).toBe(0)

      const untouched = await prisma.mcpOAuthRequest.findUniqueOrThrow({ where: { id: reqId } })
      expect(untouched.consumedAt).toBeNull()

      // Original admin session still completes consent on the same req
      authMock.getServerSession.mockResolvedValue(ADMIN_SESSION)
      const adminConsent = await postConsentDecision(appBridge.url, { reqId, scopes: ['mcp:read'] })
      expect(adminConsent.response.status).toBe(302)
      expect(adminConsent.code).toBeTruthy()
      expect(await prisma.mcpAuthorizationCode.count()).toBe(1)
    })

    it('CSRF Origin checks on consent and Admin API mutations; MCP Bearer does not grant admin access; MCP_OAUTH_ADMIN_EMAILS gate', async () => {
      const { integration } = await createYandexIntegration(appBridge.url, await newMock())
      const { clientId, redirectUri } = await registerDcrClient(appBridge.url)
      const oauth = await completeOAuthCodeFlow(appBridge.url, { slug: integration.slug })

      const authStep = await startAuthorize(appBridge.url, {
        clientId,
        redirectUri,
        scope: 'mcp:read',
      })
      const reqId = authStep.reqId!

      // Cross-origin consent decision -> 403, no new code created
      const codesBeforeEvil = await prisma.mcpAuthorizationCode.count()
      const evilConsent = await postConsentDecision(appBridge.url, {
        reqId,
        scopes: ['mcp:read'],
        origin: 'https://evil.example',
      })
      expect(evilConsent.response.status).toBe(403)
      expect(await prisma.mcpAuthorizationCode.count()).toBe(codesBeforeEvil)

      // Cross-origin Admin API mutation -> 403
      const integrationsBefore = await prisma.mcpIntegration.count()
      const evilCreate = await apiRequest(appBridge.url, '/api/admin/mcp/integrations', {
        method: 'POST',
        body: {
          name: 'CSRF Evil Integration',
          upstreamUrl: integration.upstreamUrl,
          allowPrivateUpstream: true,
        },
        origin: 'https://evil.example',
      })
      expect(evilCreate.status).toBe(403)
      expect(await prisma.mcpIntegration.count()).toBe(integrationsBefore)

      // Unauthenticated admin overview -> 401 even with a valid proxy MCP Bearer token
      authMock.getServerSession.mockResolvedValue(null)
      const overviewAnon = await fetch(`${appBridge.url}/api/admin/mcp/overview`, {
        headers: { Authorization: `Bearer ${oauth.accessToken}` },
      })
      expect(overviewAnon.status).toBe(401)
      authMock.getServerSession.mockResolvedValue(ADMIN_SESSION)

      // MCP_OAUTH_ADMIN_EMAILS restriction excludes admin@example.com -> 401; restore -> 200
      process.env.MCP_OAUTH_ADMIN_EMAILS = 'someone-else@example.com'
      const overviewRestricted = await apiRequest(appBridge.url, '/api/admin/mcp/overview')
      expect(overviewRestricted.status).toBe(401)
      process.env.MCP_OAUTH_ADMIN_EMAILS = ''
      const overviewOk = await apiRequest(appBridge.url, '/api/admin/mcp/overview')
      expect(overviewOk.status).toBe(200)
      const overviewBody = await readJson<{ integrations: unknown[]; grants: unknown[]; settings: unknown }>(overviewOk)
      expect(Array.isArray(overviewBody.integrations)).toBe(true)
    })

    it('Replaying POST /oauth/consent/decision with same req fails with 400 and creates only one authorization code', async () => {
      const { integration } = await createYandexIntegration(appBridge.url, await newMock())
      const { clientId, redirectUri } = await registerDcrClient(appBridge.url)

      const authStep = await startAuthorize(appBridge.url, {
        clientId,
        redirectUri,
        scope: 'mcp:read',
        resource: `${appBridge.url}/mcp/${integration.slug}`,
      })
      const reqId = authStep.reqId!

      const first = await postConsentDecision(appBridge.url, { reqId, scopes: ['mcp:read'] })
      expect(first.response.status).toBe(302)
      expect(first.code).toBeTruthy()
      expect(await prisma.mcpAuthorizationCode.count()).toBe(1)

      const second = await postConsentDecision(appBridge.url, { reqId, scopes: ['mcp:read'] })
      expect(second.response.status).toBe(400)
      expect(second.code).toBeNull()
      expect(await prisma.mcpAuthorizationCode.count()).toBe(1)
    })

    it('Parallel tools/list calls for tokens with different scopes and clients never cross-contaminate', async () => {
      const mock = await newMock()
      const { integration, tools } = await createYandexIntegration(appBridge.url, mock)
      await patchTools(appBridge.url, integration.id, [
        { id: findTool(tools, 'mail.create_draft').id, enabled: true },
      ])

      // Mint multiple distinct grants/tokens with different scopes
      const readTokens: string[] = []
      const writeTokens: string[] = []
      for (let i = 0; i < 3; i++) {
        const r = await completeOAuthCodeFlow(appBridge.url, {
          slug: integration.slug,
          scope: 'mcp:read',
          consentScopes: ['mcp:read'],
          redirectUri: `http://127.0.0.1:1894${i}/cb`,
        })
        readTokens.push(r.accessToken)
        const w = await completeOAuthCodeFlow(appBridge.url, {
          slug: integration.slug,
          scope: 'mcp:read mcp:write',
          consentScopes: ['mcp:read', 'mcp:write'],
          redirectUri: `http://127.0.0.1:1895${i}/cb`,
        })
        writeTokens.push(w.accessToken)
      }

      const jobs: Array<{ token: string; expectsWrite: boolean; id: number }> = []
      for (let i = 0; i < 24; i++) {
        const expectsWrite = i % 2 === 1
        const token = expectsWrite ? writeTokens[i % writeTokens.length] : readTokens[i % readTokens.length]
        jobs.push({ token, expectsWrite, id: 5000 + i })
      }

      const results = await Promise.all(
        jobs.map(async (job) => {
          const res = await mcpPost(appBridge.url, integration.slug, job.token, rpcListToolsRequest(job.id))
          const body = await readMcpEnvelope(res)
          return { job, status: res.status, body }
        }),
      )

      for (const { job, status, body } of results) {
        expect(status).toBe(200)
        expect(body.id).toBe(job.id)
        const names = toolNames(body)
        expect(names).toContain('mail.list_folders')
        if (job.expectsWrite) {
          expect(names).toContain('mail.create_draft')
        } else {
          expect(names).not.toContain('mail.create_draft')
        }
      }
    })

    it('Disabling DCR hides registration_endpoint from AS metadata and rejects POST /oauth/register with 403', async () => {
      const settingsRes = await apiRequest(appBridge.url, '/api/admin/mcp/settings', {
        method: 'POST',
        body: { dcrEnabled: false },
      })
      expect(settingsRes.status).toBe(200)

      const metaRes = await fetch(`${appBridge.url}/.well-known/oauth-authorization-server`)
      expect(metaRes.status).toBe(200)
      const meta = await readJson<Record<string, unknown>>(metaRes)
      expect('registration_endpoint' in meta).toBe(false)

      const registerRes = await fetch(`${appBridge.url}/oauth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ redirect_uris: [DEFAULT_REDIRECT_URI], token_endpoint_auth_method: 'none' }),
      })
      expect(registerRes.status).toBe(403)
      expect((await readJson<{ error: string }>(registerRes)).error).toBe('unauthorized_client')
    })

    it('Admin API clients: rotate-secret rotates credentials, disabling client revokes its tokens and blocks authorize', async () => {
      const { integration } = await createYandexIntegration(appBridge.url, await newMock())
      const redirectUri = 'http://127.0.0.1:18960/cb'
      const createRes = await apiRequest(appBridge.url, '/api/admin/mcp/clients', {
        method: 'POST',
        body: {
          clientName: 'Managed Secret Client',
          redirectUris: [redirectUri],
          tokenEndpointAuthMethod: 'client_secret_basic',
        },
      })
      expect(createRes.status).toBe(201)
      const created = await readJson<{
        client: { id: string; clientId: string; hasClientSecret: boolean }
        clientSecret: string | null
      }>(createRes)
      const clientRowId = created.client.id
      const publicClientId = created.client.clientId
      expect(created.clientSecret).toBeTruthy()

      // List clients & overview show it
      const listClients = await apiRequest(appBridge.url, '/api/admin/mcp/clients')
      expect(listClients.status).toBe(200)
      expect((await readJson<{ clients: unknown[] }>(listClients)).clients.length).toBe(1)

      // Rotate secret
      const rotateRes = await apiRequest(appBridge.url, `/api/admin/mcp/clients/${clientRowId}/rotate-secret`, {
        method: 'POST',
        body: {},
      })
      expect(rotateRes.status).toBe(200)
      const rotated = await readJson<{ clientSecret: string; clientId: string }>(rotateRes)
      expect(rotated.clientSecret).toBeTruthy()
      expect(rotated.clientSecret).not.toBe(created.clientSecret)

      // SDK flow with the NEW rotated secret works
      const provider = new TestOAuthProvider({
        redirectUrl: redirectUri,
        tokenEndpointAuthMethod: 'client_secret_basic',
        clientInformation: {
          client_id: publicClientId,
          client_secret: rotated.clientSecret,
          token_endpoint_auth_method: 'client_secret_basic',
          redirect_uris: [redirectUri],
        },
        consentScopes: ['mcp:read'],
      })

      const connected = await connectWithInteractiveOAuth(`${appBridge.url}/mcp/${integration.slug}`, provider)
      const accessToken = provider.tokens()!.access_token
      expect((await mcpPost(appBridge.url, integration.slug, accessToken, rpcListToolsRequest(1))).status).toBe(200)
      await connected.client.close().catch(() => {})

      // Disable client via PATCH -> revokes active tokens/grants per contract
      const disableRes = await apiRequest(appBridge.url, `/api/admin/mcp/clients/${clientRowId}`, {
        method: 'PATCH',
        body: { disabled: true },
      })
      expect(disableRes.status).toBe(200)
      expect((await mcpPost(appBridge.url, integration.slug, accessToken, rpcListToolsRequest(2))).status).toBe(401)

      const disabledAuth = await fetch(
        buildAuthorizeUrl(appBridge.url, { clientId: publicClientId, redirectUri }).toString(),
        { redirect: 'manual' },
      )
      expect(disabledAuth.status).toBe(400)
      expect(disabledAuth.headers.get('location')).toBeNull()

      // Also DELETE client cascades cleanly
      const deleteRes = await apiRequest(appBridge.url, `/api/admin/mcp/clients/${clientRowId}`, {
        method: 'DELETE',
      })
      expect(deleteRes.status).toBe(200)
      expect(await prisma.mcpOAuthClient.count({ where: { clientId: publicClientId } })).toBe(0)
      expect(integration.id).toBeTruthy()
    })
  })
})
