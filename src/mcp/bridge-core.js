import { readFile } from "node:fs/promises";

import { withholdFromGit } from "../process/run-git.js";
import { createAtlassianSession, handleAtlassianRequest } from "./servers/atlassian.js";
import { atlassianServerName } from "./servers/atlassian-contract.js";
import { isAtlassianDefinition } from "./servers/atlassian-sign-in.js";
import { handleGenericRequest } from "./servers/generic.js";
import { handleMemoryRequest } from "./servers/llm-memory.js";
import { handleSqlDbRequest } from "./servers/sql-db.js";
import { describeUnknownServer, normalizeServerAlias, parseServerRegistryToml, resolveServerDefinition } from "./server-registry.js";
import { createToolSession, listCredentialVariables } from "./tool-call.js";

export { parsePorcelainZ } from "../process/run-git.js";
export { parseServerRegistryToml, resolveServerDefinition } from "./server-registry.js";
export { McpToolError, unwrapToolResult } from "./tool-call.js";

const handlersByServer = {
  "llm-memory": handleMemoryRequest,
  "llm-sql-db-mcp": handleSqlDbRequest
};

export async function handleBridgeRequest({ registryFile, request, processEnv = process.env }) {
  const registry = parseServerRegistryToml(await readFile(registryFile, "utf8"));
  const serverDefinition = resolveServerDefinition(registry, request.server);
  if (!serverDefinition) {
    throw new Error(describeUnknownServer(registry, request.server));
  }

  withholdFromGit(Object.values(registry).flatMap(listCredentialVariables));
  const { action, payload = {} } = request;
  const alias = normalizeServerAlias(request.server);
  // By address too: under another name it must not fall to the generic handler, which allows any tool.
  if (alias === atlassianServerName || isAtlassianDefinition(serverDefinition)) {
    const atlassian = createAtlassianSession(serverDefinition, { processEnv, timeoutMs: request.timeoutMs });
    try {
      return await handleAtlassianRequest({ action, payload, session: atlassian });
    } finally {
      await atlassian.close();
    }
  }

  if (action === "checkTools") {
    return { checked: 0 };
  }

  const handler = handlersByServer[alias] ?? handleGenericRequest;
  const session = createToolSession(serverDefinition, { processEnv });
  try {
    return await handler({ action, payload, callTool: session.callTool });
  } finally {
    await session.close();
  }
}
