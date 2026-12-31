import { readFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { buildRuntimeProcessEnv } from "../agent-runtime/runtime-process-policy.js";
import { createRunCancelledError } from "../agent-runtime/runtime-usage-ledger.js";
import { createBridgeEnv } from "../security/bridge-credentials.js";
import { terminateProcessTree } from "../process/process-tree.js";
import { normalizeServerAlias } from "./server-registry.js";
import { isServerUnavailable } from "./service-outage.js";

/** Compares the tools a server lists with the ones Exodia calls. It calls none, so no policy applies. */
export const checkToolsAction = "checkTools";

const transientCodes = ["MCP_BRIDGE_TIMEOUT", "MCP_BRIDGE_FAILED", "MCP_SERVER_UNAVAILABLE"];

export const defaultRetryableActions = Object.freeze([
  "searchTicketsByJql",
  "searchTicketsByFilter",
  "listTicketComments",
  "listThreadReplies",
  "findOpenPullRequest",
  "findClosedPullRequests",
  "getPullRequest",
  "listPullRequestComments",
  "listPullRequestStatuses",
  "getPullRequestFailureOutput",
  "recall",
  "digest",
  "forFiles",
  "runDiagnosticQuery"
]);

function createClientError(code, message, cause) {
  const error = new Error(`[${code}] ${message}`);
  error.code = code;
  error.cause = cause;
  return error;
}

// The tool answered and refused: retrying or treating the server as unreachable would be wrong.
function createToolError(request, { code = "", message = "" }) {
  const error = createClientError(
    "MCP_TOOL_ERROR",
    `${request.server}.${request.action} failed: ${message || code || "unknown error"}`
  );
  error.toolCode = code || "tool_error";
  return error;
}

function createBridgeError(request, exitCode, bridgeError, output) {
  if (bridgeError?.type === "tool") {
    return createToolError(request, bridgeError);
  }
  if (bridgeError?.type === "unavailable" && isServerUnavailable(bridgeError)) {
    return createClientError(bridgeError.code, bridgeError.message);
  }

  const error = createClientError("MCP_BRIDGE_FAILED", `MCP bridge failed (${exitCode}): ${bridgeError?.message ?? output}`);
  // What went wrong in the worktree, for example GIT_REMOTE_FAILED.
  error.bridgeCode = bridgeError?.code ?? "";
  return error;
}

function parseBridgeError(stderr) {
  const line = stderr.trim().split(/\r?\n/).at(-1) ?? "";
  try {
    const parsed = JSON.parse(line)?.error;
    return typeof parsed?.message === "string" ? parsed : null;
  } catch {
    return null;
  }
}

function delay(timeout) {
  return new Promise((resolve) => {
    setTimeout(resolve, timeout);
  });
}

/**
 * The actions a server is limited to; an empty list allows them all. llm_memory and llm-memory name
 * the same server, so an allowlist written either way applies.
 */
export function listAllowedActions(allowedActionsByServer, server) {
  const alias = normalizeServerAlias(server);
  return Object.entries(allowedActionsByServer ?? {})
    .filter(([name]) => normalizeServerAlias(name) === alias)
    .flatMap(([, actions]) => (Array.isArray(actions) ? actions : []));
}

function assertActionAllowed(allowedActionsByServer, server, action) {
  if (action === checkToolsAction) {
    return;
  }
  const allowed = listAllowedActions(allowedActionsByServer, server);
  if (allowed.length > 0 && !allowed.includes(action)) {
    throw createClientError(
      "MCP_ACTION_NOT_ALLOWED",
      `MCP action ${server}.${action} is not allowed by bridge policy: add it to mcpBridge.allowedActionsByServer.${server}`
    );
  }
}

class FixtureMcpClient {
  constructor({ fixtures = {}, fixtureFile = "", allowedActionsByServer = {} } = {}) {
    this.fixtures = fixtures;
    this.fixtureFile = fixtureFile;
    this.allowedActionsByServer = allowedActionsByServer;
    this.cache = null;
  }

  assertAllowed(server, action) {
    assertActionAllowed(this.allowedActionsByServer, server, action);
  }

  async loadFixtures() {
    if (this.cache) {
      return this.cache;
    }

    if (this.fixtureFile) {
      const raw = await readFile(this.fixtureFile, "utf8");
      this.cache = JSON.parse(raw);
      return this.cache;
    }

    this.cache = this.fixtures;
    return this.cache;
  }

  async request({ server, action, payload }) {
    this.assertAllowed(server, action);
    const fixtures = await this.loadFixtures();
    const baseKey = `${server}.${action}`;
    const phaseKey = payload?.phase ? `${baseKey}.${payload.phase}` : null;
    const key = phaseKey && phaseKey in fixtures ? phaseKey : baseKey;
    if (!(key in fixtures)) {
      throw createClientError("MCP_FIXTURE_MISSING", `Missing MCP fixture response for ${key}`);
    }

    const response = fixtures[key];
    if (response?.isError) {
      throw createToolError({ server, action }, response.error ?? {});
    }

    return response;
  }
}

class ExternalCommandMcpClient {
  constructor({
    command = "",
    args = [],
    allowedActionsByServer = {},
    timeoutMs = 30000,
    retries = 0,
    retryDelayMs = 250,
    retryableActions = defaultRetryableActions,
    envPassthrough = [],
    env = {},
    processEnv = process.env,
    abortSignal = null
  } = {}) {
    this.abortSignal = abortSignal;
    this.command = command;
    this.args = args;
    this.allowedActionsByServer = allowedActionsByServer;
    this.timeoutMs = timeoutMs;
    this.retries = retries;
    this.retryDelayMs = retryDelayMs;
    this.retryableActions = new Set(Array.isArray(retryableActions) ? retryableActions : defaultRetryableActions);
    this.env = buildRuntimeProcessEnv({
      providerConfig: { envPassthrough, env },
      processEnv: createBridgeEnv(processEnv)
    });
  }

  isRetryable(action) {
    return action === checkToolsAction || this.retryableActions.has(action);
  }

  assertAllowed(server, action) {
    assertActionAllowed(this.allowedActionsByServer, server, action);
  }

  async request(request) {
    if (!this.command) {
      throw createClientError("MCP_BRIDGE_NOT_CONFIGURED", "MCP external command bridge is not configured");
    }

    this.assertAllowed(request.server, request.action);
    if (this.isRetryable(request.action) && this.abortSignal?.aborted) {
      throw createRunCancelledError();
    }

    let lastError = null;
    const maxRetries = this.isRetryable(request.action) ? this.retries : 0;
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      try {
        return await this.executeRequest(request);
      } catch (error) {
        lastError = error;
        if (attempt >= maxRetries || !transientCodes.includes(error.code)) {
          throw error;
        }

        await delay(this.retryDelayMs);
      }
    }

    throw lastError;
  }

  /** When Exodia stops, reads are cut short; a write (push, pull request, release) always finishes. */
  async executeRequest(request) {
    const abortSignal = this.isRetryable(request.action) ? this.abortSignal : null;
    return new Promise((resolve, reject) => {
      const child = spawn(this.command, this.args, {
        env: this.env,
        // Outside the terminal's process group, so that Ctrl+C does not cut a write in half.
        detached: process.platform !== "win32" && !this.isRetryable(request.action),
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"]
      });

      let stdout = "";
      let stderr = "";
      const stop = () => {
        clearTimeout(timeoutHandle);
        terminateProcessTree(child);
        reject(createRunCancelledError());
      };
      const settle = () => {
        clearTimeout(timeoutHandle);
        abortSignal?.removeEventListener("abort", stop);
      };
      abortSignal?.addEventListener("abort", stop, { once: true });
      const timeoutHandle = setTimeout(() => {
        settle();
        terminateProcessTree(child);
        reject(
          createClientError(
            "MCP_BRIDGE_TIMEOUT",
            `MCP bridge timed out after ${this.timeoutMs}ms for ${request.server}.${request.action}`
          )
        );
      }, this.timeoutMs);

      child.stdout.on("data", (chunk) => {
        stdout += chunk.toString();
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk.toString();
      });
      child.on("error", (error) => {
        settle();
        reject(createClientError("MCP_BRIDGE_FAILED", error.message, error));
      });
      child.on("close", (code) => {
        settle();
        if (code !== 0) {
          reject(createBridgeError(request, code, parseBridgeError(stderr), stderr || stdout));
          return;
        }

        try {
          resolve(JSON.parse(stdout));
        } catch (error) {
          reject(createClientError("MCP_BRIDGE_INVALID_RESPONSE", error.message, error));
        }
      });

      child.stdin.write(JSON.stringify({ ...request, timeoutMs: this.timeoutMs }));
      child.stdin.end();
    });
  }
}

export function createMcpClient(config = {}) {
  if (config.mode === "fixture") {
    return new FixtureMcpClient(config);
  }

  if (config.mode === "external") {
    return new ExternalCommandMcpClient(config);
  }

  throw createClientError("MCP_BRIDGE_MODE_UNSUPPORTED", `Unsupported MCP bridge mode: ${config.mode}`);
}
