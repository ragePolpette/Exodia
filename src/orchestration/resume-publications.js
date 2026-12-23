import { deferredStatusOf, isDeferredError, isRunStoppedError } from "../agent-runtime/runtime-usage-ledger.js";
import { describeUnpublished } from "../execution/publication-store.js";
import { describeBridgeCode, isDefinitiveGitRefusal, isServerUnavailable, isServiceOutage } from "../mcp/service-outage.js";
import { redactText } from "../security/redaction.js";
import { toPublicUrl } from "./work-item-store.js";

/**
 * Opens the pull requests an earlier run could not open: the network went away after the commit,
 * the account may not open one, or Exodia had to leave while the push was under way. The work is
 * done and paid, so this comes before any new ticket, runs no agent and counts as no attempt.
 *
 * After `unattended.maxAttemptsPerTicket` cycles a person is told. Exodia goes on trying, because
 * that is free: the reason may go away, or the person opens the pull request.
 */
export class PublicationResumer {
  constructor({ context, services, workItems, emit }) {
    this.context = context;
    this.services = services;
    this.workItems = workItems;
    this.emit = emit;
  }

  /**
   * `worked` are the tickets it had something to do for. `waiting` counts the pull requests still
   * likely to be opened. `unavailable` says that none can be opened at the moment, so that new
   * tickets would end the same way after paid work.
   */
  async run() {
    const { publications, executionAgent } = this.services;
    const outcome = { worked: [], waiting: 0, unavailable: false };
    const unfinished = await publications.listUnfinished("ticket");
    if (unfinished.length === 0 || (await executionAgent.resolvePolicy()).mode !== "real") {
      return outcome;
    }

    for (const publication of unfinished) {
      if (this.context.abortSignal?.aborted) {
        break;
      }
      try {
        await this.recordSuccess(publication, await executionAgent.resumePublication(publication));
      } catch (error) {
        if (isRunStoppedError(error)) {
          break;
        }
        const isWaiting = await this.recordFailure(publication, error);
        outcome.waiting += isWaiting ? 1 : 0;
        outcome.unavailable ||= isServerUnavailable(error) || (isWaiting && isServiceOutage(error));
      }
      outcome.worked.push(publication.ticketKey);
    }
    return outcome;
  }

  async recordSuccess({ ticketKey, ticket, decision }, result) {
    const { executionAgent, workflowStore } = this.services;
    await executionAgent.recordOutcome({ ticket, decision }, result, "real");
    await workflowStore?.markPhase(ticketKey, "implementationCheck", "pr_opened", "pr_opened");
    await this.workItems.update(ticketKey, {
      phase: "execution",
      status: "pr_opened",
      reason: "pull request opened for work an earlier run could not publish",
      branchName: result.branchName,
      pullRequestUrl: result.pullRequestUrl,
      attempts: { count: 0, retryAt: "" }
    });
    this.emit("pr.opened", { ticketKey, status: "pr_opened", pullRequestUrl: toPublicUrl(result.pullRequestUrl) });
  }

  /** True while the pull request is still likely to be opened without a person. */
  async recordFailure(publication, error) {
    const { publications } = this.services;
    const { ticketKey } = publication;
    const { maxAttemptsPerTicket } = this.context.config.unattended;
    // What git refuses is looked for on the local branch, wherever an earlier push got to.
    const isRefusedByGit = isDefinitiveGitRefusal(error);
    const reason = describeUnpublished(
      isRefusedByGit ? { ...publication, pushed: false } : publication,
      redactText(error.message, this.context.config.security?.redaction)
    );
    this.context.logger.warn("Finished work could not be published", { ticketKey, reason });
    if (isRefusedByGit) {
      await publications.remove(ticketKey);
      await this.handOver(ticketKey, error, {
        reason: `${reason}. It would be refused again, so a person has to publish it`,
        attempts: { count: maxAttemptsPerTicket, retryAt: "" }
      });
      return false;
    }

    const tries = (publication.tries ?? 0) + 1;
    const handedOver = tries >= maxAttemptsPerTicket;
    await publications.save({ ...publication, tries, handedOver });
    if (!handedOver) {
      await this.workItems.update(ticketKey, { status: isDeferredError(error) ? deferredStatusOf(error) : "failed", reason });
      return true;
    }

    const advice = { reason: `${reason}. Exodia keeps trying, and takes over a pull request that a person opens for the branch` };
    if (publication.handedOver) {
      await this.workItems.update(ticketKey, advice);
    } else {
      await this.handOver(ticketKey, error, advice);
    }
    return false;
  }

  async handOver(ticketKey, error, changes) {
    await this.workItems.update(ticketKey, { status: "needs_human", ...changes });
    this.emit("ticket.blocked", { level: "WARN", ticketKey, status: "needs_human", reasonCode: describeBridgeCode(error) });
  }
}
