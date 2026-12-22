const archivedSqlServerPattern = /^llm[-_]db[-_](?:dev|prod)[-_]mcp$/i;
const projectIdPattern = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const defaultMaxRows = 50;

function text(value) {
  return `${value ?? ""}`.trim();
}

export function normalizeMemoryMcpConfig({ namespace, ...config } = {}) {
  // "namespace" is the name this setting had before llm-memory v2.
  const projectId = (text(config.projectId) || text(namespace) || "exodia").toLowerCase();
  if (!projectIdPattern.test(projectId)) {
    throw new Error(
      `adapters.llmMemory.mcp.projectId "${projectId}" is not valid: use 2-64 lowercase letters, digits, ".", "_" or "-"`
    );
  }

  return { ...config, projectId };
}

function assertNoArchivedSqlServers(config) {
  const candidates = {
    server: config.server,
    prodServer: config.prodServer,
    devServer: config.devServer,
    "targets.prod.server": config.targets?.prod?.server,
    "targets.dev.server": config.targets?.dev?.server,
    "operations.recordRun.server": config.operations?.recordRun?.server
  };
  const archived = Object.entries(candidates).filter(([, server]) => archivedSqlServerPattern.test(text(server)));
  if (archived.length === 0) {
    return;
  }

  throw new Error(
    [
      `adapters.llmSqlDb.mcp names archived servers (${archived.map(([name, server]) => `${name}=${server}`).join(", ")}).`,
      "llm-db-dev-mcp and llm-db-prod-mcp were replaced by llm-sql-db-mcp, which serves both databases:",
      'set server to "llm-sql-db-mcp" and select databases with targets.prod.targetId and targets.dev.targetId.'
    ].join(" ")
  );
}

function normalizeTarget(target = {}) {
  return {
    targetId: text(target.targetId),
    maxRows: target.maxRows ?? defaultMaxRows
  };
}

export function normalizeSqlDbMcpConfig(config = {}) {
  assertNoArchivedSqlServers(config);
  const targets = {
    prod: normalizeTarget(config.targets?.prod),
    dev: normalizeTarget(config.targets?.dev)
  };
  const defaultDatabase = config.defaultDatabase ?? "prod";
  if (!(defaultDatabase in targets)) {
    throw new Error(`adapters.llmSqlDb.mcp.defaultDatabase must be "prod" or "dev", not "${defaultDatabase}"`);
  }

  const recordRun = {
    enabled: config.operations?.recordRun?.enabled === true,
    targetId: text(config.operations?.recordRun?.targetId),
    sql: config.operations?.recordRun?.sql ?? ""
  };
  if (recordRun.targetId && recordRun.targetId === targets.prod.targetId) {
    throw new Error(
      "adapters.llmSqlDb.mcp.operations.recordRun.targetId is the production target: run recording writes only to a non-production target"
    );
  }

  return {
    server: config.server,
    enabled: config.enabled === true,
    defaultDatabase,
    targets,
    operations: { recordRun },
    ...(config.fallbackToMockOnError === undefined
      ? {}
      : { fallbackToMockOnError: config.fallbackToMockOnError })
  };
}
