import { connection } from 'next/server'

/**
 * Opts route handlers into dynamic rendering under Next.js Cache Components,
 * while remaining callable directly (outside Next request scope) in integration tests.
 */
export async function safeConnection(): Promise<void> {
  try {
    await connection()
  } catch {
    // Outside Next.js request scope (direct handler call in tests) connection() throws InvariantError.
  }
}
