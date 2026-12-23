// Minimal MCP server for tests. Usage: fake-mcp-server.mjs <stdio|http> <tool,tool,...> [bearer]
// Tools are listed one per page; in http mode the port is printed on the first stdout line.
import { createServer } from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const [mode, toolNames, bearer] = process.argv.slice(2);
const names = toolNames.split(",").filter(Boolean);

function buildServer() {
  const server = new Server({ name: "fake", version: "1.0.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async ({ params }) => {
    const index = Number(params?.cursor ?? 0);
    return {
      tools: names.slice(index, index + 1).map((name) => ({ name, inputSchema: { type: "object" } })),
      ...(index + 1 < names.length ? { nextCursor: `${index + 1}` } : {})
    };
  });
  return server;
}

if (mode === "stdio") {
  await buildServer().connect(new StdioServerTransport());
} else {
  const http = createServer(async (request, response) => {
    if (bearer && request.headers.authorization !== `Bearer ${bearer}`) {
      response.writeHead(401).end();
      return;
    }
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await buildServer().connect(transport);
    await transport.handleRequest(request, response);
  });
  http.listen(0, "127.0.0.1", () => console.log(http.address().port));
}
