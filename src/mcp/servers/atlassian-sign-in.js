import { listCredentialVariables } from "../tool-call.js";
import { McpUnavailableError } from "../unavailable.js";

export const testedMcpRemoteVersion = "0.19.0";
const mcpRemotePattern = /^mcp-remote(?:@(.+))?$/;
const flowFlags = ["--device-code", "--client-credentials", "--no-oauth"];

// What mcp-remote writes when a person has to sign in, before it waits or gives up.
const signInRequests = [
  /Please authorize this client by visiting/i,
  /To authorize this client, visit/i,
  /does not offer the device grant/i
];
const refusedPattern = /\b401\b|unauthori[sz]ed|invalid[_ ]token|invalid_grant/i;

function isAtlassianAddress(value) {
  try {
    return new URL(value).hostname === "mcp.atlassian.com";
  } catch {
    return false;
  }
}

/** Whatever its name in the registry, an entry that leads to Atlassian gets the Atlassian rules. */
export function isAtlassianDefinition(definition = {}) {
  return [definition.url, ...(definition.args ?? [])].some(isAtlassianAddress);
}

/** The version of mcp-remote a registry entry asks for: null when it does not use it, "" when unpinned. */
export function findMcpRemoteVersion(definition = {}) {
  const match = (definition.args ?? []).map((value) => mcpRemotePattern.exec(`${value}`)).find(Boolean);
  if (!match) {
    return null;
  }
  return /^\d+\.\d+\.\d+/.test(match[1] ?? "") ? match[1] : "";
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

/** Turns a failed connection into the reason a person can act on. Tool errors pass through. */
export function explainConnectionError(error, definition) {
  if (error instanceof McpUnavailableError) {
    return error;
  }
  if ([401, 403].includes(error?.code) || refusedPattern.test(error?.message ?? "")) {
    return signInError(definition);
  }
  const cause = error?.cause?.code ? ` (${error.cause.code})` : "";
  return new McpUnavailableError(
    "MCP_SERVER_UNAVAILABLE",
    `the Atlassian MCP server is not available: ${error?.message ?? error}${cause}`
  );
}
