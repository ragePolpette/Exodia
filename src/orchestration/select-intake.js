import { TriageService } from "../triage/triage-service.js";

const settledOutcomes = new Set([
  "blocked",
  "declined",
  "implemented",
  "in_progress",
  "merged",
  "needs_review",
  "not_feasible",
  "pr_opened",
  "skipped_low_confidence",
  "triage_skipped"
]);
const settledDecisions = new Set(["blocked", "feasible_low_confidence", "not_feasible"]);
const triageService = new TriageService();

function isSettled(record, { dryRun, executes }) {
  if (settledOutcomes.has(record.last_outcome) || settledDecisions.has(record.status_decision)) {
    return true;
  }
  if (record.last_outcome === "dry_run_planned") {
    return dryRun;
  }
  // Triaged and nothing more: that is the end of the road when Exodia is not allowed to execute.
  return record.last_outcome === "triaged" && !executes;
}

function hasApprovalAnswer(ticket) {
  return (ticket.humanClarifications ?? []).some((answer) => answer.phase === "candidate_approval");
}

/**
 * Picks the tickets of one cycle. It runs before any paid analysis, so a ticket that is settled,
 * waits for a person or has just failed costs nothing.
 */
export function selectIntakeTickets({
  tickets,
  records,
  workflowRecords = [],
  items = [],
  limit,
  maxAttempts,
  dryRun,
  executes,
  now = Date.now()
}) {
  const recordByTicket = new Map(records.map((record) => [record.ticket_key, record]));
  const workflowByTicket = new Map(workflowRecords.map((record) => [record.ticketKey, record]));
  const itemByTicket = new Map(items.map((item) => [item.ticketKey, item]));
  const attemptsOf = (ticket) => itemByTicket.get(ticket.key)?.attempts ?? { count: 0, retryAt: "" };

  return tickets
    .filter((ticket) => {
      if (
        ticket.interactionState?.status === "awaiting_response" ||
        itemByTicket.get(ticket.key)?.pendingPullRequest ||
        ["open", "needs_human"].includes(itemByTicket.get(ticket.key)?.followUp?.state) ||
        (workflowByTicket.get(ticket.key)?.state === "awaiting_human_approval" && !hasApprovalAnswer(ticket))
      ) {
        return false;
      }

      const record = recordByTicket.get(ticket.key);
      if (record && triageService.hasNewTicketConditions(ticket, record)) {
        return true;
      }

      const { count, retryAt } = attemptsOf(ticket);
      const waiting = retryAt && Date.parse(retryAt) > now;
      const rejected = workflowByTicket.get(ticket.key)?.approval.status === "rejected";
      return count < maxAttempts && !waiting && !rejected && !(record && isSettled(record, { dryRun, executes }));
    })
    .sort((left, right) => attemptsOf(left).count - attemptsOf(right).count)
    .slice(0, limit);
}
