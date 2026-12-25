import { AsyncLocalStorage } from 'node:async_hooks'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'

type AlsLike = {
  run<T>(store: unknown, callback: () => T): T
}

const globalRef = globalThis as Record<string | symbol, unknown>

if (typeof globalRef.AsyncLocalStorage !== 'function') {
  globalRef.AsyncLocalStorage = AsyncLocalStorage
}

function resolveNextVersion(): string {
  if (process.env.__NEXT_VERSION) return process.env.__NEXT_VERSION
  try {
    const require = createRequire(import.meta.url)
    const entry = require.resolve('next')
    const pkgPath = path.resolve(path.dirname(entry), '../../package.json')
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: string }
    if (pkg.version) return pkg.version
  } catch {
    // fallback below
  }
  return '16.4.5'
}

const nextVersion = resolveNextVersion()

function getSharedAls(name: string): AlsLike {
  const key = Symbol.for(`@next/${name}@${nextVersion}`)
  if (!globalRef[key]) {
    globalRef[key] = new AsyncLocalStorage<unknown>()
  }
  return globalRef[key] as AlsLike
}

const workAsyncStorage = getSharedAls('work-async-storage')
const workUnitAsyncStorage = getSharedAls('work-unit-async-storage')

/**
 * Runs a route handler inside a minimal Next.js App Router request scope so that
 * `await connection()`, `headers()` etc. from `next/server` work outside a real
 * Next HTTP server (our integration tests invoke route.ts directly via node:http).
 */
export function runWithNextRequestScope<T>(request: Request, fn: () => T): T {
  const url = new URL(request.url)
  const headers = new Headers(request.headers)
  const workStore = {
    route: url.pathname,
    forceStatic: false,
    dynamicShouldError: false,
    isDraftMode: false,
  }
  const workUnitStore = {
    type: 'request',
    phase: 'action',
    url: { pathname: url.pathname, search: url.search },
    headers,
    implicitTags: { tags: [] as string[], pathTags: [] as string[] },
  }
  return workAsyncStorage.run(workStore, () => workUnitAsyncStorage.run(workUnitStore, fn))
}
