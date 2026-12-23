import { isDeferredStatus } from "../contracts/harness-contracts.js";
import { isRuntimeUnavailableCode } from "../agent-runtime/runtime-diagnostics.js";
import { deferredStatusOf, isDeferredError, isRunStoppedError } from "../agent-runtime/runtime-usage-ledger.js";
import { isServiceOutage } from "../mcp/service-outage.js";
import { trackPullRequests } from "../followup/follow-up-service.js";
import { describeTicketResult } from "./describe-ticket-result.js";
import { runHarness } from "./run-harness.js";
import { hasUnseenConditions, listConditions, selectIntakeTickets } from "./select-intake.js";
import { isStopped } from "./stop-notices.js";
import { toPublicUrl } from "./work-item-store.js";

const firstRetryMinutes = 30;
const maxRetryMinutes = 24 * 60;
// Trying again is free as long as the runtime was not used, so it may happen more often.
const maxFreeRetryMinutes = 2 * 60;
// How many times a ticket may cost money without coming to an end, by no fault of its own. When a
// server is to blame, `unattended.maxAttemptsPerTicket` is the limit.
const maxPaidRetries = { deferred_budget: 3, later: 5 };

function isKnownRepo(repoTarget) {
  return Boolean(repoTarget) && repoTarget !== "UNKNOWN";
}

function backOff(tries, maxMinutes, now) {
  const minutes = Math.min(maxMinutes, firstRetryMinutes * 2 ** Math.max(0, tries - 1));
  return new Date(now + minutes * 60000).toISOString();
}

function describeLostAttempts(count, lastReason) {
  return `given up after ${count} paid attempts without a result, last: ${lastReason}`;
}

/**
 * `retry` "failed" counts against the ticket; "later" does not, but it waits longer each time too,
 * and `paid` keeps count of how often that has cost something. `until`, when known, ends the wait.
 */
export function nextAttempt(attempts, retry, now = Date.now(), { paid = false, until = "" } = {}) {
  if (!retry) {
    return { count: 0, retryAt: "" };
  }
  if (retry === "failed") {
    const count = attempts.count + 1;
    return { ...attempts, count, retryAt: backOff(count, maxRetryMinutes, now) };
  }

  const postponed = (attempts.postponed ?? 0) + 1;
  const retryAt = backOff(postponed, paid ? maxRetryMinutes : maxFreeRetryMinutes, now);
  return {
    count: attempts.count,
    postponed,
    paid: (attempts.paid ?? 0) + (paid ? 1 : 0),
    retryAt: Date.parse(until) < Date.parse(retryAt) ? new Date(until).toISOString() : retryAt
  };
}

// The phases of an item that has not called the model yet, or whose calls are counted as rounds.
const uncountedPhases = ["triage", "follow_up"];

/**
 * A cycle that was killed leaves its ticket "running": say what happened instead. The ticket may be
 * the reason, so a kill during paid work counts, or it would be paid for again without end. It does
 * not wait: after a power cut the work goes on at once.
 */
export async function closeInterruptedTickets({ workItems, emit, maxAttempts }) {
  for (const item of await workItems.list()) {
    if (item.status !== "running") {
      continue;
    }
    const { ticketKey, phase } = item;
    const reason = "the process ended during the work";
    if (uncountedPhases.includes(phase)) {
      await workItems.update(ticketKey, { status: "interrupted", reason });
      continue;
    }
    const attempts = { ...nextAttempt(item.attempts, "failed"), retryAt: "" };
    if (attempts.count < maxAttempts) {
      await workItems.update(ticketKey, { status: "interrupted", reason, attempts });
      continue;
    }
    await workItems.update(ticketKey, {
      status: "needs_human",
      reason: describeLostAttempts(attempts.count, reason),
      attempts
    });
    emit("ticket.blocked", { level: "WARN", ticketKey, status: "needs_human", reasonCode: "interrupted" });
  }
}

/** Takes on new tickets and records, for each, where it ended up. */
export class TicketIntake {
  constructor({ context, services, workItems, emit }) {
    this.context = context;
    this.services = services;
    this.workItems = workItems;
    this.emit = emit;
    this.worked = [];
  }

  async run() {
    if (this.context.mode === "triage-and-execution") {
      // A mistake in the policy is no fault of a ticket: it ends the cycle before one is taken on.
      await this.services.executionAgent.resolvePolicy();
    }
    const awaitingBefore = await this.listAwaiting();
    const { agentRuntime } = this.services;
    let summary;
    try {
      agentRuntime.onCallStart = (call) => this.recordProgress(call);
      summary = await runHarness({
        context: this.context,
        services: this.services,
        selectTickets: (candidates) => this.select(candidates),
        onTicketsRefused: (refused) => this.recordRefusals(refused)
      });
    } catch (error) {
      await this.recordCrash(error);
      throw error;
    } finally {
      agentRuntime.onCallStart = null;
    }

    if (!summary.idle) {
      const awaiting = await this.listAwaiting();
      for (const ticketKey of this.worked) {
        await this.recordResult(summary, ticketKey, { awaiting, awaitingBefore });
      }
      await trackPullRequests({
        records: await this.services.ticketMemoryAdapter.listRecords(),
        workItems: this.workItems
      });
    }
    return this.worked;
  }

  async listAwaiting() {
    const records = (await this.services.interactionService?.store.list()) ?? [];
    return new Set(records.filter((record) => record.status === "awaiting_response").map((record) => record.ticketKey));
  }

  async select({ tickets, records, workflowRecords }) {
    const { config, mode, dryRun, executionEnabled } = this.context;
    const items = await this.workItems.list();
    const selected = selectIntakeTickets({
      tickets,
      records,
      workflowRecords,
      items,
      unpublished: (await this.services.publications.listUnfinished("ticket")).map((entry) => entry.ticketKey),
      limit: config.unattended.maxTicketsPerCycle,
      maxAttempts: config.unattended.maxAttemptsPerTicket,
      dryRun,
      executes: executionEnabled && mode === "triage-and-execution"
    });
    this.worked = selected.map((ticket) => ticket.key);
    for (const ticket of selected) {
      const repoTarget = ticket.repoTarget ?? ticket.repo_target ?? "";
      const known = items.find((item) => item.ticketKey === ticket.key);
      await this.workItems.update(ticket.key, {
        // Before the work: a run that crashes must not find the same conditions new again.
        seenConditions: [...new Set([...(known?.seenConditions ?? []), ...listConditions(ticket)])],
        ...(hasUnseenConditions(ticket, known) ? { attempts: { count: 0, retryAt: "" } } : {}),
        summary: ticket.summary ?? "",
        ...(isKnownRepo(repoTarget) ? { repoTarget } : {}),
        phase: "triage",
        status: "running",
        reason: ""
      });
    }
    return selected;
  }

  /** The worktree cannot be used now. Nothing was paid and nothing is known about the tickets. */
  async recordRefusals(refused) {
    const refusedKeys = refused.map(({ ticket }) => ticket.key);
    this.worked = this.worked.filter((ticketKey) => !refusedKeys.includes(ticketKey));
    for (const { ticket, reason, reasonCode, expiresAt } of refused) {
      const claimed = reasonCode === "worktree_claimed";
      const status = claimed ? "triaged" : "failed";
      const { attempts } = await this.workItems.get(ticket.key);
      await this.workItems.update(ticket.key, {
        status,
        reason,
        attempts: nextAttempt(attempts, "later", Date.now(), { until: expiresAt })
      });
      this.emit(claimed ? "ticket.blocked" : "ticket.failed", {
        level: claimed ? "WARN" : "ERROR",
        ticketKey: ticket.key,
        status,
        reasonCode
      });
    }
  }

  hasPaidFor(ticketKey) {
    return this.services.agentRuntime.usageLedger.countPaidCalls(ticketKey) > 0;
  }

  /** The attempts after this run, how many of them were lost, and whether that was the last one. */
  countAttempt(item, status, retry) {
    const paid = this.hasPaidFor(item.ticketKey);
    if (status === "interrupted" || (isDeferredStatus(status) && !paid)) {
      return { attempts: item.attempts, exhausted: false };
    }
    if (retry === "outage" && paid) {
      const attempts = nextAttempt(item.attempts, "failed");
      return { attempts, lost: attempts.count, exhausted: attempts.count >= this.context.config.unattended.maxAttemptsPerTicket };
    }
    const postponed = status === "deferred_budget" || retry === "later" || retry === "outage";
    const attempts = nextAttempt(item.attempts, postponed ? "later" : retry, Date.now(), { paid });
    const limit = maxPaidRetries[status] ?? maxPaidRetries.later;
    return { attempts, lost: attempts.paid, exhausted: postponed && paid && attempts.paid >= limit };
  }

  /** Where a ticket stands after a run: money lost again and again, by no fault of its own, ends with a person. */
  settle(item, { status, reason, retry }) {
    const { attempts, lost, exhausted } = this.countAttempt(item, status, retry);
    return exhausted
      ? {
          status: "needs_human",
          reason: describeLostAttempts(lost, reason),
          attempts: { ...attempts, count: this.context.config.unattended.maxAttemptsPerTicket, retryAt: "" }
        }
      : { status, reason, attempts };
  }

  announceProblem({ ticketKey, status, reasonCode }) {
    const event = { ticketKey, status, reasonCode };
    if (status === "failed") {
      this.emit("ticket.failed", { level: "ERROR", ...event });
    } else if (status === "deferred_unavailable") {
      this.emit("ticket.deferred", { level: "WARN", ...event });
    } else if (status === "blocked" || status === "needs_human" || reasonCode === "worktree_claimed") {
      this.emit("ticket.blocked", { level: "WARN", ...event });
    }
  }

  /** A ticket takes minutes: whoever looks at it sees the step it is at. */
  async recordProgress({ phase, input }) {
    const ticketKey = input.ticket?.key;
    if (!this.worked.includes(ticketKey)) {
      return;
    }
    const repoTarget = input.mapping?.repoTarget ?? input.ticket.repoTarget ?? "";
    await this.workItems.update(ticketKey, { phase, ...(isKnownRepo(repoTarget) ? { repoTarget } : {}) });
  }

  async recordResult(summary, ticketKey, { awaiting, awaitingBefore }) {
    const described = describeTicketResult({ summary, ticketKey, awaiting: awaiting.has(ticketKey) });
    const { phase, retry, reasonCode, memoryItems, branchName = "", pullRequestUrl = "" } = described;
    const item = await this.workItems.get(ticketKey);
    const settled = this.settle(item, { status: described.status, reason: described.reason, retry });
    const { status } = settled;
    const repoTarget = summary.triage.find((entry) => entry.ticket_key === ticketKey)?.repo_target;
    await this.workItems.update(ticketKey, {
      phase,
      ...settled,
      branchName,
      pullRequestUrl,
      memoryItems,
      ...(repoTarget ? { repoTarget } : {})
    });

    if (isStopped({ ...item, ...settled }, this.context.config.unattended)) {
      this.context.logger.warn("Ticket stopped", { ticketKey, status, reasonCode, reason: settled.reason });
    }
    const event = { ticketKey, status, reasonCode };
    if (!isDeferredStatus(status)) {
      this.emit("ticket.triaged", { ticketKey, status });
    }
    if (awaiting.has(ticketKey) && !awaitingBefore.has(ticketKey)) {
      this.emit("approval.requested", { level: "WARN", ...event });
    } else {
      this.announceProblem(event);
    }
    if (status === "pr_opened" && !this.context.dryRun) {
      this.emit("pr.opened", { ticketKey, status, pullRequestUrl: toPublicUrl(pullRequestUrl) });
    }
  }

  // The run stopped with an error, so there is no summary: a ticket that breaks the run must not
  // be the first choice of every following cycle.
  async recordCrash(error) {
    const stopped = isRunStoppedError(error) || this.context.abortSignal?.aborted;
    for (const ticketKey of this.worked) {
      if (stopped) {
        await this.workItems.update(ticketKey, { status: "interrupted", reason: "Exodia stopped during the work" });
        continue;
      }

      const item = await this.workItems.get(ticketKey);
      const status = isDeferredError(error) ? deferredStatusOf(error) : "failed";
      // What went wrong before the first paid call need not be the fault of the ticket: it only waits.
      const isBlameless = isRuntimeUnavailableCode(error.code) || !this.hasPaidFor(ticketKey);
      const retry = isServiceOutage(error) ? "outage" : isBlameless ? "later" : "failed";
      const settled = this.settle(item, { status, reason: error.message, retry });
      await this.workItems.update(ticketKey, settled);
      // The failed cycle is news enough while the ticket has lost nothing.
      if (settled.attempts !== item.attempts) {
        this.announceProblem({ ticketKey, status: settled.status, reasonCode: error.code });
      }
    }
  }
}
