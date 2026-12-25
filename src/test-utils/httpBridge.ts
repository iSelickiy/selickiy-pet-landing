import { createServer } from 'node:http'
import { runWithNextRequestScope } from './nextRequestScope'

export type HttpBridgeHandler = (request: Request) => Promise<Response>

export type HttpBridgeHandle = {
  url: string
  close: () => Promise<void>
}

export async function startHttpBridge(
  handler: HttpBridgeHandler,
  options?: { onRequest?: (method: string, pathname: string) => void },
): Promise<HttpBridgeHandle> {
  const server = createServer(async (req, nodeRes) => {
    req.on('error', () => {})
    nodeRes.on('error', () => {})

    const method = (req.method || 'GET').toUpperCase()
    const rawPath = req.url || '/'
    const host = req.headers.host || '127.0.0.1'
    const requestUrl = `http://${host}${rawPath}`

    try {
      const chunks: Buffer[] = []
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      }
      const bodyBuffer = Buffer.concat(chunks)

      const headers = new Headers()
      for (const [key, value] of Object.entries(req.headers)) {
        const lower = key.toLowerCase()
        if (value === undefined) continue
        if (lower === 'content-length' || lower === 'transfer-encoding' || lower === 'connection' || lower === 'keep-alive') {
          continue
        }
        if (Array.isArray(value)) {
          for (const item of value) headers.append(key, item)
        } else {
          headers.set(key, value)
        }
      }
      if (req.headers.host) headers.set('host', req.headers.host)

      const pathname = (() => {
        try {
          return new URL(requestUrl).pathname
        } catch {
          return rawPath
        }
      })()

      options?.onRequest?.(method, pathname)

      const hasBody = bodyBuffer.length > 0 && !['GET', 'HEAD'].includes(method)
      const webRequest = new Request(requestUrl, {
        method,
        headers,
        body: hasBody ? new Uint8Array(bodyBuffer) : undefined,
      })

      const response = await runWithNextRequestScope(webRequest, () => handler(webRequest))

      const responseBody = Buffer.from(await response.arrayBuffer())
      const skipKeys = new Set(['content-length', 'transfer-encoding', 'connection', 'keep-alive', 'set-cookie'])
      response.headers.forEach((value, key) => {
        if (!skipKeys.has(key.toLowerCase())) {
          nodeRes.setHeader(key, value)
        }
      })
      if (typeof response.headers.getSetCookie === 'function') {
        const cookies = response.headers.getSetCookie()
        if (cookies.length > 0) nodeRes.setHeader('set-cookie', cookies)
      }

      nodeRes.statusCode = response.status
      if (response.status === 204 || response.status === 304) {
        nodeRes.end()
      } else {
        nodeRes.end(responseBody)
      }
    } catch (error) {
      console.error('[httpBridge] handler exception on', method, rawPath, error)
      if (!nodeRes.headersSent) {
        nodeRes.statusCode = 500
        nodeRes.setHeader('content-type', 'application/json; charset=utf-8')
        nodeRes.end(
          JSON.stringify({
            error: 'bridge_handler_exception',
            message: error instanceof Error ? error.message : String(error),
          }),
        )
      } else {
        nodeRes.destroy()
      }
    }
  })

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => reject(err)
    server.once('error', onError)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', onError)
      resolve()
    })
  })

  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('httpBridge failed to bind TCP address')
  }
  const url = `http://127.0.0.1:${address.port}`

  return {
    url,
    close: async () => {
      server.closeAllConnections?.()
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections?.()
      })
    },
  }
}
