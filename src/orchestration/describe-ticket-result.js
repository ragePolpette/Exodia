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

// "failed" counts against the ticket. The others say nothing about it: with "later" the runtime was
// not available, with "outage" a server was not (see mcp/service-outage.js).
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
    return result("execution", "triaged", entry.reason, { reasonCode: entry.reasonCode, retry: "later" });
  }
  if (entry.needsHuman) {
    return result("execution", "needs_human", entry.reason, extras);
  }
  if (entry.status === "blocked" && entry.retryable) {
    // The tests ran out of time or did not start: worth another try, but it does count as one.
    return result("execution", "failed", entry.reason, { ...extras, retry: "failed" });
  }
  if (entry.unpublished) {
    // Paid and finished: PublicationResumer does the rest, without another attempt, or a person.
    return result("execution", entry.status === "blocked" ? "needs_human" : entry.status, entry.reason, extras);
  }
  if (entry.status === "failed") {
    const code = entry.runtimeDiagnostics?.code || extras.reasonCode;
    const retry = entry.retryable ? "outage" : retryFor(code);
    return result("execution", "failed", entry.reason, { ...extras, reasonCode: code, retry });
  }
  if (entry.status === "dry_run_planned" || (dryRun && entry.status === "pr_opened" && !/^https?:/.test(entry.pullRequestUrl))) {
    return result("execution", "proposal_ready", `dry run: ${entry.reason}`, { branchName: extras.branchName });
  }
  return result("execution", entry.status, entry.reason, {
    ...extras,
    retry: entry.status === "deferred_unavailable" ? "outage" : ""
  });
}

function describeVerification(entry) {
  if (entry.runtimeFailure) {
    return result("audit", "failed", entry.reason, {
      reasonCode: entry.runtimeFailure,
      retry: retryFor(entry.runtimeFailure)
    });
  }
  if (entry.needsHuman) {
    return result("audit", "needs_human", entry.reason, { reasonCode: entry.reasonCode });
  }
  return result("audit", entry.status === "needs_review" ? "needs_human" : entry.status, entry.reason);
}

function describeTriage(entry) {
  const decision = entry?.status_decision ?? "";
  if (entry?.runtime_failure && decision.startsWith("feasible")) {
    return result("triage", "failed", `the ticket could not be analyzed: ${entry.runtime_failure_message || entry.runtime_failure}`, {
      reasonCode: entry.runtime_failure,
      retry: retryFor(entry.runtime_failure)
    });
  }
  if (entry?.needs_human) {
    return result("triage", "needs_human", entry.short_reason, { reasonCode: entry.needs_human });
  }
  const status = triageStatuses[decision] ?? (isDeferredStatus(decision) ? decision : "triage_skipped");
  return result("triage", status, entry?.short_reason);
}

/** The approval question reached nobody: without another attempt the ticket would wait forever. */
function describeUndeliveredApproval(dryRun) {
  return dryRun
    ? result("triage", "triaged", "dry run: a person would be asked to approve the ticket")
    : result("triage", "needs_human", "the approval question could not be delivered", {
        reasonCode: "approval_not_delivered",
        retry: "later"
      });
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
    const approval = summary.workflow?.records.find((record) => record.ticketKey === ticketKey);
    described =
      approval?.state === "awaiting_human_approval" && !approval.approval.interactionId
        ? describeUndeliveredApproval(summary.dryRun)
        : approval?.approval.status === "rejected"
          ? result("triage", "blocked", "an authorized person rejected the ticket")
          : describeTriage(triage);
  }

  if (awaiting && ["triaged", "needs_human", "blocked", "approved"].includes(described.status)) {
    described = { ...described, status: "awaiting_response" };
  }
  return { ...described, memoryItems: triage?.memory_used?.length ?? 0 };
}
