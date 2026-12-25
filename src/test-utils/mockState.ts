// Shared active mock upstream pointer (used by integrationSetup.ts offline fetch interceptor).
// Kept dependency-free so importing it never initializes Prisma.

let activeMockUpstreamBaseUrl: string | null = null

export function setActiveMockUpstream(baseUrl: string | null): void {
  activeMockUpstreamBaseUrl = baseUrl ? baseUrl.replace(/\/+$/, '') : null
}

export function getActiveMockUpstream(): string | null {
  return activeMockUpstreamBaseUrl
}
