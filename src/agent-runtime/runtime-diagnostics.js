import { redactText } from "../security/redaction.js";

const DEFAULT_TAIL_LENGTH = 4000;

function truncateTail(value = "", maxLength = DEFAULT_TAIL_LENGTH) {
  const text = `${value ?? ""}`;
  if (text.length <= maxLength) {
    return text;
  }

  return text.slice(text.length - maxLength);
}

function compactMessage(value = "") {
  return `${value ?? ""}`.replace(/\s+/g, " ").trim();
}

export class AgentRuntimeInvocationError extends Error {
  constructor(message, { code = "AGENT_RUNTIME_FAILED", diagnostics = {}, cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = "AgentRuntimeInvocationError";
    this.code = code;
    this.diagnostics = diagnostics;
  }
}

export function isAgentRuntimeInvocationError(error) {
  return error instanceof AgentRuntimeInvocationError || error?.name === "AgentRuntimeInvocationError";
}

export function buildRuntimeDiagnostics({
  provider = "",
  phase = "",
  model = "",
  code = "AGENT_RUNTIME_FAILED",
  message = "",
  command = "",
  args = [],
  cwd = "",
  timeoutMs = 0,
  timedOut = false,
  stdout = "",
  stderr = "",
  startedAt = "",
  endedAt = "",
  metadata = {}
} = {}) {
  return {
    provider: `${provider ?? ""}`.trim(),
    phase: `${phase ?? ""}`.trim(),
    model: `${model ?? ""}`.trim(),
    code: `${code ?? "AGENT_RUNTIME_FAILED"}`.trim() || "AGENT_RUNTIME_FAILED",
    message: redactText(compactMessage(message)),
    command: `${command ?? ""}`.trim(),
    args: Array.isArray(args) ? args.map((arg) => redactText(`${arg}`)) : [],
    cwd: `${cwd ?? ""}`.trim(),
    timeoutMs: Math.max(0, Number(timeoutMs) || 0),
    timedOut: Boolean(timedOut),
    stdoutTail: truncateTail(redactText(`${stdout ?? ""}`)),
    stderrTail: truncateTail(redactText(`${stderr ?? ""}`)),
    startedAt: `${startedAt ?? ""}`.trim(),
    endedAt: `${endedAt ?? ""}`.trim(),
    metadata: metadata && typeof metadata === "object" && !Array.isArray(metadata) ? { ...metadata } : {}
  };
}

export function normalizeRuntimeDiagnostics(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }

  return buildRuntimeDiagnostics(value);
}

const accountPattern = /credit balance|billing|quota|usage limit|rate limit|overloaded/i;
const requestPattern = /prompt is too long|request too large|invalid_request_error|content filtering/i;

/**
 * The code of a failed model API call. A request the API refuses because of its content belongs to
 * the ticket; accounts, limits and outages do not.
 */
export function classifyApiFailure(status, message = "", unavailableCode = "AGENT_RUNTIME_API_ERROR") {
  if (accountPattern.test(message)) {
    return unavailableCode;
  }
  const isRefusal = status
    ? status >= 400 && status < 500 && ![401, 402, 403, 407, 408, 429].includes(status)
    : requestPattern.test(message);
  return isRefusal ? "AGENT_RUNTIME_REQUEST_REJECTED" : unavailableCode;
}

const unavailableCodes = new Set([
  "AGENT_RUNTIME_NOT_AUTHENTICATED",
  "AGENT_RUNTIME_NOT_FOUND",
  "AGENT_RUNTIME_UNSUPPORTED_CLI",
  "AGENT_RUNTIME_WORKSPACE_MISSING",
  "AGENT_RUNTIME_SUBPROCESS_ERROR",
  "AGENT_RUNTIME_API_ERROR",
  "AGENT_RUNTIME_HTTP_FAILED"
]);

/** The runtime could not work at all, which says nothing about the ticket: retry later. */
export function isRuntimeUnavailableCode(code) {
  return unavailableCodes.has(code);
}

export function failureKindFromDiagnostics(diagnostics = {}) {
  const code = `${diagnostics?.code ?? ""}`.toUpperCase();
  if (diagnostics?.timedOut || code.includes("TIMEOUT")) {
    return "runtime_timeout";
  }
  if (code.includes("MAX_TURNS")) {
    return "runtime_max_turns";
  }
  if (code.includes("CALL_BUDGET")) {
    return "runtime_call_budget_exceeded";
  }
  if (code.includes("NOT_AUTHENTICATED")) {
    return "runtime_not_authenticated";
  }
  if (code.includes("NOT_FOUND") || code.includes("UNSUPPORTED_CLI")) {
    return "runtime_unavailable";
  }
  if (code.includes("STRUCTURED_OUTPUT")) {
    return "runtime_missing_structured_output";
  }
  if (code.includes("INVALID_JSON")) {
    return "runtime_invalid_json";
  }
  if (code.includes("SUBPROCESS")) {
    return "runtime_subprocess_failed";
  }
  if (code.includes("HTTP") || code.includes("REQUEST") || code.includes("API_ERROR")) {
    return "runtime_request_failed";
  }
  return "runtime_failed";
}

export function buildImplementationFailureFromError(error, context = {}) {
  const diagnostics = normalizeRuntimeDiagnostics(error?.diagnostics) ??
    buildRuntimeDiagnostics({
      ...context,
      code: error?.code ?? "AGENT_RUNTIME_FAILED",
      message: error?.message ?? "agent runtime failed"
    });
  const failureKind = failureKindFromDiagnostics(diagnostics);
  const summary = diagnostics.message || error?.message || "agent runtime failed before producing a result";

  return {
    status: "failed",
    summary,
    branchName: "",
    commitMessage: "",
    pullRequestTitle: "",
    changedFiles: [],
    verificationResults: [summary],
    verificationPlan: {},
    questions: [],
    followUp: ["Inspect runtimeDiagnostics before retrying this ticket."],
    failureKind,
    runtimeDiagnostics: diagnostics
  };
}
