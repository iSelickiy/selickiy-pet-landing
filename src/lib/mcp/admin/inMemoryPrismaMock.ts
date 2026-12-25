/**
 * Minimal in-memory Prisma stand-in used ONLY by unit tests in this folder.
 * Returns full rows (including *Enc fields) on reads so tests genuinely verify
 * that service mappers never leak encrypted secrets into returned DTOs.
 */

export type Row = Record<string, unknown>
type Where = Record<string, unknown> | undefined
type Args = {
  where?: Where
  data?: Row
  create?: Row
  update?: Row
  orderBy?: Row | Row[]
  take?: number
  include?: Row
  select?: Row
}

export type MockTables = {
  mcpIntegration: Row[]
  mcpTool: Row[]
  mcpOAuthClient: Row[]
  mcpOAuthGrant: Row[]
  mcpToken: Row[]
  mcpAuditEvent: Row[]
  mcpAuthorizationCode: Row[]
  mcpOAuthAttempt: Row[]
  mcpOAuthRequest: Row[]
  siteSetting: Row[]
}

type TableName = keyof MockTables

function sameValue(a: unknown, b: unknown): boolean {
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime()
  if (a === null || a === undefined) return b === null || b === undefined
  if (b === null || b === undefined) return false
  return a === b
}

function compareValues(a: unknown, b: unknown): number {
  const va = a instanceof Date ? a.getTime() : typeof a === 'number' ? a : String(a ?? '')
  const vb = b instanceof Date ? b.getTime() : typeof b === 'number' ? b : String(b ?? '')
  if (va < vb) return -1
  if (va > vb) return 1
  return 0
}

function matchesWhere(row: Row, where?: Where): boolean {
  if (!where) return true
  for (const [key, cond] of Object.entries(where)) {
    if (cond === undefined) continue
    if (key === 'AND' && Array.isArray(cond)) {
      if (!cond.every((sub) => matchesWhere(row, sub as Where))) return false
      continue
    }
    if (key === 'OR' && Array.isArray(cond)) {
      if (!cond.some((sub) => matchesWhere(row, sub as Where))) return false
      continue
    }
    if (key === 'NOT') {
      if (matchesWhere(row, cond as Where)) return false
      continue
    }
    if (cond !== null && typeof cond === 'object' && !(cond instanceof Date)) {
      const c = cond as Row
      if ('in' in c && Array.isArray(c.in)) {
        if (!c.in.some((item) => sameValue(row[key], item))) return false
      }
      if ('notIn' in c && Array.isArray(c.notIn)) {
        if (c.notIn.some((item) => sameValue(row[key], item))) return false
      }
      if ('equals' in c && !sameValue(row[key], c.equals)) return false
      if ('not' in c && sameValue(row[key], c.not)) return false
      if ('gt' in c || 'gte' in c || 'lt' in c || 'lte' in c) {
        if (row[key] === null || row[key] === undefined) return false
        if ('gt' in c && !(compareValues(row[key], c.gt) > 0)) return false
        if ('gte' in c && !(compareValues(row[key], c.gte) >= 0)) return false
        if ('lt' in c && !(compareValues(row[key], c.lt) < 0)) return false
        if ('lte' in c && !(compareValues(row[key], c.lte) <= 0)) return false
      }
      continue
    }
    if (!sameValue(row[key], cond)) return false
  }
  return true
}

function sortRows(rows: Row[], orderBy?: Row | Row[]): Row[] {
  if (!orderBy) return rows
  const orders = Array.isArray(orderBy) ? orderBy : [orderBy]
  return [...rows].sort((a, b) => {
    for (const order of orders) {
      for (const [field, dir] of Object.entries(order)) {
        const cmp = compareValues(a[field], b[field])
        if (cmp !== 0) return dir === 'desc' ? -cmp : cmp
      }
    }
    return 0
  })
}

function modelDefaults(table: TableName): Row {
  const now = new Date()
  switch (table) {
    case 'mcpIntegration':
      return {
        slug: '',
        name: '',
        description: '',
        enabled: false,
        upstreamUrl: '',
        upstreamAuthScheme: 'Bearer',
        oauthClientId: '',
        oauthClientSecretEnc: null,
        authorizeUrl: '',
        tokenUrl: '',
        upstreamScopes: '',
        upstreamRedirectUri: '',
        userInfoUrl: '',
        extraAuthParams: '',
        providerAccessUrl: '',
        loginHint: '',
        forceConfirm: false,
        allowPrivateUpstream: false,
        upstreamMode: null,
        accessTokenEnc: null,
        refreshTokenEnc: null,
        tokenExpiresAt: null,
        tokenScopes: '',
        subjectLogin: null,
        subjectId: null,
        credentialStatus: 'disconnected',
        lastErrorCode: null,
        lastCheckedAt: null,
        credentialsVersion: 0,
        lastSyncedAt: null,
        defaultScopes: 'mcp:read',
        createdAt: now,
        updatedAt: now,
      }
    case 'mcpTool':
      return {
        title: null,
        description: '',
        inputSchemaJson: '{}',
        definitionJson: '{}',
        isReadOnly: false,
        enabled: false,
        customized: false,
        lastSeenAt: now,
        createdAt: now,
        updatedAt: now,
      }
    case 'mcpOAuthClient':
      return {
        kind: 'dcr',
        clientName: 'MCP client',
        redirectUris: '[]',
        tokenEndpointAuthMethod: 'none',
        clientSecretHash: null,
        clientIdIssuedAt: now,
        disabledAt: null,
        createdAt: now,
        updatedAt: now,
      }
    case 'mcpOAuthGrant':
      return {
        scopes: 'mcp:read',
        resource: '',
        redirectUri: '',
        expiresAt: null,
        revokedAt: null,
        lastUsedAt: null,
        createdAt: now,
        updatedAt: now,
      }
    case 'mcpToken':
      return {
        kind: 'access',
        familyId: 'fam-1',
        codeId: null,
        scopes: 'mcp:read',
        resource: '',
        expiresAt: new Date(now.getTime() + 3600_000),
        familyExpiresAt: null,
        usedAt: null,
        revokedAt: null,
        createdAt: now,
        updatedAt: now,
      }
    default:
      return { createdAt: now, updatedAt: now }
  }
}

function applyPatch(row: Row, data: Row): void {
  for (const [key, value] of Object.entries(data)) {
    if (value !== undefined && value !== null && typeof value === 'object' && !(value instanceof Date)) {
      const op = value as Row
      if ('increment' in op) {
        row[key] = Number(row[key] ?? 0) + Number(op.increment)
        continue
      }
      if ('decrement' in op) {
        row[key] = Number(row[key] ?? 0) - Number(op.decrement)
        continue
      }
    }
    row[key] = value
  }
  if ('updatedAt' in row) row.updatedAt = new Date()
}

function createHarness() {
  const tables: MockTables = {
    mcpIntegration: [],
    mcpTool: [],
    mcpOAuthClient: [],
    mcpOAuthGrant: [],
    mcpToken: [],
    mcpAuditEvent: [],
    mcpAuthorizationCode: [],
    mcpOAuthAttempt: [],
    mcpOAuthRequest: [],
    siteSetting: [],
  }
  let seq = 0

  const nextId = (table: string) => {
    seq += 1
    return `${table}-${seq}`
  }

  function withRelations(table: TableName, row: Row, args?: Args): Row {
    const out: Row = { ...row }
    const rel = (args?.include ?? args?.select ?? {}) as Row
    if (table === 'mcpOAuthGrant') {
      if (rel.client) {
        const client = tables.mcpOAuthClient.find((c) => c.id === row.clientRefId)
        out.client = client ? { ...client } : null
      }
      if (rel.integration) {
        const integration = tables.mcpIntegration.find((i) => i.id === row.integrationId)
        out.integration = integration ? { ...integration } : null
      }
    }
    return out
  }

  function makeModel(table: TableName) {
    return {
      findUnique: async (args?: Args) => {
        const row = tables[table].find((r) => matchesWhere(r, args?.where)) ?? null
        return row ? withRelations(table, row, args) : null
      },
      findFirst: async (args?: Args) => {
        const rows = sortRows(
          tables[table].filter((r) => matchesWhere(r, args?.where)),
          args?.orderBy,
        )
        return rows[0] ? withRelations(table, rows[0], args) : null
      },
      findMany: async (args?: Args) => {
        const sorted = sortRows(
          tables[table].filter((r) => matchesWhere(r, args?.where)),
          args?.orderBy,
        )
        const limited =
          typeof args?.take === 'number' && args.take >= 0 ? sorted.slice(0, args.take) : sorted
        return limited.map((r) => withRelations(table, r, args))
      },
      count: async (args?: Args) =>
        tables[table].filter((r) => matchesWhere(r, args?.where)).length,
      create: async (args?: Args) => {
        seq += 1
        const data = args?.data ?? {}
        if (table === 'mcpIntegration' && typeof data.slug === 'string') {
          if (tables.mcpIntegration.some((r) => r.slug === data.slug)) {
            throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' })
          }
        }
        const row: Row = {
          ...modelDefaults(table),
          ...data,
          id: (data.id as string | undefined) ?? nextId(table),
        }
        if (table === 'mcpIntegration') {
          const now = new Date(Date.now() + seq)
          row.createdAt = (data.createdAt as Date | undefined) ?? now
          row.updatedAt = (data.updatedAt as Date | undefined) ?? now
        }
        tables[table].push(row)
        return { ...row }
      },
      update: async (args?: Args) => {
        const row = tables[table].find((r) => matchesWhere(r, args?.where))
        if (!row) throw new Error(`Mock update: ${table} row not found`)
        applyPatch(row, args?.data ?? {})
        return { ...row }
      },
      updateMany: async (args?: Args) => {
        const matching = tables[table].filter((r) => matchesWhere(r, args?.where))
        for (const row of matching) applyPatch(row, args?.data ?? {})
        return { count: matching.length }
      },
      upsert: async (args?: Args) => {
        const existing = tables[table].find((r) => matchesWhere(r, args?.where))
        if (existing) {
          applyPatch(existing, args?.update ?? {})
          return { ...existing }
        }
        seq += 1
        const row: Row = {
          ...modelDefaults(table),
          ...(args?.create ?? {}),
          id: (args?.create?.id as string | undefined) ?? nextId(table),
        }
        tables[table].push(row)
        return { ...row }
      },
      delete: async (args?: Args) => {
        const index = tables[table].findIndex((r) => matchesWhere(r, args?.where))
        if (index === -1) throw new Error(`Mock delete: ${table} row not found`)
        const [removed] = tables[table].splice(index, 1)
        if (table === 'mcpOAuthClient') {
          const grantIds = tables.mcpOAuthGrant
            .filter((g) => g.clientRefId === removed.id)
            .map((g) => g.id)
          tables.mcpOAuthGrant = tables.mcpOAuthGrant.filter((g) => g.clientRefId !== removed.id)
          tables.mcpToken = tables.mcpToken.filter((t) => !grantIds.includes(t.grantId as string))
        }
        if (table === 'mcpIntegration') {
          const grantIds = tables.mcpOAuthGrant
            .filter((g) => g.integrationId === removed.id)
            .map((g) => g.id)
          tables.mcpTool = tables.mcpTool.filter((t) => t.integrationId !== removed.id)
          tables.mcpOAuthGrant = tables.mcpOAuthGrant.filter((g) => g.integrationId !== removed.id)
          tables.mcpToken = tables.mcpToken.filter((t) => !grantIds.includes(t.grantId as string))
        }
        return { ...removed }
      },
      deleteMany: async (args?: Args) => {
        const before = tables[table].length
        tables[table] = tables[table].filter((r) => !matchesWhere(r, args?.where))
        return { count: before - tables[table].length }
      },
    }
  }

  const prismaMock: Record<string, unknown> = {
    mcpIntegration: makeModel('mcpIntegration'),
    mcpTool: makeModel('mcpTool'),
    mcpOAuthClient: makeModel('mcpOAuthClient'),
    mcpOAuthGrant: makeModel('mcpOAuthGrant'),
    mcpToken: makeModel('mcpToken'),
    mcpAuditEvent: makeModel('mcpAuditEvent'),
    mcpAuthorizationCode: makeModel('mcpAuthorizationCode'),
    mcpOAuthAttempt: makeModel('mcpOAuthAttempt'),
    mcpOAuthRequest: makeModel('mcpOAuthRequest'),
    siteSetting: makeModel('siteSetting'),
  }

  prismaMock.$transaction = async (arg: unknown) => {
    if (typeof arg === 'function') {
      return (arg as (tx: unknown) => Promise<unknown>)(prismaMock)
    }
    if (Array.isArray(arg)) return Promise.all(arg)
    return []
  }

  function reset() {
    for (const key of Object.keys(tables) as TableName[]) {
      tables[key] = []
    }
    seq = 0
  }

  function seed(table: TableName, data: Row): Row {
    seq += 1
    const row: Row = {
      ...modelDefaults(table),
      ...data,
      id: (data.id as string | undefined) ?? `seed-${table}-${seq}`,
    }
    tables[table].push(row)
    return row
  }

  return { prismaMock, tables, reset, seed }
}

type Harness = ReturnType<typeof createHarness>

let singleton: Harness | null = null

export function getPrismaHarness(): Harness {
  if (!singleton) singleton = createHarness()
  return singleton
}
