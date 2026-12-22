import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const defaultStartupTimeoutMs = 20000;
const defaultToolTimeoutMs = 60000;
const sessionCloseTimeoutMs = 2000;

export class McpToolError extends Error {
  constructor(code, message, { toolName = "", details } = {}) {
    super(message);
    this.name = "McpToolError";
    this.code = code;
    this.toolName = toolName;
    this.details = details;
  }
}

function extractToolTexts(result) {
  return (result?.content ?? [])
    .filter((item) => item?.type === "text" && typeof item.text === "string")
    .map((item) => item.text.trim())
    .filter(Boolean);
}

function tryParseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function unwrapToolResult(result) {
  const texts = extractToolTexts(result);
  const parsed = texts.map((text) => tryParseJson(text)).find(Boolean) ?? null;

  return {
    data: result?.structuredContent ?? parsed ?? null,
    texts,
    raw: result
  };
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// The local servers use three envelopes: {error: {code, message}} in structuredContent or in a
// text block, {success: false, error: "message", status} in a text block, and plain text.
export function buildToolError(toolName, result) {
  const texts = extractToolTexts(result);
  const envelopes = [result?.structuredContent, ...texts.map((text) => tryParseJson(text))].filter(isObject);
  const structured = envelopes.find((envelope) => isObject(envelope.error))?.error;
  if (structured) {
    return new McpToolError(
      `${structured.code ?? ""}`.trim() || "tool_error",
      `${structured.message ?? ""}`.trim() || `${toolName} failed`,
      { toolName, details: structured.details }
    );
  }

  const flat = envelopes.find((envelope) => typeof envelope.error === "string" && envelope.error.trim());
  if (flat) {
    return new McpToolError(flat.status ? `http_${flat.status}` : "tool_error", flat.error.trim(), { toolName });
  }

  return new McpToolError("tool_error", texts.join("\n") || `${toolName} failed without a message`, { toolName });
}

export function assertToolSuccess(toolName, result) {
  if (result?.isError || result?.structuredContent?.ok === false) {
    throw buildToolError(toolName, result);
  }

  return result;
}

function resolveBearerHeaders(serverDefinition, processEnv) {
  const variableName = `${serverDefinition.bearer_token_env_var ?? ""}`.trim();
  if (!variableName) {
    return {};
  }

  const token = `${processEnv[variableName] ?? ""}`.trim();
  if (!token) {
    throw new Error(
      `MCP server requires the bearer token variable ${variableName}, which is not set for the bridge; set it and list it in mcpBridge.envPassthrough`
    );
  }

  return { Authorization: `Bearer ${token}` };
}

export function createTransport(serverDefinition, { processEnv = process.env } = {}) {
  if (serverDefinition.url) {
    const url = new URL(serverDefinition.url);
    if (!["http:", "https:"].includes(url.protocol)) {
      throw new Error(`Unsupported MCP server url protocol: ${url.protocol}`);
    }

    return new StreamableHTTPClientTransport(url, {
      requestInit: { headers: resolveBearerHeaders(serverDefinition, processEnv) }
    });
  }

  if (!serverDefinition.command) {
    throw new Error("MCP server registry entry requires either url or command");
  }

  return new StdioClientTransport({
    command: serverDefinition.command,
    args: serverDefinition.args ?? [],
    cwd: serverDefinition.cwd,
    env: serverDefinition.env,
    stderr: "pipe"
  });
}

function secondsToMs(value, fallback) {
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : fallback;
}

function withTimeout(promise, timeoutMs, message) {
  let handle;
  const timeout = new Promise((_resolve, reject) => {
    handle = setTimeout(() => reject(new Error(message)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(handle));
}

async function closeTransport(transport) {
  // Streamable HTTP servers keep a bounded number of sessions: end ours explicitly.
  if (transport.sessionId && transport.terminateSession) {
    await withTimeout(transport.terminateSession(), sessionCloseTimeoutMs, "session close timed out").catch(() => {});
  }

  await transport.close().catch(() => {});
}

/**
 * A connection opened on the first tool call and shared by the calls of one bridge request.
 * callTool() throws McpToolError when the tool reports a failure. The owner must close().
 */
export function createToolSession(serverDefinition, options = {}) {
  const startupTimeoutMs = secondsToMs(serverDefinition.startup_timeout_sec, defaultStartupTimeoutMs);
  const toolTimeoutMs = secondsToMs(serverDefinition.tool_timeout_sec, defaultToolTimeoutMs);
  let transport = null;
  let connection = null;

  async function connect() {
    transport = createTransport(serverDefinition, options);
    const client = new Client({ name: "exodia-mcp-bridge", version: "0.1.0" });
    await withTimeout(
      client.connect(transport, { timeout: startupTimeoutMs }),
      startupTimeoutMs,
      `MCP server connection timed out after ${startupTimeoutMs}ms`
    );
    return client;
  }

  return {
    async callTool(toolName, args = {}) {
      connection ??= connect();
      const client = await connection;
      const result = await client.callTool({ name: toolName, arguments: args }, undefined, {
        timeout: toolTimeoutMs
      });
      return assertToolSuccess(toolName, result);
    },
    async close() {
      if (transport) {
        await closeTransport(transport);
      }
    }
  };
}
