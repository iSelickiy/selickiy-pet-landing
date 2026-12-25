-- CreateTable
CREATE TABLE "McpIntegration" (
    "id" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "upstreamUrl" TEXT NOT NULL,
    "upstreamAuthScheme" TEXT NOT NULL DEFAULT 'Bearer',
    "oauthClientId" TEXT NOT NULL DEFAULT '',
    "oauthClientSecretEnc" TEXT,
    "authorizeUrl" TEXT NOT NULL DEFAULT '',
    "tokenUrl" TEXT NOT NULL DEFAULT '',
    "upstreamScopes" TEXT NOT NULL DEFAULT '',
    "upstreamRedirectUri" TEXT NOT NULL DEFAULT '',
    "userInfoUrl" TEXT NOT NULL DEFAULT '',
    "extraAuthParams" TEXT NOT NULL DEFAULT '',
    "providerAccessUrl" TEXT NOT NULL DEFAULT '',
    "loginHint" TEXT NOT NULL DEFAULT '',
    "forceConfirm" BOOLEAN NOT NULL DEFAULT false,
    "allowPrivateUpstream" BOOLEAN NOT NULL DEFAULT false,
    "upstreamMode" TEXT,
    "accessTokenEnc" TEXT,
    "refreshTokenEnc" TEXT,
    "tokenExpiresAt" TIMESTAMP(3),
    "tokenScopes" TEXT NOT NULL DEFAULT '',
    "subjectLogin" TEXT,
    "subjectId" TEXT,
    "credentialStatus" TEXT NOT NULL DEFAULT 'disconnected',
    "lastErrorCode" TEXT,
    "lastCheckedAt" TIMESTAMP(3),
    "credentialsVersion" INTEGER NOT NULL DEFAULT 0,
    "lastSyncedAt" TIMESTAMP(3),
    "defaultScopes" TEXT NOT NULL DEFAULT 'mcp:read',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "McpIntegration_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "McpTool" (
    "id" TEXT NOT NULL,
    "integrationId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "title" TEXT,
    "description" TEXT NOT NULL DEFAULT '',
    "inputSchemaJson" TEXT NOT NULL DEFAULT '{}',
    "definitionJson" TEXT NOT NULL DEFAULT '{}',
    "isReadOnly" BOOLEAN NOT NULL DEFAULT false,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "customized" BOOLEAN NOT NULL DEFAULT false,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "McpTool_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "McpOAuthClient" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'dcr',
    "clientName" TEXT NOT NULL DEFAULT 'MCP client',
    "redirectUris" TEXT NOT NULL,
    "tokenEndpointAuthMethod" TEXT NOT NULL DEFAULT 'none',
    "clientSecretHash" TEXT,
    "clientIdIssuedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "disabledAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "McpOAuthClient_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "McpOAuthRequest" (
    "id" TEXT NOT NULL,
    "clientRefId" TEXT NOT NULL,
    "integrationId" TEXT NOT NULL,
    "subjectEmail" TEXT NOT NULL,
    "redirectUri" TEXT NOT NULL,
    "codeChallenge" TEXT NOT NULL,
    "scopes" TEXT NOT NULL,
    "state" TEXT,
    "resource" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "consumedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "McpOAuthRequest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "McpOAuthGrant" (
    "id" TEXT NOT NULL,
    "clientRefId" TEXT NOT NULL,
    "integrationId" TEXT NOT NULL,
    "subjectEmail" TEXT NOT NULL,
    "scopes" TEXT NOT NULL,
    "resource" TEXT NOT NULL,
    "redirectUri" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "lastUsedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "McpOAuthGrant_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "McpToken" (
    "id" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "clientRefId" TEXT NOT NULL,
    "grantId" TEXT NOT NULL,
    "integrationId" TEXT NOT NULL,
    "familyId" TEXT NOT NULL,
    "codeId" TEXT,
    "resource" TEXT NOT NULL,
    "scopes" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "familyExpiresAt" TIMESTAMP(3),
    "usedAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "McpToken_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "McpAuthorizationCode" (
    "id" TEXT NOT NULL,
    "codeHash" TEXT NOT NULL,
    "clientRefId" TEXT NOT NULL,
    "grantId" TEXT NOT NULL,
    "integrationId" TEXT NOT NULL,
    "redirectUri" TEXT NOT NULL,
    "codeChallenge" TEXT NOT NULL,
    "scopes" TEXT NOT NULL,
    "resource" TEXT NOT NULL,
    "subjectEmail" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "consumedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "McpAuthorizationCode_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "McpOAuthAttempt" (
    "id" TEXT NOT NULL,
    "integrationId" TEXT NOT NULL,
    "createdByEmail" TEXT NOT NULL,
    "clientIdSnapshot" TEXT NOT NULL DEFAULT '',
    "redirectUri" TEXT NOT NULL,
    "codeVerifierEnc" TEXT NOT NULL,
    "stateHash" TEXT NOT NULL,
    "flowMode" TEXT NOT NULL DEFAULT 'callback',
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "consumedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "McpOAuthAttempt_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "McpAuditEvent" (
    "id" TEXT NOT NULL,
    "integrationId" TEXT,
    "integrationSlug" TEXT,
    "clientId" TEXT,
    "grantId" TEXT,
    "eventType" TEXT NOT NULL,
    "toolName" TEXT,
    "outcome" TEXT NOT NULL,
    "detailCode" TEXT,
    "durationMs" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "McpAuditEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "McpRateLimitBucket" (
    "keyHash" TEXT NOT NULL,
    "windowStart" TIMESTAMP(3) NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "McpRateLimitBucket_pkey" PRIMARY KEY ("keyHash","windowStart")
);

-- CreateIndex
CREATE UNIQUE INDEX "McpIntegration_slug_key" ON "McpIntegration"("slug");

-- CreateIndex
CREATE INDEX "McpIntegration_enabled_idx" ON "McpIntegration"("enabled");

-- CreateIndex
CREATE INDEX "McpTool_integrationId_enabled_idx" ON "McpTool"("integrationId", "enabled");

-- CreateIndex
CREATE UNIQUE INDEX "McpTool_integrationId_name_key" ON "McpTool"("integrationId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "McpOAuthClient_clientId_key" ON "McpOAuthClient"("clientId");

-- CreateIndex
CREATE INDEX "McpOAuthClient_kind_createdAt_idx" ON "McpOAuthClient"("kind", "createdAt");

-- CreateIndex
CREATE INDEX "McpOAuthClient_disabledAt_idx" ON "McpOAuthClient"("disabledAt");

-- CreateIndex
CREATE INDEX "McpOAuthRequest_expiresAt_idx" ON "McpOAuthRequest"("expiresAt");

-- CreateIndex
CREATE INDEX "McpOAuthGrant_clientRefId_integrationId_revokedAt_idx" ON "McpOAuthGrant"("clientRefId", "integrationId", "revokedAt");

-- CreateIndex
CREATE INDEX "McpOAuthGrant_integrationId_revokedAt_idx" ON "McpOAuthGrant"("integrationId", "revokedAt");

-- CreateIndex
CREATE INDEX "McpOAuthGrant_subjectEmail_revokedAt_idx" ON "McpOAuthGrant"("subjectEmail", "revokedAt");

-- CreateIndex
CREATE UNIQUE INDEX "McpToken_tokenHash_key" ON "McpToken"("tokenHash");

-- CreateIndex
CREATE INDEX "McpToken_grantId_kind_revokedAt_idx" ON "McpToken"("grantId", "kind", "revokedAt");

-- CreateIndex
CREATE INDEX "McpToken_familyId_idx" ON "McpToken"("familyId");

-- CreateIndex
CREATE INDEX "McpToken_clientRefId_revokedAt_idx" ON "McpToken"("clientRefId", "revokedAt");

-- CreateIndex
CREATE INDEX "McpToken_integrationId_expiresAt_idx" ON "McpToken"("integrationId", "expiresAt");

-- CreateIndex
CREATE INDEX "McpToken_codeId_idx" ON "McpToken"("codeId");

-- CreateIndex
CREATE INDEX "McpToken_expiresAt_idx" ON "McpToken"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "McpAuthorizationCode_codeHash_key" ON "McpAuthorizationCode"("codeHash");

-- CreateIndex
CREATE INDEX "McpAuthorizationCode_expiresAt_idx" ON "McpAuthorizationCode"("expiresAt");

-- CreateIndex
CREATE INDEX "McpAuthorizationCode_grantId_idx" ON "McpAuthorizationCode"("grantId");

-- CreateIndex
CREATE UNIQUE INDEX "McpOAuthAttempt_stateHash_key" ON "McpOAuthAttempt"("stateHash");

-- CreateIndex
CREATE INDEX "McpOAuthAttempt_integrationId_expiresAt_idx" ON "McpOAuthAttempt"("integrationId", "expiresAt");

-- CreateIndex
CREATE INDEX "McpAuditEvent_createdAt_idx" ON "McpAuditEvent"("createdAt");

-- CreateIndex
CREATE INDEX "McpAuditEvent_integrationId_createdAt_idx" ON "McpAuditEvent"("integrationId", "createdAt");

-- CreateIndex
CREATE INDEX "McpAuditEvent_clientId_createdAt_idx" ON "McpAuditEvent"("clientId", "createdAt");

-- AddForeignKey
ALTER TABLE "McpTool" ADD CONSTRAINT "McpTool_integrationId_fkey" FOREIGN KEY ("integrationId") REFERENCES "McpIntegration"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "McpOAuthRequest" ADD CONSTRAINT "McpOAuthRequest_clientRefId_fkey" FOREIGN KEY ("clientRefId") REFERENCES "McpOAuthClient"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "McpOAuthRequest" ADD CONSTRAINT "McpOAuthRequest_integrationId_fkey" FOREIGN KEY ("integrationId") REFERENCES "McpIntegration"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "McpOAuthGrant" ADD CONSTRAINT "McpOAuthGrant_clientRefId_fkey" FOREIGN KEY ("clientRefId") REFERENCES "McpOAuthClient"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "McpOAuthGrant" ADD CONSTRAINT "McpOAuthGrant_integrationId_fkey" FOREIGN KEY ("integrationId") REFERENCES "McpIntegration"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "McpToken" ADD CONSTRAINT "McpToken_clientRefId_fkey" FOREIGN KEY ("clientRefId") REFERENCES "McpOAuthClient"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "McpToken" ADD CONSTRAINT "McpToken_grantId_fkey" FOREIGN KEY ("grantId") REFERENCES "McpOAuthGrant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "McpToken" ADD CONSTRAINT "McpToken_integrationId_fkey" FOREIGN KEY ("integrationId") REFERENCES "McpIntegration"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "McpAuthorizationCode" ADD CONSTRAINT "McpAuthorizationCode_clientRefId_fkey" FOREIGN KEY ("clientRefId") REFERENCES "McpOAuthClient"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "McpAuthorizationCode" ADD CONSTRAINT "McpAuthorizationCode_grantId_fkey" FOREIGN KEY ("grantId") REFERENCES "McpOAuthGrant"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "McpAuthorizationCode" ADD CONSTRAINT "McpAuthorizationCode_integrationId_fkey" FOREIGN KEY ("integrationId") REFERENCES "McpIntegration"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "McpOAuthAttempt" ADD CONSTRAINT "McpOAuthAttempt_integrationId_fkey" FOREIGN KEY ("integrationId") REFERENCES "McpIntegration"("id") ON DELETE CASCADE ON UPDATE CASCADE;
