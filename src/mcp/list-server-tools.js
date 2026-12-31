import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { createTransport } from "./tool-call.js";

const maxToolPages = 50;

/** Names of the tools exposed by one registry entry (stdio or streamable HTTP). Always closes the connection. */
export async function listServerTools(definition, { processEnv = process.env, timeoutMs = 20000 } = {}) {
  const client = new Client({ name: "exodia-doctor", version: "0.1.0" });
  const transport = createTransport(definition, { processEnv });
  // Nobody reads it, and a full pipe would stop the server.
  transport.stderr?.resume();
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
