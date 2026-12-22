const unavailableCodes = new Set([
  "MCP_SIGN_IN_REQUIRED",
  "MCP_PERMISSION_DENIED",
  "MCP_SERVER_UNAVAILABLE",
  "MCP_CONTRACT_MISMATCH"
]);

/**
 * The server cannot be used at all: nobody is signed in, the account may not do this, it does not
 * answer, or its tools are not the ones Exodia knows. This says nothing about the ticket, so its work is deferred, not failed.
 */
export class McpUnavailableError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "McpUnavailableError";
    this.code = code;
  }
}

export function isServerUnavailableCode(code) {
  return unavailableCodes.has(code);
}
