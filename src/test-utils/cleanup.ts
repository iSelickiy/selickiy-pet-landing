/**
 * Deletes only MCP-related tables (plus the single mcp.oauthSettings SiteSetting row).
 * Never truncates arbitrary tables and never touches non-MCP SiteSetting rows.
 */
export async function cleanMcpTables(): Promise<void> {
  const { prisma } = await import('@/lib/prisma')

  // Children first (explicit FK order, independent of cascade behaviour).
  await prisma.mcpAuditEvent.deleteMany()
  await prisma.mcpRateLimitBucket.deleteMany()
  await prisma.mcpToken.deleteMany()
  await prisma.mcpAuthorizationCode.deleteMany()
  await prisma.mcpOAuthRequest.deleteMany()
  await prisma.mcpOAuthAttempt.deleteMany()
  await prisma.mcpOAuthGrant.deleteMany()
  await prisma.mcpTool.deleteMany()
  await prisma.mcpIntegration.deleteMany()
  await prisma.mcpOAuthClient.deleteMany()
  await prisma.siteSetting.deleteMany({ where: { key: 'mcp.oauthSettings' } })
}
