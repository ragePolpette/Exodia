import { readFile } from "node:fs/promises";
import { parseServerRegistryToml, resolveServerDefinition } from "../mcp/bridge-core.js";
import { listServerTools } from "../mcp/list-server-tools.js";
import { describeUnknownServer, normalizeServerAlias, resolveRegistryFile } from "../mcp/server-registry.js";
import { inspectAtlassianServer } from "../mcp/servers/atlassian.js";
import { atlassianEndpoint } from "../mcp/servers/atlassian-contract.js";
import { compareVersions, describeSignIn, findBrowserRisk, findMcpRemoteVersion, testedMcpRemoteVersion } from "../mcp/servers/atlassian-sign-in.js";
import { listCredentialVariables } from "../mcp/tool-call.js";
import { McpUnavailableError } from "../mcp/service-outage.js";
import { findForbiddenActions, listNeededTools } from "../orchestration/needed-tools.js";
import { fail, pass, warn } from "./check-result.js";
import { requestsRealExecution } from "./workspace-checks.js";

const atlassianAdapters = ["jira", "bitbucket"];

/** The tools of Jira and Bitbucket, with their arguments, are in mcp/servers/atlassian-contract.js. */
export const requiredToolsByAdapter = Object.freeze({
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
  llmSqlDb: ["run_diagnostic_query"]
});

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

/** The bridge gets only the variables listed in the config: say so before trying to connect. */
function findHiddenVariables(definition, bridgeEnvNames) {
  return definition.url ? listCredentialVariables(definition).filter((name) => !bridgeEnvNames.has(name)) : [];
}

function describeError(error) {
  const cause = error.cause?.code ? ` (${error.cause.code})` : "";
  return `${error.message}${cause}`;
}

function describeEntryProblems(definition) {
  const address = [definition.url, ...(definition.args ?? [])].find((value) => /^https?:\/\/mcp\.atlassian\.com\//.test(`${value}`));
  const version = findMcpRemoteVersion(definition);
  return [
    ...(address && new URL(address).searchParams.get("tools") !== "all" ? [`use the address ${atlassianEndpoint}`] : []),
    ...(version && compareVersions(version, testedMcpRemoteVersion) > 0
      ? [`Exodia was tested with mcp-remote@${testedMcpRemoteVersion}, the entry asks for ${version}: check that it opens no browser`]
      : [])
  ];
}

/** As `serve` would use the configuration. */
function describeUnattendedRun(config) {
  return {
    config,
    mode: config.mode ?? "triage-and-execution",
    dryRun: !requestsRealExecution(config),
    executionEnabled: config.execution?.enabled,
    unattended: true
  };
}

async function checkAtlassian({ server, adapters }, { config, registry, bridgeEnvNames, processEnv, inspectAtlassian }) {
  const all = (check, detail) => adapters.map((adapter) => check(`mcp:${adapter}`, detail));
  const definition = server ? resolveServerDefinition(registry, server) : null;
  if (!definition) {
    return all(fail, server ? describeUnknownServer(registry, server) : "no server configured");
  }
  const hidden = findHiddenVariables(definition, bridgeEnvNames);
  if (hidden.length > 0) {
    return all(fail, `${server}: add ${hidden.join(", ")} to mcpBridge.envPassthrough, the bridge cannot see it`);
  }

  const browserRisk = findBrowserRisk(definition);
  if (browserRisk) {
    return all(fail, `${server}: ${browserRisk}`);
  }

  const notes = describeEntryProblems(definition).map((detail) => warn("mcp:atlassian", `${server}: ${detail}`));
  try {
    const needed = Object.values(listNeededTools(describeUnattendedRun(config))).flat();
    const result = await inspectAtlassian(definition, { adapters, processEnv, needed });
    return [
      ...notes,
      ...adapters.flatMap((adapter) => {
        const { problems, warnings, gaps, toolCount } = result[adapter];
        const name = `mcp:${adapter}`;
        return [
          ...problems.map((problem) => fail(name, `${server}: ${problem}`)),
          ...warnings.map((warning) => warn(name, `${server}: ${warning}`)),
          ...(problems.length === 0
            ? [pass(name, `${server}: ${warnings.length === 0 ? `${toolCount} required tool(s) available, their arguments match` : "every tool this configuration cannot do without is available"}`)]
            : []),
          ...(gaps.length > 0
            ? [warn(name, `${server}: only the first page of ${gaps.join(", ")} can be read, longer lists end with an error`)]
            : [])
        ];
      })
    ];
  } catch (error) {
    const reason = describeError(error);
    const isExplained = error instanceof McpUnavailableError && error.code === "MCP_SIGN_IN_REQUIRED";
    return [...notes, ...all(fail, isExplained ? `${server}: ${reason}` : `${server}: ${reason}. If nobody has signed in yet, ${describeSignIn(definition)}`)];
  }
}

async function checkServer({ adapter, server, requiredTools }, { registry, bridgeEnvNames, processEnv, listTools }) {
  const name = `mcp:${adapter}`;
  const definition = server ? resolveServerDefinition(registry, server) : null;
  if (!definition) {
    return fail(name, server ? describeUnknownServer(registry, server) : "no server configured");
  }

  const hidden = findHiddenVariables(definition, bridgeEnvNames);
  if (hidden.length > 0) {
    return fail(name, `${server}: add ${hidden.join(", ")} to mcpBridge.envPassthrough, the bridge cannot see it`);
  }

  try {
    const tools = new Set(await listTools(definition, { processEnv }));
    const missing = requiredTools.filter((tool) => !tools.has(tool));
    return missing.length > 0
      ? fail(name, `${server} is reachable but does not expose: ${missing.join(", ")}`)
      : pass(name, `${server}: ${requiredTools.length} required tool(s) available`);
  } catch (error) {
    return fail(name, `${server} is not reachable: ${describeError(error)}`);
  }
}

/** Adapters that name the same server are checked over one connection, which needs one sign-in. */
function groupAtlassianAdapters(config) {
  const groups = new Map();
  for (const adapter of atlassianAdapters.filter((name) => config.adapters?.[name]?.kind === "mcp")) {
    const server = `${config.adapters[adapter].mcp?.server ?? ""}`.trim();
    const key = normalizeServerAlias(server);
    groups.set(key, { server, adapters: [...(groups.get(key)?.adapters ?? []), adapter] });
  }
  return [...groups.values()];
}

export async function checkMcpServers(
  config,
  { cwd, processEnv = process.env, listTools = listServerTools, inspectAtlassian = inspectAtlassianServer } = {}
) {
  const servers = listConfiguredServers(config);
  const atlassian = groupAtlassianAdapters(config);
  if (servers.length + atlassian.length === 0) {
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
  const forbidden = findForbiddenActions(describeUnattendedRun(config)).map(({ adapter, problem }) => fail(`mcp:${adapter}`, problem));
  const context = { config, registry, bridgeEnvNames, processEnv, listTools, inspectAtlassian };
  const results = await Promise.all([
    ...atlassian.map((group) => checkAtlassian(group, context)),
    ...servers.map((server) => checkServer(server, context))
  ]);
  return [...forbidden, ...results.flat()];
}
