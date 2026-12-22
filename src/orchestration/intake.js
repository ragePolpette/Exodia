import { isDeferredStatus } from "../contracts/harness-contracts.js";
import { isRuntimeUnavailableCode } from "../agent-runtime/runtime-diagnostics.js";
import { deferredStatusOf, isDeferredError, isRunStoppedError } from "../agent-runtime/runtime-usage-ledger.js";
import { trackPullRequests } from "../followup/follow-up-service.js";
import { describeTicketResult } from "./describe-ticket-result.js";
import { runHarness } from "./run-harness.js";
import { selectIntakeTickets } from "./select-intake.js";
import { toPublicUrl } from "./work-item-store.js";

const firstRetryMinutes = 30;
const maxRetryMinutes = 24 * 60;

function isKnownRepo(repoTarget) {
  return Boolean(repoTarget) && repoTarget !== "UNKNOWN";
}

export function nextAttempt(attempts, retry, now = Date.now()) {
  if (!retry) {
    return { count: 0, retryAt: "" };
  }
  const count = attempts.count + (retry === "failed" ? 1 : 0);
  const minutes = Math.min(maxRetryMinutes, firstRetryMinutes * 2 ** Math.max(0, count - 1));
  return { count, retryAt: new Date(now + minutes * 60000).toISOString() };
}

/** Takes on new tickets and records, for each, where it ended up. */
export class TicketIntake {
  constructor({ context, services, workItems, emit }) {
    this.context = context;
    this.services = services;
    this.workItems = workItems;
    this.emit = emit;
    this.worked = [];
    this.paid = new Set();
  }

  async run() {
    const awaitingBefore = await this.listAwaiting();
    const { agentRuntime } = this.services;
    let summary;
    try {
      agentRuntime.onCallStart = (call) => this.recordProgress(call);
      summary = await runHarness({
        context: this.context,
        services: this.services,
        selectTickets: (candidates) => this.select(candidates)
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
    const selected = selectIntakeTickets({
      tickets,
      records,
      workflowRecords,
      items: await this.workItems.list(),
      limit: config.unattended.maxTicketsPerCycle,
      maxAttempts: config.unattended.maxAttemptsPerTicket,
      dryRun,
      executes: executionEnabled && mode === "triage-and-execution"
    });
    this.worked = selected.map((ticket) => ticket.key);
    for (const ticket of selected) {
      const repoTarget = ticket.repoTarget ?? ticket.repo_target ?? "";
      await this.workItems.update(ticket.key, {
        summary: ticket.summary ?? "",
        ...(isKnownRepo(repoTarget) ? { repoTarget } : {}),
        phase: "triage",
        status: "running",
        reason: ""
      });
    }
    return selected;
  }

  /** A ticket takes minutes: whoever looks at it sees the step it is at. */
  async recordProgress({ phase, input }) {
    const ticketKey = input.ticket?.key;
    if (!this.worked.includes(ticketKey)) {
      return;
    }
    this.paid.add(ticketKey);
    const repoTarget = input.mapping?.repoTarget ?? input.ticket.repoTarget ?? "";
    await this.workItems.update(ticketKey, { phase, ...(isKnownRepo(repoTarget) ? { repoTarget } : {}) });
  }

  /**
   * A server that is gone says nothing about the ticket. But when paid work was lost with it, the
   * next cycle would pay for the same loss: such a deferral waits longer each time and has an end.
   */
  describeDeferral(item, { status, reason, reasonCode }) {
    if (status !== "deferred_unavailable" || !this.paid.has(item.ticketKey)) {
      return { status, reason, attempts: item.attempts };
    }
    const attempts = nextAttempt(item.attempts, "failed");
    const isLast = attempts.count >= this.context.config.unattended.maxAttemptsPerTicket;
    const event = { level: "WARN", ticketKey: item.ticketKey, reasonCode };
    if (isLast) {
      this.emit("ticket.blocked", { ...event, status: "needs_human" });
      return { status: "needs_human", reason: `given up after ${attempts.count} paid attempts: ${reason}`, attempts };
    }
    this.emit("ticket.deferred", { ...event, status });
    return { status, reason, attempts };
  }

  async recordResult(summary, ticketKey, { awaiting, awaitingBefore }) {
    const { status, phase, reason, retry, reasonCode, memoryItems, branchName = "", pullRequestUrl = "", pendingPullRequest = null } =
      describeTicketResult({ summary, ticketKey, awaiting: awaiting.has(ticketKey) });
    const item = await this.workItems.get(ticketKey);
    const repoTarget = summary.triage.find((entry) => entry.ticket_key === ticketKey)?.repo_target;
    const settled =
      isDeferredStatus(status) && !pendingPullRequest
        ? this.describeDeferral(item, { status, reason, reasonCode })
        : { status, reason, attempts: nextAttempt(item.attempts, retry) };
    await this.workItems.update(ticketKey, {
      phase,
      ...settled,
      branchName,
      pullRequestUrl,
      memoryItems,
      pendingPullRequest,
      ...(repoTarget ? { repoTarget } : {})
    });

    const event = { ticketKey, status, reasonCode };
    if (!isDeferredStatus(status)) {
      this.emit("ticket.triaged", { ticketKey, status });
    }
    if (awaiting.has(ticketKey) && !awaitingBefore.has(ticketKey)) {
      this.emit("approval.requested", { level: "WARN", ...event });
    } else if (status === "failed") {
      this.emit("ticket.failed", { level: "ERROR", ...event });
    } else if (status === "blocked" || status === "needs_human") {
      this.emit("ticket.blocked", { level: "WARN", ...event });
    }
    if (pendingPullRequest && status !== "failed") {
      this.emit("ticket.deferred", { level: "WARN", ...event });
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

      if (isDeferredError(error)) {
        const deferral = { status: deferredStatusOf(error), reason: error.message, reasonCode: error.code };
        await this.workItems.update(ticketKey, this.describeDeferral(await this.workItems.get(ticketKey), deferral));
        continue;
      }

      const item = await this.workItems.get(ticketKey);
      const retry = isRuntimeUnavailableCode(error.code) ? "later" : "failed";
      await this.workItems.update(ticketKey, {
        status: "failed",
        reason: error.message,
        attempts: nextAttempt(item.attempts, retry)
      });
      this.emit("ticket.failed", { level: "ERROR", ticketKey, status: "failed", reasonCode: error.code });
    }
  }
}
