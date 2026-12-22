import test from "node:test";
import assert from "node:assert/strict";

import {
  McpToolError,
  parseServerRegistryToml,
  resolveServerDefinition,
  unwrapToolResult
} from "../src/mcp/bridge-core.js";
import { assertToolSuccess, createTransport } from "../src/mcp/tool-call.js";

test("parseServerRegistryToml reads url, command, args and env from a codex-style registry", () => {
  const registry = parseServerRegistryToml(`
[mcp_servers.llm-memory]
url = "http://127.0.0.1:8767/mcp" # local server
bearer_token_env_var = "LLM_MEMORY_API_TOKEN"

[mcp_servers.local-tool]
command = "npx"
args = ["-y", "mcp-remote", "http://127.0.0.1:8765/mcp#fragment"]

[mcp_servers.local-tool.env]
LOG_LEVEL = "warn"

[mcp_servers.atlassian-rovo-mcp]
command = "npx"
args = ["-y", "mcp-remote@latest", "https://mcp.atlassian.com/v2/mcp"]
startup_timeout_sec = 25.0
`);

  assert.deepEqual(registry["llm-memory"], {
    url: "http://127.0.0.1:8767/mcp",
    bearer_token_env_var: "LLM_MEMORY_API_TOKEN"
  });
  assert.deepEqual(registry["local-tool"], {
    command: "npx",
    args: ["-y", "mcp-remote", "http://127.0.0.1:8765/mcp#fragment"],
    env: { LOG_LEVEL: "warn" }
  });
  assert.equal(registry["atlassian-rovo-mcp"].startup_timeout_sec, 25);
});

test("resolveServerDefinition accepts underscore and hyphen aliases", () => {
  const registry = {
    "llm-memory": {
      command: "npx",
      args: []
    }
  };

  assert.equal(resolveServerDefinition(registry, "llm-memory")?.command, "npx");
  assert.equal(resolveServerDefinition(registry, "llm_memory")?.command, "npx");
});

test("unwrapToolResult parses JSON text payloads emitted by MCP tools", () => {
  const result = unwrapToolResult({
    content: [
      {
        type: "text",
        text: "{\"issues\":[{\"key\":\"GEN-1\"}]}"
      }
    ]
  });

  assert.deepEqual(result.data, {
    issues: [{ key: "GEN-1" }]
  });
});

test("assertToolSuccess turns every error envelope used by the servers into McpToolError", () => {
  const text = (value) => ({ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) });
  const cases = [
    [{ isError: true, structuredContent: { ok: false, error: { code: "secret_rejected", message: "refused" } } }, "secret_rejected", "refused"],
    [{ structuredContent: { ok: false, error: { code: "conflict", message: "taken" } } }, "conflict", "taken"],
    [{ isError: true, content: [text("Query blocked."), text({ error: { code: "POLICY", message: "write refused" } })] }, "POLICY", "write refused"],
    [{ isError: true, content: [text({ success: false, error: "Not found", status: 404 })] }, "http_404", "Not found"],
    [{ isError: true, content: [text("MCP error: bad input")] }, "tool_error", "MCP error: bad input"],
    [{ isError: true, content: [] }, "tool_error", "some_tool failed without a message"]
  ];
  for (const [result, code, message] of cases) {
    assert.throws(
      () => assertToolSuccess("some_tool", result),
      (error) => error instanceof McpToolError && error.code === code && error.message === message
    );
  }

  const success = { structuredContent: { ok: true } };
  assert.equal(assertToolSuccess("some_tool", success), success);
});

test("a configured bearer token that is not available fails instead of connecting without it", () => {
  const definition = { url: "http://127.0.0.1:8767/mcp", bearer_token_env_var: "EXODIA_TEST_TOKEN" };
  assert.throws(() => createTransport(definition, { processEnv: {} }), /EXODIA_TEST_TOKEN.*envPassthrough/);
  assert.throws(() => createTransport({ url: "file:///tmp/server" }), /Unsupported MCP server url protocol/);
  assert.throws(() => createTransport({}), /requires either url or command/);
});
