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
const noAttempts = Object.freeze({ count: 0, retryAt: "" });

export function listConditions(ticket) {
  return (ticket.recheckConditions ?? []).filter(Boolean);
}

// A work item of before the conditions were kept has seen none, so it is given its attempts back once.
export function hasUnseenConditions(ticket, item) {
  return Boolean(item) && listConditions(ticket).some((condition) => !(item.seenConditions ?? []).includes(condition));
}

function isSettled(record, { dryRun, executes }) {
  if (record.last_outcome === "runtime_error") {
    return false;
  }
  if (settledOutcomes.has(record.last_outcome) || settledDecisions.has(record.status_decision)) {
    return true;
  }
  if (record.last_outcome === "dry_run_planned") {
    return dryRun;
  }
  // Triaged and nothing more: that is the end of the road when Exodia is not allowed to execute.
  return record.last_outcome === "triaged" && !executes;
}

/** Waiting for an approval that somebody was asked for. A dry run asks nobody, so for it that is the end. */
function awaitsApproval(record, ticket, dryRun) {
  return (
    record?.state === "awaiting_human_approval" &&
    (dryRun || Boolean(record.approval.interactionId)) &&
    !hasApprovalAnswer(ticket)
  );
}

function hasApprovalAnswer(ticket) {
  return (ticket.humanClarifications ?? []).some((answer) => answer.phase === "candidate_approval");
}

/**
 * Picks the tickets of one cycle. It runs before any paid analysis, so a ticket that is settled,
 * waits for a person or has just failed costs nothing. New conditions reopen a settled ticket and
 * give it its attempts back, once: `seenConditions` of the work item tells which were seen before.
 */
export function selectIntakeTickets({
  tickets,
  records,
  workflowRecords = [],
  items = [],
  unpublished = [],
  limit,
  maxAttempts,
  dryRun,
  executes,
  now = Date.now()
}) {
  const recordByTicket = new Map(records.map((record) => [record.ticket_key, record]));
  const workflowByTicket = new Map(workflowRecords.map((record) => [record.ticketKey, record]));
  const itemByTicket = new Map(items.map((item) => [item.ticketKey, item]));
  const attemptsOf = (ticket) =>
    hasUnseenConditions(ticket, itemByTicket.get(ticket.key))
      ? noAttempts
      : (itemByTicket.get(ticket.key)?.attempts ?? noAttempts);
  const triesOf = (ticket) => attemptsOf(ticket).count + (attemptsOf(ticket).postponed ?? 0);

  return tickets
    .filter((ticket) => {
      if (
        ticket.interactionState?.status === "awaiting_response" ||
        ["open", "needs_human"].includes(itemByTicket.get(ticket.key)?.followUp?.state) ||
        unpublished.includes(ticket.key) ||
        awaitsApproval(workflowByTicket.get(ticket.key), ticket, dryRun)
      ) {
        return false;
      }

      const { count, retryAt } = attemptsOf(ticket);
      const waiting = retryAt && Date.parse(retryAt) > now;
      if (count >= maxAttempts || waiting) {
        return false;
      }

      const record = recordByTicket.get(ticket.key);
      if (record && triageService.hasNewTicketConditions(ticket, record)) {
        return true;
      }
      const rejected = workflowByTicket.get(ticket.key)?.approval.status === "rejected";
      return !rejected && !(record && isSettled(record, { dryRun, executes }));
    })
    .sort((left, right) => triesOf(left) - triesOf(right))
    .slice(0, limit);
}
