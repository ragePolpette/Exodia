/**
 * What it means for a ticket when a server cannot be used. This is the only place that decides it:
 *
 * - before anything was paid for, an outage costs the ticket nothing: it waits and is tried again;
 * - when paid work is lost with the server, that counts as an attempt: the ticket waits longer each
 *   time, and after `unattended.maxAttemptsPerTicket` attempts it goes to a person;
 * - finished work is not lost: the publication store keeps it (see resume-publications.js).
 */

// The server as a whole: nobody is signed in, the account may not do this, it does not answer, or
// its tools are not the ones Exodia knows.
const unavailableCodes = new Set([
  "MCP_SIGN_IN_REQUIRED",
  "MCP_PERMISSION_DENIED",
  "MCP_SERVER_UNAVAILABLE",
  "MCP_CONTRACT_MISMATCH"
]);
// One call: too slow, or without a usable answer.
const outageCodes = new Set(["MCP_BRIDGE_TIMEOUT", "MCP_BRIDGE_INVALID_RESPONSE"]);
const outageToolCodes = /(?:^|_)(?:timeout|timed_out|unavailable|rate_limited|network|upstream|outcome_unknown|408|429|5\d\d)(?:_|$)/i;
const ticketGitCodes = new Set(["GIT_PUSH_REJECTED", "GIT_UNEXPECTED_COMMITS", "GIT_PATHS_OUTSIDE_ALLOWLIST", "GIT_LINKS_NOT_ALLOWED"]);
const pushDeclinedCode = "GIT_PUSH_DECLINED";
// Answers that come from the configuration: every ticket would get them.
const configurationToolCodes = new Set(["remote_mismatch", "repository_not_configured", "repository_renamed", "tool_not_allowed"]);

export class McpUnavailableError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "McpUnavailableError";
    this.code = code;
  }
}

/** True when no other ticket could use the server either: the work ends as `deferred_unavailable`. */
export function isServerUnavailable(error) {
  return unavailableCodes.has(error?.code);
}

/** The most telling code of an error that came through the MCP bridge. */
export function describeBridgeCode(error) {
  return error?.toolCode || error?.bridgeCode || error?.code || "";
}

/** True when a server, the network or the worktree could not be used. That says nothing about the ticket. */
export function isServiceOutage(error) {
  if (isServerUnavailable(error) || outageCodes.has(error?.code)) {
    return true;
  }
  if (error?.code === "MCP_BRIDGE_FAILED") {
    return !ticketGitCodes.has(error.bridgeCode) && !isPushDeclined(error);
  }
  return error?.code === "MCP_TOOL_ERROR" && outageToolCodes.test(error.toolCode ?? "");
}

/** Git itself refused the commit: trying to publish it again would end the same way. */
export function isDefinitiveGitRefusal(error) {
  return ticketGitCodes.has(error?.bridgeCode);
}

/** A rule of the remote refused the push. Only a person can change that, but then it goes through. */
export function isPushDeclined(error) {
  return error?.bridgeCode === pushDeclinedCode;
}

/** The server refused this one commit or pull request, or all of them: one answer does not say which. */
function mayConcernOneTicket(error) {
  return (
    isPushDeclined(error) ||
    (error?.code === "MCP_TOOL_ERROR" && !isServiceOutage(error) && !configurationToolCodes.has(error.toolCode))
  );
}

/**
 * Whether new tickets would be paid for and then not published either. `errors` are the reasons why
 * finished work is still not public, one for each ticket. The second refusal shows that the first
 * one was not about its ticket; anything else concerns every ticket at once.
 */
export function isPublishingBlocked(errors) {
  return errors.length > 1 || errors.some((error) => !mayConcernOneTicket(error));
}
