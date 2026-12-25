import { randomBytes } from 'node:crypto'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { UnauthorizedError, type OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js'
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js'
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js'

export class LoginRequiredError extends Error {
  constructor(message = 'Authorization redirected to admin login (no active session)') {
    super(message)
    this.name = 'LoginRequiredError'
  }
}

export class OAuthCallbackError extends Error {
  constructor(
    public readonly oauthError: string,
    public readonly errorDescription: string | null,
  ) {
    super(`OAuth error: ${oauthError}${errorDescription ? ` — ${errorDescription}` : ''}`)
    this.name = 'OAuthCallbackError'
  }
}

export type TestOAuthProviderOptions = {
  redirectUrl?: string
  tokenEndpointAuthMethod?: 'none' | 'client_secret_basic' | 'client_secret_post'
  clientMetadata?: Partial<OAuthClientMetadata>
  clientInformation?: OAuthClientInformationMixed
  consentScopes?: string[]
  decision?: 'allow' | 'deny' | string
  clientIp?: string
  onCode?: (code: string) => void
}

let ipCounter = 1
function nextClientIp(): string {
  ipCounter = (ipCounter + 1) % 60000
  return `10.231.${Math.floor(ipCounter / 250)}.${(ipCounter % 250) + 1}`
}

/**
 * In-memory OAuthClientProvider for the official MCP SDK Client.
 * Implements the full interactive browser leg over real HTTP (redirect: 'manual')
 * without opening an HTML consent page: follows Location to /oauth/consent?req=...,
 * POSTs to /oauth/consent/decision, captures ?code&state&iss on redirectUrl.
 */
export class TestOAuthProvider implements OAuthClientProvider {
  private _redirectUrl: string
  private _clientMetadata: OAuthClientMetadata
  private _clientInformation?: OAuthClientInformationMixed
  private _tokens?: OAuthTokens
  private _codeVerifier?: string
  private readonly _state: string
  private readonly consentScopes: string[]
  private readonly decision: string
  private readonly onCode?: (code: string) => void
  readonly tokenEndpointAuthMethod: 'none' | 'client_secret_basic' | 'client_secret_post'
  readonly clientIp: string

  lastCode?: string
  lastIss?: string | null
  lastState?: string | null
  lastAuthorizeStatus?: number
  lastAuthorizeBody?: string
  lastConsentStatus?: number
  lastConsentBody?: string

  constructor(options: TestOAuthProviderOptions = {}) {
    this._redirectUrl = options.redirectUrl ?? 'http://127.0.0.1:18923/callback'
    this.tokenEndpointAuthMethod = options.tokenEndpointAuthMethod ?? 'none'
    this._clientMetadata = {
      redirect_uris: [this._redirectUrl],
      client_name: 'Test ChatGPT Client',
      token_endpoint_auth_method: this.tokenEndpointAuthMethod,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      ...options.clientMetadata,
    }
    this._clientInformation = options.clientInformation
    this.consentScopes = options.consentScopes ?? ['mcp:read', 'mcp:write']
    this.decision = options.decision ?? 'allow'
    this.onCode = options.onCode
    this.clientIp = options.clientIp ?? nextClientIp()
    this._state = randomBytes(16).toString('base64url')
  }

  get redirectUrl(): string {
    return this._redirectUrl
  }

  get clientMetadata(): OAuthClientMetadata {
    return this._clientMetadata
  }

  state(): string {
    return this._state
  }

  clientInformation(): OAuthClientInformationMixed | undefined {
    return this._clientInformation
  }

  saveClientInformation(clientInformation: OAuthClientInformationMixed): void {
    this._clientInformation = clientInformation
  }

  tokens(): OAuthTokens | undefined {
    return this._tokens
  }

  saveTokens(tokens: OAuthTokens): void {
    this._tokens = tokens
  }

  saveCodeVerifier(codeVerifier: string): void {
    this._codeVerifier = codeVerifier
  }

  codeVerifier(): string {
    if (!this._codeVerifier) throw new Error('No PKCE code verifier saved')
    return this._codeVerifier
  }

  invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery'): void {
    if (scope === 'all' || scope === 'tokens') this._tokens = undefined
    if (scope === 'all' || scope === 'client') this._clientInformation = undefined
    if (scope === 'all' || scope === 'verifier') this._codeVerifier = undefined
  }

  async redirectToAuthorization(authorizationUrl: URL): Promise<void> {
    const origin = authorizationUrl.origin
    const authResponse = await fetch(authorizationUrl.toString(), {
      method: 'GET',
      redirect: 'manual',
      headers: { 'x-forwarded-for': this.clientIp },
    })

    this.lastAuthorizeStatus = authResponse.status
    const authLocation = authResponse.headers.get('location')

    if (authResponse.status < 300 || authResponse.status >= 400 || !authLocation) {
      this.lastAuthorizeBody = await authResponse.text()
      throw new Error(
        `Authorize did not return redirect (HTTP ${authResponse.status}): ${this.lastAuthorizeBody.slice(0, 400)}`,
      )
    }
    await authResponse.body?.cancel().catch(() => {})

    const authTarget = new URL(authLocation, authorizationUrl)
    if (authTarget.pathname.startsWith('/admin/login')) {
      throw new LoginRequiredError(`Authorize redirected to login: ${authLocation}`)
    }

    let callbackUrl: URL

    if (authTarget.searchParams.get('req')) {
      const reqId = authTarget.searchParams.get('req') as string
      const form = new URLSearchParams()
      form.set('req', reqId)
      form.set('decision', this.decision)
      for (const scope of this.consentScopes) {
        form.append('scope', scope)
      }

      const consentResponse = await fetch(`${origin}/oauth/consent/decision`, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Origin: origin,
          'x-forwarded-for': this.clientIp,
        },
        body: form.toString(),
      })

      this.lastConsentStatus = consentResponse.status
      const consentLocation = consentResponse.headers.get('location')
      if (consentResponse.status < 300 || consentResponse.status >= 400 || !consentLocation) {
        this.lastConsentBody = await consentResponse.text()
        throw new Error(
          `Consent decision did not redirect (HTTP ${consentResponse.status}): ${this.lastConsentBody.slice(0, 400)}`,
        )
      }
      await consentResponse.body?.cancel().catch(() => {})
      callbackUrl = new URL(consentLocation, origin)
    } else {
      callbackUrl = authTarget
    }

    const expected = new URL(this._redirectUrl)
    if (callbackUrl.origin !== expected.origin || callbackUrl.pathname !== expected.pathname) {
      throw new Error(
        `Unexpected callback URL ${callbackUrl.origin}${callbackUrl.pathname} (expected ${expected.origin}${expected.pathname}); full: ${callbackUrl.toString()}`,
      )
    }

    const oauthError = callbackUrl.searchParams.get('error')
    if (oauthError) {
      throw new OAuthCallbackError(oauthError, callbackUrl.searchParams.get('error_description'))
    }

    const code = callbackUrl.searchParams.get('code')
    if (!code) {
      throw new Error(`Authorization callback has no code: ${callbackUrl.toString()}`)
    }

    const returnedState = callbackUrl.searchParams.get('state')
    if (returnedState !== null && returnedState !== this._state) {
      throw new Error(`OAuth state mismatch: expected ${this._state}, got ${returnedState}`)
    }

    this.lastCode = code
    this.lastIss = callbackUrl.searchParams.get('iss')
    this.lastState = returnedState
    this.onCode?.(code)
  }
}

export type ConnectedMcpClient = {
  client: Client
  transport: StreamableHTTPClientTransport
  provider: TestOAuthProvider
}

/**
 * Connects official MCP SDK Client with full interactive OAuth:
 * 1. client.connect() -> receives 401 -> SDK runs auth() (DCR + PKCE + consent redirect) -> UnauthorizedError.
 * 2. transport.finishAuth(provider.lastCode) -> exchanges code for tokens via /oauth/token.
 * 3. Fresh Client + Transport connect with Bearer access_token.
 */
export async function connectWithInteractiveOAuth(
  mcpUrl: string,
  provider: TestOAuthProvider,
  options?: { fetch?: FetchLike },
): Promise<ConnectedMcpClient> {
  const baseFetch: FetchLike = options?.fetch ?? ((url, init) => globalThis.fetch(url, init))
  const sdkFetch: FetchLike = (url, init) => {
    const headers = new Headers(init?.headers)
    headers.set('x-forwarded-for', provider.clientIp)
    return baseFetch(url, { ...init, headers })
  }

  const makePair = () => {
    const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
      authProvider: provider,
      fetch: sdkFetch,
    })
    const client = new Client({ name: 'integration-test-mcp-client', version: '1.0.0' }, { capabilities: {} })
    return { client, transport }
  }

  const first = makePair()
  try {
    await first.client.connect(first.transport)
    return { ...first, provider }
  } catch (error) {
    await first.client.close().catch(() => {})
    if (!(error instanceof UnauthorizedError)) throw error
    if (!provider.lastCode) {
      throw new Error(`OAuth connect required authorization but no code was obtained: ${String(error)}`)
    }
    const code = provider.lastCode
    provider.lastCode = undefined
    await first.transport.finishAuth(code)

    const second = makePair()
    await second.client.connect(second.transport)
    return { ...second, provider }
  }
}

export async function withMcpClient<T>(
  mcpUrl: string,
  provider: TestOAuthProvider,
  fn: (client: Client, context: ConnectedMcpClient) => Promise<T>,
  options?: { fetch?: FetchLike },
): Promise<T> {
  const context = await connectWithInteractiveOAuth(mcpUrl, provider, options)
  try {
    return await fn(context.client, context)
  } finally {
    await context.client.close().catch(() => {})
  }
}

/**
 * Connects SDK client with a static Bearer token (no authProvider — a 401 is surfaced directly).
 */
export async function connectWithBearerToken(
  mcpUrl: string,
  accessToken: string,
): Promise<{ client: Client; transport: StreamableHTTPClientTransport }> {
  const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
    requestInit: { headers: { Authorization: `Bearer ${accessToken}` } },
  })
  const client = new Client({ name: 'integration-test-bearer-client', version: '1.0.0' }, { capabilities: {} })
  try {
    await client.connect(transport)
  } catch (error) {
    await client.close().catch(() => {})
    throw error
  }
  return { client, transport }
}
