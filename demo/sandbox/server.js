#!/usr/bin/env node
// Stdio MCP server that plays Jira, Bitbucket and llm-memory for the demo.
// Usage: server.js <tracker|forge|memory> <state directory> <bare repository>
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createForgeTools } from "./forge.js";
import { createMemoryTools } from "./memory.js";
import { SandboxStore } from "./store.js";
import { createTrackerTools } from "./tracker.js";

const [service, stateDirectory, originPath] = process.argv.slice(2);
const store = new SandboxStore(stateDirectory);
const tools = {
  tracker: () => createTrackerTools(store),
  forge: () => createForgeTools(store, { originPath }),
  memory: () => createMemoryTools(store)
}[service]();

function errorResult(error) {
  const payload =
    service === "memory"
      ? { ok: false, error: { code: error.code ?? "internal_error", message: error.message, details: {} } }
      : { success: false, error: error.message };
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    ...(service === "memory" ? { structuredContent: payload } : {}),
    isError: true
  };
}

/** As strict as the real servers: a wrong argument name must fail here too, not only in production. */
function assertArguments(name, { required = [], optional = [] }, args) {
  const missing = required.filter((key) => args[key] === undefined);
  const unknown = Object.keys(args).filter((key) => !required.includes(key) && !optional.includes(key));
  if (missing.length > 0 || unknown.length > 0) {
    throw Object.assign(
      new Error(`${name}: missing arguments [${missing.join(", ")}], unknown arguments [${unknown.join(", ")}]`),
      { code: "invalid_argument" }
    );
  }
}

const server = new Server({ name: `exodia-sandbox-${service}`, version: "1.0.0" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: Object.entries(tools).map(([name, { required = [], optional = [] }]) => ({
    name,
    inputSchema: {
      type: "object",
      properties: Object.fromEntries([...required, ...optional].map((key) => [key, {}])),
      required
    }
  }))
}));
server.setRequestHandler(CallToolRequestSchema, async ({ params: { name, arguments: args = {} } }) => {
  try {
    const tool = Object.hasOwn(tools, name) ? tools[name] : null;
    if (!tool) {
      throw new Error(`Unknown tool: ${name}`);
    }
    assertArguments(name, tool, args);
    return tool.run(args);
  } catch (error) {
    return errorResult(error);
  }
});
await server.connect(new StdioServerTransport());
