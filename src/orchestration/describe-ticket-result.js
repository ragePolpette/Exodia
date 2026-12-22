import { isRuntimeUnavailableCode } from "../agent-runtime/runtime-diagnostics.js";
import { isDeferredStatus } from "../contracts/harness-contracts.js";

const triageStatuses = {
  feasible: "triaged",
  feasible_low_confidence: "needs_human",
  blocked: "blocked",
  not_feasible: "not_feasible"
};

function result(phase, status, reason, extras = {}) {
  return { phase, status, reason: reason ?? "", retry: "", ...extras };
}

// "later": the runtime was not available, which says nothing about the ticket. "failed" counts.
function retryFor(code) {
  return isRuntimeUnavailableCode(code) ? "later" : "failed";
}

function describeExecution(entry, dryRun) {
  const extras = {
    branchName: entry.branchName ?? "",
    pullRequestUrl: entry.pullRequestUrl ?? "",
    reasonCode: entry.reasonCode ?? ""
  };
  if (entry.reasonCode === "worktree_claimed") {
    return result("execution", "triaged", entry.reason, { reasonCode: entry.reasonCode });
  }
  if (entry.pendingPullRequest) {
    // Paid and pushed: only the pull request is left, which PendingPullRequests opens.
    return result("execution", entry.status, entry.reason, { ...extras, pendingPullRequest: entry.pendingPullRequest });
  }
  if (entry.status === "failed") {
    const code = entry.runtimeDiagnostics?.code ?? "";
    return result("execution", "failed", entry.reason, { ...extras, reasonCode: code, retry: retryFor(code) });
  }
  if (entry.status === "dry_run_planned" || (dryRun && entry.status === "pr_opened" && !/^https?:/.test(entry.pullRequestUrl))) {
    return result("execution", "proposal_ready", `dry run: ${entry.reason}`, { branchName: extras.branchName });
  }
  return result("execution", entry.status, entry.reason, extras);
}

function describeVerification(entry) {
  if (entry.runtimeFailure) {
    return result("audit", "failed", entry.reason, {
      reasonCode: entry.runtimeFailure,
      retry: retryFor(entry.runtimeFailure)
    });
  }
  return result("audit", entry.status === "needs_review" ? "needs_human" : entry.status, entry.reason);
}

/**
 * Condenses what one run did with one ticket into the state shown to people. The furthest phase
 * wins; `awaiting` says that Exodia has asked a person something and waits for the answer.
 */
export function describeTicketResult({ summary, ticketKey, awaiting = false }) {
  const triage = summary.triage.find((entry) => entry.ticket_key === ticketKey);
  const verification = summary.verification.find((entry) => entry.ticketKey === ticketKey);
  const execution = summary.execution.find((entry) => entry.ticketKey === ticketKey);

  let described;
  if (execution) {
    described = describeExecution(execution, summary.dryRun);
  } else if (verification) {
    described = describeVerification(verification);
  } else {
    const decision = triage?.status_decision ?? "";
    const status = triageStatuses[decision] ?? (isDeferredStatus(decision) ? decision : "triage_skipped");
    described = result("triage", status, triage?.short_reason);
  }

  if (awaiting && ["triaged", "needs_human", "blocked", "approved"].includes(described.status)) {
    described = { ...described, status: "awaiting_response" };
  }
  return { ...described, memoryItems: triage?.memory_used?.length ?? 0 };
}
