import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseServerRegistryToml, resolveServerDefinition } from "../mcp/bridge-core.js";
import { listServerTools } from "../mcp/list-server-tools.js";
import { fail, pass, warn } from "./check-result.js";

export const requiredToolsByAdapter = Object.freeze({
  jira: ["searchJiraIssuesUsingJql", "getJiraIssue", "addCommentToJiraIssue"],
  llmMemory: [
    "memory.recall",
    "memory.save",
    "memory.note",
    "memory.projects",
    "memory.digest",
    "memory.for_files",
    "memory.claim",
    "memory.release"
  ],
  llmSqlDb: ["run_diagnostic_query"],
  bitbucket: [
    "find_open_pull_request",
    "create_pull_request",
    "get_pull_request",
    "get_pull_request_comments",
    "get_pull_request_statuses",
    "get_pull_request_pipeline_failure_output",
    "reply_to_pull_request_comment"
  ]
});

/** Same default and `--registry` argument as src/mcp/run-bridge.js. */
export function resolveRegistryFile(config = {}, cwd = process.cwd()) {
  const args = Array.isArray(config.mcpBridge?.args) ? config.mcpBridge.args : [];
  const index = args.indexOf("--registry");
  return path.resolve(cwd, (index >= 0 && args[index + 1]) || path.join("config", "codex.mcp.reference.toml"));
}

function listConfiguredServers(config) {
  return Object.entries(requiredToolsByAdapter)
    .filter(([adapter]) => config.adapters?.[adapter]?.kind === "mcp")
    .filter(([adapter]) => adapter !== "llmSqlDb" || config.adapters.llmSqlDb.mcp?.enabled)
    .map(([adapter, requiredTools]) => ({
      adapter,
      requiredTools: [
        ...requiredTools,
        ...(adapter === "llmSqlDb" && config.adapters.llmSqlDb.mcp.operations?.recordRun?.enabled ? ["db_write"] : [])
      ],
      server: `${config.adapters[adapter].mcp?.server ?? ""}`.trim()
    }));
}

async function checkServer({ adapter, server, requiredTools }, { registry, bridgeEnvNames, processEnv, listTools }) {
  const name = `mcp:${adapter}`;
  const definition = server ? resolveServerDefinition(registry, server) : null;
  if (!definition) {
    return fail(name, server ? `server "${server}" is not in the registry` : "no server configured");
  }

  const tokenVariable = definition.url ? definition.bearer_token_env_var : "";
  if (tokenVariable && !bridgeEnvNames.has(tokenVariable)) {
    return fail(name, `${server}: add ${tokenVariable} to mcpBridge.envPassthrough, the bridge cannot see it`);
  }

  try {
    const tools = new Set(await listTools(definition, { processEnv }));
    const missing = requiredTools.filter((tool) => !tools.has(tool));
    return missing.length > 0
      ? fail(name, `${server} is reachable but does not expose: ${missing.join(", ")}`)
      : pass(name, `${server}: ${requiredTools.length} required tool(s) available`);
  } catch (error) {
    const cause = error.cause?.code ? ` (${error.cause.code})` : "";
    return fail(name, `${server} is not reachable: ${error.message}${cause}`);
  }
}

export async function checkMcpServers(config, { cwd, processEnv = process.env, listTools = listServerTools } = {}) {
  const servers = listConfiguredServers(config);
  if (servers.length === 0) {
    return [pass("mcp", "no adapter uses MCP")];
  }
  if (config.mcpBridge?.mode !== "external") {
    return [warn("mcp", `mcpBridge.mode is "${config.mcpBridge?.mode}": adapters answer from fixtures, no server was checked`)];
  }

  const registryFile = resolveRegistryFile(config, cwd);
  let registry;
  try {
    registry = parseServerRegistryToml(await readFile(registryFile, "utf8"));
  } catch (error) {
    return [fail("mcp", `cannot read the server registry ${registryFile}: ${error.message}`)];
  }

  const bridgeEnvNames = new Set(config.mcpBridge?.envPassthrough ?? []);
  return Promise.all(servers.map((server) => checkServer(server, { registry, bridgeEnvNames, processEnv, listTools })));
}
