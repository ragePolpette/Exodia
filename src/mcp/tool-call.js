import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ListToolsResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { callVariable, closeProcessTree } from "../process/process-tree.js";

const defaultStartupTimeoutMs = 20000;
const defaultToolTimeoutMs = 60000;
const sessionCloseTimeoutMs = 2000;
const maxToolPages = 100;
const maxKeptOutput = 20000;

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

const credentialKeys = ["bearer_token_env_var", "basic_user_env_var", "basic_token_env_var"];

/** Names of the variables that hold the credentials of a registry entry. */
export function listCredentialVariables(serverDefinition = {}) {
  return credentialKeys.map((key) => `${serverDefinition[key] ?? ""}`.trim()).filter(Boolean);
}

function readCredential(serverDefinition, key, label, processEnv) {
  const variableName = `${serverDefinition[key] ?? ""}`.trim();
  const value = `${processEnv[variableName] ?? ""}`.trim();
  if (!value) {
    throw new Error(
      `MCP server requires the ${label} variable ${variableName || `named by ${key}`}, which is not set for the bridge; set it and list it in mcpBridge.envPassthrough`
    );
  }
  return value;
}

function resolveAuthorizationHeaders(serverDefinition, url, processEnv) {
  const basic = serverDefinition.basic_user_env_var || serverDefinition.basic_token_env_var;
  if (!basic) {
    return serverDefinition.bearer_token_env_var
      ? { Authorization: `Bearer ${readCredential(serverDefinition, "bearer_token_env_var", "bearer token", processEnv)}` }
      : {};
  }

  if (serverDefinition.bearer_token_env_var) {
    throw new Error("MCP server registry entry names both a bearer token and basic credentials: keep one");
  }
  if (url.protocol !== "https:" && !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) {
    throw new Error("MCP server registry entry would send basic credentials without encryption: use an https url");
  }
  const user = readCredential(serverDefinition, "basic_user_env_var", "user name", processEnv);
  const token = readCredential(serverDefinition, "basic_token_env_var", "token", processEnv);
  return { Authorization: `Basic ${Buffer.from(`${user}:${token}`, "utf8").toString("base64")}` };
}

/** Whoever closes the transport, the SDK after a failed start included, leaves no process behind. */
function endWithItsProcesses(transport, marker) {
  const start = transport.start.bind(transport);
  const close = transport.close.bind(transport);
  let closing = null;
  transport.start = async () => {
    const startedAt = Date.now();
    const started = start();
    const { pid } = transport;
    transport.close = () => {
      closing ??= pid ? closeProcessTree(pid, close, { startedAt, marker }) : close();
      return closing;
    };
    await started;
  };
  return transport;
}

export function createTransport(serverDefinition, { processEnv = process.env } = {}) {
  if (serverDefinition.url) {
    const url = new URL(serverDefinition.url);
    if (!["http:", "https:"].includes(url.protocol)) {
      throw new Error(`Unsupported MCP server url protocol: ${url.protocol}`);
    }

    return new StreamableHTTPClientTransport(url, {
      requestInit: { headers: resolveAuthorizationHeaders(serverDefinition, url, processEnv) }
    });
  }

  if (!serverDefinition.command) {
    throw new Error("MCP server registry entry requires either url or command");
  }

  const callId = randomUUID();
  return endWithItsProcesses(
    new StdioClientTransport({
      command: serverDefinition.command,
      args: serverDefinition.args ?? [],
      cwd: serverDefinition.cwd,
      env: { ...serverDefinition.env, [callVariable]: callId },
      stderr: "pipe"
    }),
    `${callVariable}=${callId}`
  );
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

function delay(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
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
 *
 * `watchOutput` sees what a local server writes to its error output; the error it returns ends
 * every pending request at once.
 */
export function createToolSession(serverDefinition, { watchOutput = null, ...options } = {}) {
  const startupTimeoutMs = secondsToMs(serverDefinition.startup_timeout_sec, defaultStartupTimeoutMs);
  const toolTimeoutMs = secondsToMs(serverDefinition.tool_timeout_sec, defaultToolTimeoutMs);
  let transport = null;
  let connection = null;
  let giveUp = () => {};
  const givenUp = new Promise((_resolve, reject) => {
    giveUp = reject;
  });
  givenUp.catch(() => {});

  function watch(stream) {
    let output = "";
    stream?.on("data", (chunk) => {
      output = `${output}${chunk}`.slice(-maxKeptOutput);
      const error = watchOutput(output);
      if (error) {
        giveUp(error);
      }
    });
  }

  async function connect() {
    transport = createTransport(serverDefinition, options);
    if (watchOutput) {
      watch(transport.stderr);
    }
    const client = new Client({ name: "exodia-mcp-bridge", version: "0.1.0" });
    await withTimeout(
      client.connect(transport, { timeout: startupTimeoutMs }),
      startupTimeoutMs,
      `MCP server connection timed out after ${startupTimeoutMs}ms`
    );
    return client;
  }

  async function getClient() {
    connection ??= connect();
    // A process that asks for a sign-in ends right after saying so: let what it said win.
    return Promise.race([givenUp, connection.catch((error) => delay(watchOutput ? 50 : 0).then(() => { throw error; }))]);
  }

  const listed = { tools: new Map(), cursor: undefined, complete: false };

  return {
    async callTool(toolName, args = {}) {
      const client = await getClient();
      const result = await Promise.race([
        givenUp,
        client.callTool({ name: toolName, arguments: args }, undefined, { timeout: toolTimeoutMs })
      ]);
      return assertToolSuccess(toolName, result);
    },
    /** The tools the server declares, by name. Reads page after page until `names` are all there. */
    async findTools(names) {
      const client = await getClient();
      for (let page = 0; !listed.complete && !names.every((name) => listed.tools.has(name)); page += 1) {
        const { cursor } = listed;
        if (page >= maxToolPages) {
          throw new Error(`the list of tools has more than ${maxToolPages} pages`);
        }
        const result = await Promise.race([
          givenUp,
          client.request({ method: "tools/list", params: cursor ? { cursor } : {} }, ListToolsResultSchema, {
            timeout: startupTimeoutMs
          })
        ]);
        result.tools.forEach((tool) => listed.tools.set(tool.name, tool));
        listed.cursor = result.nextCursor;
        listed.complete = !result.nextCursor || result.nextCursor === cursor;
      }
      return listed.tools;
    },
    async close() {
      if (transport) {
        await closeTransport(transport);
      }
    }
  };
}
