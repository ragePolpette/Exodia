import { randomUUID } from "node:crypto";
import { createServer } from "node:http";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

/** Result envelopes copied from the real local servers. */
export const envelopes = {
  memory: (data) => ({
    content: [{ type: "text", text: JSON.stringify({ ok: true, ...data }) }],
    structuredContent: { ok: true, ...data }
  }),
  memoryError: (code, message) => {
    const payload = { ok: false, error: { code, message, details: {} } };
    return { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload, isError: true };
  },
  json: (data) => ({ content: [{ type: "text", text: JSON.stringify(data, null, 2) }] }),
  jsonError: (message, status) => ({
    content: [{ type: "text", text: JSON.stringify({ success: false, error: message, status }) }],
    isError: true
  }),
  structured: (data) => ({ content: [{ type: "text", text: "done" }], structuredContent: data }),
  sqlError: (code, message) => ({
    content: [
      { type: "text", text: message },
      { type: "text", text: JSON.stringify({ error: { code, message, details: {} } }) }
    ],
    isError: true
  })
};

/**
 * Streamable HTTP MCP server on a random loopback port. `tools` maps a tool name to a function
 * (args) => tool result; calls, authorization headers and closed sessions are recorded.
 * `schemas` gives tools an input schema, `toolsPerPage` lists them in pages, `requiredHeader` is a
 * complete authorization header.
 */
export async function startFakeMcpServer(
  tools,
  { requiredToken = "", requiredHeader = requiredToken && `Bearer ${requiredToken}`, schemas = {}, toolsPerPage = 1000, refusal = "" } = {}
) {
  const calls = [];
  const sessions = new Map();
  const state = { opened: 0, closed: 0 };
  const listed = { pages: 0 };
  const authorizations = new Set();

  async function openSession() {
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (sessionId) => {
        state.opened += 1;
        sessions.set(sessionId, transport);
      },
      onsessionclosed: (sessionId) => {
        state.closed += 1;
        sessions.delete(sessionId);
      }
    });
    const server = new Server({ name: "fake-mcp", version: "1.0.0" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async ({ params }) => {
      const start = Number(params?.cursor ?? 0);
      const names = Object.keys(tools);
      listed.pages += 1;
      return {
        tools: names
          .slice(start, start + toolsPerPage)
          .map((name) => ({ name, inputSchema: schemas[name] ?? { type: "object" } })),
        ...(start + toolsPerPage < names.length ? { nextCursor: `${start + toolsPerPage}` } : {})
      };
    });
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      calls.push({ name: params.name, args: params.arguments });
      const tool = tools[params.name];
      return tool ? tool(params.arguments) : envelopes.memoryError("unknown_tool", `unknown tool ${params.name}`);
    });
    await server.connect(transport);
    return transport;
  }

  const httpServer = createServer((request, response) => {
    authorizations.add(request.headers.authorization ?? "");
    if (requiredHeader && request.headers.authorization !== requiredHeader) {
      // A careless server repeats what it was sent.
      response.writeHead(401).end(refusal && `${refusal} ${request.headers.authorization}`);
      return;
    }

    const sessionId = request.headers["mcp-session-id"];
    Promise.resolve(sessionId ? sessions.get(sessionId) : openSession())
      .then((transport) => (transport ? transport.handleRequest(request, response) : response.writeHead(404).end()))
      .catch((error) => response.writeHead(500).end(error.message));
  });
  await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));

  return {
    url: `http://127.0.0.1:${httpServer.address().port}/mcp`,
    calls,
    state,
    listed,
    authorizations,
    async close() {
      await Promise.all([...sessions.values()].map((transport) => transport.close()));
      httpServer.closeAllConnections();
      await new Promise((resolve) => httpServer.close(resolve));
    }
  };
}
