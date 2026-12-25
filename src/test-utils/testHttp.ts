export type RpcTool = {
  name: string
  description?: string
  inputSchema?: Record<string, unknown>
  annotations?: Record<string, unknown>
  _meta?: Record<string, unknown>
  [key: string]: unknown
}

export type RpcEnvelope = {
  jsonrpc?: string
  id?: string | number | null
  result?: {
    tools?: RpcTool[]
    content?: Array<{ type: string; text?: string }>
    isError?: boolean
    _meta?: Record<string, unknown>
    [key: string]: unknown
  }
  error?: { code: number; message: string; data?: unknown }
  [key: string]: unknown
}

export function nextTestIp(): string {
  const n = Math.floor(Math.random() * 50000) + 100
  return `10.222.${Math.floor(n / 250)}.${(n % 250) + 1}`
}

export async function apiRequest(
  baseUrl: string,
  path: string,
  init?: {
    method?: string
    body?: unknown
    headers?: Record<string, string>
    origin?: string | null
  },
): Promise<Response> {
  const method = (init?.method ?? (init?.body !== undefined ? 'POST' : 'GET')).toUpperCase()
  const headers = new Headers(init?.headers)
  headers.set('x-forwarded-for', nextTestIp())

  const originValue = init?.origin === undefined ? baseUrl : init.origin
  if (originValue !== null && !headers.has('origin')) {
    headers.set('origin', originValue)
  }

  let body: BodyInit | undefined
  if (init?.body !== undefined) {
    if (!headers.has('content-type')) headers.set('content-type', 'application/json')
    body = typeof init.body === 'string' ? init.body : JSON.stringify(init.body)
  }

  return fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body,
    redirect: 'manual',
  })
}

export async function mcpPost(
  baseUrl: string,
  slug: string,
  accessToken: string | null,
  body: unknown,
  extraHeaders?: Record<string, string>,
): Promise<Response> {
  const headers = new Headers({
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    ...extraHeaders,
  })
  if (accessToken) headers.set('Authorization', `Bearer ${accessToken}`)

  return fetch(`${baseUrl}/mcp/${encodeURIComponent(slug)}`, {
    method: 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
    redirect: 'manual',
  })
}

export async function readMcpEnvelope(res: Response): Promise<RpcEnvelope> {
  const contentType = (res.headers.get('content-type') || '').toLowerCase()
  const text = await res.text()
  if (!text) return {}

  if (contentType.includes('text/event-stream')) {
    const dataLines = text
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .filter(Boolean)
    const last = dataLines[dataLines.length - 1]
    return last ? (JSON.parse(last) as RpcEnvelope) : {}
  }
  return JSON.parse(text) as RpcEnvelope
}

export async function readJson<T = Record<string, unknown>>(res: Response): Promise<T> {
  const text = await res.text()
  try {
    return JSON.parse(text) as T
  } catch {
    throw new Error(`Expected JSON response, got HTTP ${res.status}: ${text.slice(0, 300)}`)
  }
}

export function rpcListToolsRequest(id: number | string = 1): Record<string, unknown> {
  return { jsonrpc: '2.0', id, method: 'tools/list', params: {} }
}

export function rpcCallToolRequest(
  name: string,
  args: Record<string, unknown> = {},
  id: number | string = 2,
): Record<string, unknown> {
  return { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }
}

export function toolNames(envelope: RpcEnvelope): string[] {
  return (envelope.result?.tools ?? []).map((tool) => tool.name)
}

export function resultText(envelope: RpcEnvelope): string {
  return (envelope.result?.content ?? [])
    .map((part) => (typeof part.text === 'string' ? part.text : ''))
    .join('\n')
}

export function extractContentText(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return content
    .map((part) =>
      part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
        ? (part as { text: string }).text
        : '',
    )
    .join('')
}
