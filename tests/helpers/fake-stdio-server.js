import { writeFileSync } from "node:fs";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";

if (process.env.FAKE_ENV_FILE) {
  writeFileSync(process.env.FAKE_ENV_FILE, JSON.stringify(process.env));
}

const server = new Server({ name: "fake-stdio", version: "1.0.0" }, { capabilities: { tools: {} } });
server.setRequestHandler(CallToolRequestSchema, async ({ params }) => ({
  content: [{ type: "text", text: JSON.stringify({ echo: params.arguments, marker: process.env.FAKE_MARKER ?? "" }) }],
  isError: params.name === "fail"
}));
await server.connect(new StdioServerTransport());
