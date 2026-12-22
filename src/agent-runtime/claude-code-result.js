import { classifyApiFailure } from "./runtime-diagnostics.js";

const authenticationPattern = /not logged in|please run \/login|invalid api key|authentication_error|oauth token (?:has )?(?:expired|been revoked)/i;

function finiteNumber(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : 0;
}

export function parseClaudeCodeEnvelope(stdout = "") {
  const lines = `${stdout}`.trim().split(/\r?\n/).reverse();
  for (const candidate of [`${stdout}`.trim(), ...lines]) {
    if (!candidate.startsWith("{")) {
      continue;
    }
    try {
      const envelope = JSON.parse(candidate);
      if (envelope?.type === "result") {
        return envelope;
      }
    } catch {
      // keep looking: a warning can precede the result line
    }
  }
  return null;
}

export function extractClaudeCodeUsage(envelope) {
  if (!envelope) {
    return null;
  }

  // modelUsage stays populated when the CLI stops early; the top-level usage block does not.
  const models = Object.entries(envelope.modelUsage ?? {});
  const total = (field) => models.reduce((sum, [, usage]) => sum + finiteNumber(usage?.[field]), 0);
  const mainModel = models.toSorted(([, left], [, right]) => finiteNumber(right?.costUSD) - finiteNumber(left?.costUSD))[0];

  return {
    costUsd: finiteNumber(envelope.total_cost_usd),
    inputTokens: models.length > 0
      ? total("inputTokens") + total("cacheCreationInputTokens")
      : finiteNumber(envelope.usage?.input_tokens) + finiteNumber(envelope.usage?.cache_creation_input_tokens),
    outputTokens: models.length > 0 ? total("outputTokens") : finiteNumber(envelope.usage?.output_tokens),
    cacheReadTokens: models.length > 0
      ? total("cacheReadInputTokens")
      : finiteNumber(envelope.usage?.cache_read_input_tokens),
    durationMs: finiteNumber(envelope.duration_ms),
    turns: finiteNumber(envelope.num_turns),
    permissionDenials: Array.isArray(envelope.permission_denials) ? envelope.permission_denials.length : 0,
    model: mainModel?.[0] ?? ""
  };
}

function describeEnvelopeError(envelope) {
  return [...(Array.isArray(envelope.errors) ? envelope.errors : []), envelope.result]
    .filter((value) => typeof value === "string" && value.trim())
    .join(" ")
    .slice(0, 500);
}

const loginHint = 'run "claude" once on this machine to sign in, or set auth to "api-key"';

function classifyEnvelope(envelope) {
  const detail = describeEnvelopeError(envelope);

  if (envelope.subtype === "error_max_turns") {
    return { code: "AGENT_RUNTIME_MAX_TURNS", message: `Claude Code stopped at the turn limit: ${detail}` };
  }
  if (envelope.subtype === "error_max_budget_usd") {
    return { code: "AGENT_RUNTIME_CALL_BUDGET_EXCEEDED", message: `Claude Code stopped at the call budget: ${detail}` };
  }
  if (envelope.subtype === "error_max_structured_output_retries") {
    return {
      code: "AGENT_RUNTIME_MISSING_STRUCTURED_OUTPUT",
      message: `Claude Code could not produce output matching the phase schema: ${detail}`
    };
  }
  if (envelope.is_error) {
    const unauthenticated = envelope.api_error_status === 401 || authenticationPattern.test(detail);
    return unauthenticated
      ? { code: "AGENT_RUNTIME_NOT_AUTHENTICATED", message: `Claude Code is not signed in (${detail}); ${loginHint}` }
      : {
          code: classifyApiFailure(envelope.api_error_status, detail),
          message: `Claude Code call failed: ${detail || envelope.subtype || "unknown error"}`
        };
  }
  if (!envelope.structured_output || typeof envelope.structured_output !== "object") {
    return {
      code: "AGENT_RUNTIME_MISSING_STRUCTURED_OUTPUT",
      message: `Claude Code returned no structured output (stop reason: ${envelope.stop_reason ?? "unknown"})`
    };
  }
  return null;
}

function classifyProcess(outcome, timeoutMs) {
  const output = (outcome.stderr || outcome.stdout).trim();

  if (outcome.timedOut) {
    return { code: "AGENT_RUNTIME_TIMEOUT", message: `Claude Code timed out after ${timeoutMs}ms` };
  }
  if (outcome.spawnError) {
    return outcome.spawnError.code === "ENOENT"
      ? { code: "AGENT_RUNTIME_NOT_FOUND", message: `Claude Code could not be started: ${outcome.spawnError.message}` }
      : { code: "AGENT_RUNTIME_SUBPROCESS_ERROR", message: outcome.spawnError.message };
  }
  if (authenticationPattern.test(output)) {
    return { code: "AGENT_RUNTIME_NOT_AUTHENTICATED", message: `Claude Code is not signed in; ${loginHint}` };
  }
  if (outcome.exitCode !== 0) {
    return {
      code: "AGENT_RUNTIME_SUBPROCESS_FAILED",
      message: output.slice(0, 500) || `Claude Code exited with code ${outcome.exitCode}`
    };
  }
  return { code: "AGENT_RUNTIME_INVALID_JSON", message: "Claude Code did not return a JSON result" };
}

/** Returns `{ result, usage, failure }`; usage is reported for failed calls too because they are billed. */
export function interpretClaudeCodeOutcome(outcome, { timeoutMs = 0 } = {}) {
  const envelope = parseClaudeCodeEnvelope(outcome.stdout);
  const usage = extractClaudeCodeUsage(envelope);
  const failure = outcome.timedOut || !envelope ? classifyProcess(outcome, timeoutMs) : classifyEnvelope(envelope);

  return {
    result: failure ? null : envelope.structured_output,
    usage,
    failure: failure
      ? {
          ...failure,
          metadata: {
            exitCode: outcome.exitCode,
            subtype: envelope?.subtype ?? "",
            terminalReason: envelope?.terminal_reason ?? "",
            apiErrorStatus: envelope?.api_error_status ?? null
          }
        }
      : null
  };
}
