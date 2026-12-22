const outageCodes = new Set(["MCP_BRIDGE_TIMEOUT", "MCP_BRIDGE_INVALID_RESPONSE"]);
const ticketGitCodes = new Set(["GIT_PUSH_REJECTED", "GIT_UNEXPECTED_COMMITS", "GIT_PATHS_OUTSIDE_ALLOWLIST"]);
const outageToolCodes = /(?:^|_)(?:timeout|timed_out|unavailable|rate_limited|network|upstream|5\d\d)(?:_|$)/i;

/** The most telling code of an error that came through the MCP bridge. */
export function describeBridgeCode(error) {
  return error?.toolCode || error?.bridgeCode || error?.code || "";
}

/**
 * True when a server, the network or the worktree could not be used. That says nothing about the
 * ticket, so it must not count as one of its attempts.
 */
export function isServiceOutage(error) {
  if (outageCodes.has(error?.code)) {
    return true;
  }
  if (error?.code === "MCP_BRIDGE_FAILED") {
    return !ticketGitCodes.has(error.bridgeCode);
  }
  return error?.code === "MCP_TOOL_ERROR" && outageToolCodes.test(error.toolCode ?? "");
}

/** Git itself refused the commit: trying to publish it again would end the same way. */
export function isDefinitiveGitRefusal(error) {
  return ticketGitCodes.has(error?.bridgeCode);
}
