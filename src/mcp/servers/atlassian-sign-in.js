import { listCredentialVariables, McpToolError } from "../tool-call.js";
import { McpUnavailableError } from "../service-outage.js";
import { describePermission } from "./atlassian-contract.js";

/** The first version Exodia was tried with. Version 0.1.38 opens a browser in spite of --device-code. */
export const testedMcpRemoteVersion = "0.19.0";
// As a package (npx), as a command of its own, or as the path of its script.
const mcpRemotePattern = /(?:^|[\\/])mcp-remote(?:@([^\\/]+))?(?:\.(?:cmd|exe|ps1))?(?=$|[\\/])/i;
const flowFlags = ["--device-code", "--client-credentials", "--no-oauth"];

// What mcp-remote writes when a person has to sign in, before it waits or gives up.
const signInRequests = [
  /Please authorize this client by visiting/i,
  /To authorize this client, visit/i,
  /does not offer the device grant/i
];
const refusedPattern = /\b401\b|unauthori[sz]ed|invalid[_ ]token|invalid_grant/i;
// The same in the text of a tool, where a bare 401 may be anything, e.g. part of a search.
const expiredPattern = /^\W*401\b|unauthori[sz]ed|\b(?:token|session|sign-in|credentials?)\b.{0,40}\bexpired|invalid[_ ]token|invalid_grant/i;
const forbiddenPattern = /^\W*(?:403\b|forbidden\b)/i;

function listParts({ url, command, args = [], env = {} }) {
  return [url, command, ...args, ...Object.values(env)].map((value) => `${value ?? ""}`);
}

/** Whatever its name in the registry, an entry that leads to Atlassian gets the Atlassian rules. */
export function isAtlassianDefinition(definition = {}) {
  return listParts(definition).some((value) => /\bmcp\.atlassian\.com\b/i.test(value));
}

/** The version of mcp-remote a registry entry starts: null when it does not use it, "" when it does not say which. */
export function findMcpRemoteVersion(definition = {}) {
  const matches = [definition.command, ...(definition.args ?? [])].map((value) => mcpRemotePattern.exec(`${value ?? ""}`)).filter(Boolean);
  if (matches.length === 0) {
    return null;
  }
  return matches.map(([, version]) => version ?? "").find((version) => /^\d+\.\d+\.\d+/.test(version)) ?? "";
}

export function compareVersions(left, right) {
  const [one, other] = [left, right].map((version) => version.split(/[.+-]/).slice(0, 3).map(Number));
  return one[0] - other[0] || one[1] - other[1] || one[2] - other[2];
}

/**
 * Runs mcp-remote so that it never opens a browser: with --device-code it still uses, and renews,
 * the sign-in a person made in a terminal, and gives up when there is none. A browser window
 * nobody asked for, once per cycle, would be the alternative.
 */
export function withoutBrowser(definition) {
  const args = definition.args ?? [];
  return findMcpRemoteVersion(definition) === null || flowFlags.some((flag) => args.includes(flag))
    ? definition
    : { ...definition, args: [...args, "--device-code"] };
}

/** Why a local program may open a browser in spite of withoutBrowser(), or an empty string. */
export function findBrowserRisk(definition) {
  const version = findMcpRemoteVersion(definition);
  const advice = `start it as npx -y mcp-remote@${testedMcpRemoteVersion}, as in config/codex.mcp.reference.toml`;
  if (definition.url) {
    return "";
  }
  if (version === null) {
    return isAtlassianDefinition(definition) ? `the entry signs in with a program Exodia does not know, which could open a browser; use mcp-remote instead: ${advice}` : "";
  }
  if (!version) {
    return `the entry does not say which version of mcp-remote it starts, and older ones open a browser; ${advice}`;
  }
  return compareVersions(version, testedMcpRemoteVersion) < 0 ? `mcp-remote ${version} may open a browser; ${advice}` : "";
}

export function assertNoBrowser(definition) {
  const risk = findBrowserRisk(definition);
  if (risk) {
    throw new McpUnavailableError("MCP_SIGN_IN_REQUIRED", `the Atlassian MCP server was not started: ${risk}`);
  }
}

export function describeSignIn(definition) {
  if (findMcpRemoteVersion(definition) !== null) {
    const command = [definition.command, ...definition.args.filter((value) => value !== "--device-code")]
      .map((part) => (/[\s?&]/.test(part) ? `"${part}"` : part))
      .join(" ");
    return `sign in once: run ${command} in a terminal, approve in the browser, stop it with Ctrl+C`;
  }
  const variables = listCredentialVariables(definition);
  return variables.length > 0
    ? `check the value of ${variables.join(" and ")}, and that your organization allows sign-in with API tokens`
    : "the registry entry names no credentials: see the two ways to sign in in config/codex.mcp.reference.toml";
}

function signInError(definition) {
  return new McpUnavailableError("MCP_SIGN_IN_REQUIRED", `not signed in to Atlassian; ${describeSignIn(definition)}`);
}

/**
 * Says which credential is missing before anything is sent. There is no other way to sign in to fall
 * back to: the registry entry decides, and a browser is never opened in its place.
 */
export function assertCredentials(definition, processEnv = process.env) {
  if (!definition.url) {
    return;
  }
  const valueOf = (name) => `${processEnv[name] ?? ""}`.trim();
  const names = listCredentialVariables(definition);
  const missing = names.filter((name) => !valueOf(name));
  const unresolved = names.filter((name) => valueOf(name).startsWith("vault://"));
  if (missing.length + unresolved.length > 0) {
    throw new McpUnavailableError(
      "MCP_SIGN_IN_REQUIRED",
      [
        "not signed in to Atlassian:",
        ...(missing.length > 0 ? [`${missing.join(" and ")} ${missing.length > 1 ? "are" : "is"} not set or empty.`] : []),
        ...(unresolved.length > 0 ? [`${unresolved.join(" and ")} still holds a vault reference instead of its value.`] : []),
        "When the dashboard starts Exodia, its vault reference provides the value;",
        "otherwise set the variable in the environment of Exodia. The name must be listed in mcpBridge.envPassthrough"
      ].join(" ")
    );
  }
}

/** Called with what the server process has written so far: no point in waiting for a sign-in nobody will do. */
export function createSignInWatch(definition) {
  return (text) => (signInRequests.some((pattern) => pattern.test(text)) ? signInError(definition) : null);
}

/**
 * A refused call: the sign-in is no longer valid, or the account may not do this. The server reports
 * either as an HTTP status or as the result of the tool. Returns null for any other error.
 */
export function explainRefusal(error, definition, toolName) {
  const isToolResult = error instanceof McpToolError;
  const status = isToolResult ? Number(/^http_(\d{3})$/.exec(error.code)?.[1]) : error?.code;
  const message = isToolResult ? error.message : "";
  if (status === 403 || forbiddenPattern.test(message)) {
    return new McpUnavailableError(
      "MCP_PERMISSION_DENIED",
      `Atlassian refused ${toolName} (403): the account has no permission for it. It needs ${describePermission(toolName)}, and access to the project or repository`
    );
  }
  return status === 401 || expiredPattern.test(message) ? signInError(definition) : null;
}

/** Turns a failed connection into the reason a person can act on. Tool errors pass through. */
export function explainConnectionError(error, definition) {
  if (error instanceof McpUnavailableError) {
    return error;
  }
  if (error?.code === 403) {
    return new McpUnavailableError(
      "MCP_PERMISSION_DENIED",
      "Atlassian refused the connection (403): the organization may not allow this way to sign in, or not from this network address"
    );
  }
  if (error?.code === 401 || refusedPattern.test(error?.message ?? "")) {
    return signInError(definition);
  }
  const cause = error?.cause?.code ? ` (${error.cause.code})` : "";
  return new McpUnavailableError(
    "MCP_SERVER_UNAVAILABLE",
    `the Atlassian MCP server is not available: ${error?.message ?? error}${cause}`
  );
}
