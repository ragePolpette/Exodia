import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const maxToolPages = 50;

function createTransport(definition, processEnv) {
  if (definition.url) {
    const tokenVariable = definition.bearer_token_env_var;
    const token = tokenVariable ? `${processEnv[tokenVariable] ?? ""}` : "";
    if (tokenVariable && !token) {
      throw new Error(`bearer token variable ${tokenVariable} is not set`);
    }
    return new StreamableHTTPClientTransport(new URL(definition.url), {
      requestInit: token ? { headers: { Authorization: `Bearer ${token}` } } : {}
    });
  }

  if (!definition.command) {
    throw new Error("registry entry has neither url nor command");
  }
  return new StdioClientTransport({
    command: definition.command,
    args: definition.args ?? [],
    cwd: definition.cwd,
    env: definition.env,
    stderr: "ignore"
  });
}

/** Names of the tools exposed by one registry entry (stdio or streamable HTTP). Always closes the connection. */
export async function listServerTools(definition, { processEnv = process.env, timeoutMs = 20000 } = {}) {
  const client = new Client({ name: "exodia-doctor", version: "0.1.0" });
  const transport = createTransport(definition, processEnv);
  let timeoutHandle;
  const timeout = new Promise((_resolve, reject) => {
    timeoutHandle = setTimeout(() => reject(new Error(`no answer within ${timeoutMs}ms`)), timeoutMs);
  });

  const listAll = async () => {
    await client.connect(transport);
    const names = [];
    let cursor;
    for (let page = 0; page < maxToolPages; page += 1) {
      const result = await client.listTools(cursor ? { cursor } : {});
      names.push(...result.tools.map((tool) => tool.name));
      cursor = result.nextCursor;
      if (!cursor) {
        break;
      }
    }
    return names;
  };

  try {
    const pending = listAll();
    // The race may already be lost when closing the transport rejects the pending request.
    pending.catch(() => {});
    return await Promise.race([pending, timeout]);
  } finally {
    clearTimeout(timeoutHandle);
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
  }
}
