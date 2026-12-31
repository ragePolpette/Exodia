import { readFile } from "node:fs/promises";
import { parseServerRegistryToml, resolveRegistryFile, resolveServerDefinition } from "../mcp/server-registry.js";
import { isAtlassianDefinition } from "../mcp/servers/atlassian-sign-in.js";
import { listCredentialVariables } from "../mcp/tool-call.js";
import { takeBridgeCredentials } from "./bridge-credentials.js";

/**
 * The registry may name other variables than ATLASSIAN_EMAIL and ATLASSIAN_API_TOKEN: whatever they
 * are called, they are taken out of the environment before anything is started from it.
 */
export async function takeRegistryCredentials(config, { processEnv = process.env, cwd } = {}) {
  if (config.mcpBridge?.mode !== "external") {
    return;
  }
  let registry;
  try {
    registry = parseServerRegistryToml(await readFile(resolveRegistryFile(config, cwd), "utf8"));
  } catch {
    return; // The bridge and doctor say what is wrong with the file.
  }
  const servers = ["jira", "bitbucket"].map((adapter) => config.adapters?.[adapter]?.mcp?.server);
  const definitions = [
    ...servers.map((server) => resolveServerDefinition(registry, server)).filter(Boolean),
    ...Object.values(registry).filter(isAtlassianDefinition)
  ];
  takeBridgeCredentials(processEnv, definitions.flatMap(listCredentialVariables));
}
