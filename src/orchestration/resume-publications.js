import { deferredStatusOf, isDeferredError, isRunStoppedError } from "../agent-runtime/runtime-usage-ledger.js";
import { assessFailure } from "../execution/publication-store.js";
import { describeBridgeCode } from "../mcp/service-outage.js";
import { redactText } from "../security/redaction.js";
import { toPublicUrl } from "./work-item-store.js";

/**
 * Opens the pull requests an earlier run could not open: the network went away after the commit,
 * the account may not open one, or Exodia had to leave while the push was under way. The work is
 * done and paid, so this comes before any new ticket, runs no agent and counts as no attempt.
 *
 * After `unattended.maxAttemptsPerTicket` tries a person is told. Exodia goes on trying, because
 * that is free: the reason may go away, or the person opens the pull request.
 */
export class PublicationResumer {
  constructor({ context, services, workItems, emit = () => {} }) {
    this.context = context;
    this.services = services;
    this.workItems = workItems;
    this.emit = emit;
  }

  /**
   * `results` has the outcome of each ticket it had something to do for. `waiting` counts the pull
   * requests still likely to be opened without a person. `errors` are the reasons of those that are
   * still not open, also after a person was told: they decide about new tickets.
   */
  async run() {
    const { publications, executionAgent, ticketMemoryAdapter } = this.services;
    const outcome = { results: [], waiting: 0, errors: [] };
    const unfinished = await publications.listUnfinished("ticket");
    if (unfinished.length === 0 || (await executionAgent.resolvePolicy()).mode !== "real") {
      return outcome;
    }

    const records = await ticketMemoryAdapter.listRecords();
    for (const publication of unfinished) {
      if (this.context.abortSignal?.aborted) {
        break;
      }
      if (this.isRecorded(publication, records)) {
        await publications.markPublished(publication);
        continue;
      }
      try {
        const result = await executionAgent.resumePublication(publication);
        await this.recordSuccess(publication, result);
        outcome.results.push(result);
      } catch (error) {
        if (isRunStoppedError(error)) {
          break;
        }
        const { result, isWaiting, isFinal } = await this.recordFailure(publication, error);
        outcome.results.push(result);
        outcome.waiting += isWaiting ? 1 : 0;
        if (!isFinal) {
          outcome.errors.push(error);
        }
      }
    }
    return outcome;
  }

  /**
   * The run ended between the two notes: the pull request is known and followed already, perhaps to
   * its end. A record from before the commit is about an earlier pull request of the ticket.
   */
  isRecorded({ ticketKey, branchName, committedAt }, records) {
    const record = records.find((entry) => entry.ticket_key === ticketKey);
    return Boolean(record?.pr_url) && record.branch_name === branchName && Date.parse(record.updated_at) >= Date.parse(committedAt);
  }

  /** The ticket may have no work item: `run` keeps none, and a person may have deleted it. */
  async updateItem({ ticketKey, ticket, branchName }, changes) {
    const known = await this.workItems.get(ticketKey);
    await this.workItems.update(ticketKey, {
      phase: "execution",
      summary: known?.summary || ticket.summary,
      repoTarget: known?.repoTarget || ticket.repoTarget,
      branchName,
      ...changes
    });
  }

  async recordSuccess(publication, result) {
    const { executionAgent, workflowStore } = this.services;
    const { ticketKey } = publication;
    await executionAgent.recordOutcome(publication, result, "real");
    await workflowStore?.markPhase(ticketKey, "implementationCheck", "pr_opened", "pr_opened");
    await this.updateItem(publication, {
      status: "pr_opened",
      reason: "pull request opened for work an earlier run could not publish",
      pullRequestUrl: result.pullRequestUrl,
      attempts: { count: 0, retryAt: "" }
    });
    this.emit("pr.opened", { ticketKey, status: "pr_opened", pullRequestUrl: toPublicUrl(result.pullRequestUrl) });
  }

  async recordFailure(publication, error) {
    const { publications, executionAgent } = this.services;
    const { ticketKey } = publication;
    const { maxAttemptsPerTicket } = this.context.config.unattended;
    const tries = (publication.tries ?? 0) + 1;
    const { isFinal, isHandedOver, reason } = assessFailure(publication, error, {
      problem: redactText(error.message, this.context.config.security?.redaction),
      tries,
      maxTries: maxAttemptsPerTicket
    });
    this.context.logger.warn("Finished work could not be published", { ticketKey, reason });
    if (isFinal) {
      await publications.remove(ticketKey);
    } else {
      await publications.save({ ...publication, tries, handedOver: isHandedOver });
    }

    const status = isHandedOver ? "needs_human" : isDeferredError(error) ? deferredStatusOf(error) : "failed";
    const reasonCode = describeBridgeCode(error);
    await this.updateItem(publication, {
      status,
      reason,
      // Nothing is left to publish: without this the ticket would be paid for once more.
      ...(isFinal ? { attempts: { count: maxAttemptsPerTicket, retryAt: "" } } : {})
    });
    if (isHandedOver && !publication.handedOver) {
      this.emit("ticket.blocked", { level: "WARN", ticketKey, status, reasonCode });
    }
    const extras = { branchName: publication.branchName, commitMessage: publication.commitMessage, reasonCode };
    return {
      result: executionAgent.service.buildPlannedResult(publication.ticket, isHandedOver ? "blocked" : status, reason, extras),
      isWaiting: !isHandedOver,
      isFinal
    };
  }
}
