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

const replacedAtlassianServers = new Set(["llm-bitbucket-mcp", "atlassian-rovo-mcp"]);
const replacedBitbucketSettings = ["repository", "repositoryId", "project"];
const repositorySegmentPattern = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const atlassianMigration =
  'Jira and Bitbucket now share the official Atlassian MCP server: set the server of both adapters to "atlassian", add the "atlassian" entry of config/codex.mcp.reference.toml to your registry';

function isReplacedServer(name) {
  return replacedAtlassianServers.has(text(name).toLowerCase().replace(/_/g, "-"));
}

/** What a config written for the servers used before still contains, or an empty list. */
function findReplacedSettings({ jira, bitbucket }, mcpBridge) {
  return [
    ...(jira.kind === "mcp" && isReplacedServer(jira.mcp?.server) ? [`adapters.jira.mcp.server=${jira.mcp.server}`] : []),
    ...(bitbucket.kind === "mcp"
      ? [
          ...(isReplacedServer(bitbucket.mcp?.server) ? [`adapters.bitbucket.mcp.server=${bitbucket.mcp.server}`] : []),
          ...replacedBitbucketSettings
            .filter((name) => text(bitbucket.mcp?.[name]))
            .map((name) => `adapters.bitbucket.mcp.${name}`)
        ]
      : []),
    // An allowlist under a name nobody uses any more would allow everything.
    ...(jira.kind === "mcp" || bitbucket.kind === "mcp"
      ? Object.keys(mcpBridge?.allowedActionsByServer ?? {})
          .filter(isReplacedServer)
          .map((name) => `mcpBridge.allowedActionsByServer.${name}`)
      : [])
  ];
}

function assertRepositorySegment(name, value) {
  if (!repositorySegmentPattern.test(value)) {
    throw new Error(
      `adapters.bitbucket.mcp.${name} ${value ? `"${value}" is not valid` : "is missing"}: use the two parts of bitbucket.org/<workspaceId>/<repoId>`
    );
  }
}

/** Jira and Bitbucket, which are served by one MCP server. */
export function normalizeAtlassianConfig({ jira, bitbucket }, mcpBridge) {
  const replaced = findReplacedSettings({ jira, bitbucket }, mcpBridge);
  if (replaced.length > 0) {
    throw new Error(
      [
        `The configuration was written for MCP servers Exodia no longer uses (${replaced.join(", ")}).`,
        `${atlassianMigration},`,
        "replace repository, repositoryId and project with adapters.bitbucket.mcp.workspaceId and repoId,",
        'and move the entries of mcpBridge.allowedActionsByServer to one list named "atlassian": it needs more actions than before,',
        "config/harness.config.real.example.json has them all.",
        "execution.allowedRepositories is compared with repoId alone, without the workspace."
      ].join(" ")
    );
  }

  const bitbucketMcp = {
    ...bitbucket.mcp,
    workspaceId: text(bitbucket.mcp?.workspaceId),
    repoId: text(bitbucket.mcp?.repoId),
    allowedRemoteHosts: bitbucket.mcp?.allowedRemoteHosts ?? []
  };
  if (!Array.isArray(bitbucketMcp.allowedRemoteHosts) || !bitbucketMcp.allowedRemoteHosts.every((host) => text(host))) {
    throw new Error('adapters.bitbucket.mcp.allowedRemoteHosts must be a list of host names, or "local" for a folder of this computer');
  }
  if (mcpBridge?.mode === "external" && bitbucket.kind === "mcp") {
    assertRepositorySegment("workspaceId", bitbucketMcp.workspaceId);
    assertRepositorySegment("repoId", bitbucketMcp.repoId);
  }
  if (mcpBridge?.mode === "external" && jira.kind === "mcp" && !text(jira.mcp?.cloudId)) {
    throw new Error("adapters.jira.mcp.cloudId is missing: name the site to work on, e.g. your-site.atlassian.net");
  }
  return { jira, bitbucket: { ...bitbucket, mcp: bitbucketMcp } };
}
