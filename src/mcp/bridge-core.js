import { readFile } from "node:fs/promises";

import { withholdFromGit } from "../process/run-git.js";
import { handleBitbucketRequest } from "./servers/bitbucket.js";
import { handleGenericRequest } from "./servers/generic.js";
import { handleJiraRequest } from "./servers/jira.js";
import { handleMemoryRequest } from "./servers/llm-memory.js";
import { handleSqlDbRequest } from "./servers/sql-db.js";
import { normalizeServerAlias, parseServerRegistryToml, resolveServerDefinition } from "./server-registry.js";
import { createToolSession } from "./tool-call.js";

export { parsePorcelainZ } from "../process/run-git.js";
export { parseServerRegistryToml, resolveServerDefinition } from "./server-registry.js";
export { McpToolError, unwrapToolResult } from "./tool-call.js";

const handlersByServer = {
  "atlassian-rovo-mcp": handleJiraRequest,
  "llm-memory": handleMemoryRequest,
  "llm-bitbucket-mcp": handleBitbucketRequest,
  "llm-sql-db-mcp": handleSqlDbRequest
};

export async function handleBridgeRequest({ registryFile, request, processEnv = process.env }) {
  const registry = parseServerRegistryToml(await readFile(registryFile, "utf8"));
  const serverDefinition = resolveServerDefinition(registry, request.server);
  if (!serverDefinition) {
    throw new Error(`Unknown MCP server in bridge registry: ${request.server}`);
  }

  withholdFromGit(Object.values(registry).map((definition) => definition.bearer_token_env_var));
  const handler = handlersByServer[normalizeServerAlias(request.server)] ?? handleGenericRequest;
  const session = createToolSession(serverDefinition, { processEnv });
  try {
    return await handler({
      action: request.action,
      payload: request.payload ?? {},
      callTool: session.callTool
    });
  } finally {
    await session.close();
  }
}
