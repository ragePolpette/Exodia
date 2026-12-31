export const supportedModes = ["triage-only", "triage-and-execution"];

export const triageStatuses = [
  "skipped_out_of_scope",
  "skipped_already_rejected",
  "skipped_already_in_progress",
  "skipped_already_needs_review",
  "not_feasible",
  "feasible",
  "feasible_low_confidence",
  "blocked",
  "deferred_budget",
  "deferred_unavailable",
  "interrupted"
];

export const verificationStatuses = ["approved", "blocked", "needs_review", "deferred_budget", "deferred_unavailable", "interrupted"];
export const auditVerdicts = ["approved", "needs_refinement", "blocked"];

export const terminalOutcomes = ["not_feasible", "pr_opened", "implemented", "blocked", "merged", "declined"];

/** Work that did not run to its end for reasons unrelated to the ticket: nothing is remembered about it. */
export function isDeferredStatus(status) {
  return ["deferred_budget", "deferred_unavailable", "interrupted"].includes(status);
}

export function assertTriageStatus(status) {
  if (!triageStatuses.includes(status)) {
    throw new Error(`Unsupported triage status: ${status}`);
  }
}

/** Only the shape: which targets exist is decided by targeting.rules and enforced by the target policy. */
export function assertProductTarget(target) {
  if (typeof target !== "string" || !/^[^\p{Cc}]{1,100}$/u.test(target)) {
    throw new Error(`Invalid product target: ${JSON.stringify(target)}`);
  }
}

export function assertMode(mode) {
  if (!supportedModes.includes(mode)) {
    throw new Error(`Unsupported mode: ${mode}`);
  }
}

export function assertVerificationStatus(status) {
  if (!verificationStatuses.includes(status)) {
    throw new Error(`Unsupported verification status: ${status}`);
  }
}

export function assertAuditVerdict(verdict) {
  if (!auditVerdicts.includes(verdict)) {
    throw new Error(`Unsupported audit verdict: ${verdict}`);
  }
}
