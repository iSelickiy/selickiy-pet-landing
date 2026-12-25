import type { NextResponse } from 'next/server'
import { ZodError } from 'zod'
import { apiError } from '@/lib/api'
import { mcpPrivateJson } from '@/lib/mcp/adminAuth'
import { SecretsKeyMissingError, safeLogErrorMeta } from '@/lib/mcp/crypto'
import { SsrfBlockedError, readResponseTextLimited } from '@/lib/mcp/ssrf'
import { AdminServiceError } from './errors'

export async function readJsonBody(request: Request, maxBytes = 1024 * 1024): Promise<unknown> {
  const contentLength = request.headers.get('content-length')
  if (contentLength) {
    const length = Number(contentLength)
    if (Number.isFinite(length) && length > maxBytes) {
      throw new AdminServiceError(413, 'PAYLOAD_TOO_LARGE', 'Тело запроса слишком большое')
    }
  }
  if (!request.body) return {}

  let text: string
  try {
    text = await readResponseTextLimited(new Response(request.body), maxBytes)
  } catch (error) {
    if (error instanceof Error && error.message.includes('превышает')) {
      throw new AdminServiceError(413, 'PAYLOAD_TOO_LARGE', 'Тело запроса слишком большое')
    }
    throw error
  }

  if (!text.trim()) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new AdminServiceError(400, 'VALIDATION_ERROR', 'Тело запроса должно быть корректным JSON')
  }
  return parsed === null || parsed === undefined ? {} : parsed
}

export function routeErrorResponse(error: unknown): NextResponse {
  if (error instanceof AdminServiceError) {
    return mcpPrivateJson(
      {
        error: {
          code: error.code,
          message: error.message,
          ...(error.fields ? { fields: error.fields } : {}),
        },
      },
      error.status,
    )
  }

  if (error instanceof ZodError) {
    const fields: Record<string, string> = {}
    for (const issue of error.issues) {
      fields[issue.path.join('.') || 'body'] = issue.message
    }
    return mcpPrivateJson(
      { error: { code: 'VALIDATION_ERROR', message: 'Проверьте заполненные поля', fields } },
      400,
    )
  }

  if (error instanceof SecretsKeyMissingError) {
    return mcpPrivateJson({ error: { code: 'MCP_SECRETS_NOT_CONFIGURED', message: error.message } }, 400)
  }

  if (error instanceof SsrfBlockedError) {
    return mcpPrivateJson(
      { error: { code: 'VALIDATION_ERROR', message: error.message, fields: { upstreamUrl: error.message } } },
      400,
    )
  }

  console.error('mcp.admin.error', safeLogErrorMeta(error))
  return apiError(500, 'INTERNAL_ERROR', 'Не удалось выполнить операцию')
}

export function redirect302(location: string): Response {
  return new Response(null, {
    status: 302,
    headers: {
      Location: location,
      'Cache-Control': 'no-store',
      Pragma: 'no-cache',
    },
  })
}
