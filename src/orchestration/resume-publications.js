import { describeBridgeCode, isDefinitiveGitRefusal } from "../mcp/service-outage.js";
import { redactText } from "../security/redaction.js";
import { toPublicUrl } from "./work-item-store.js";

const maxTries = 20;

/**
 * Opens the pull requests an earlier run could not open: the network went away after the commit,
 * or Exodia had to leave while the push was under way. The work is done and paid, so this comes
 * before any new ticket and does not count as an attempt.
 */
export class PublicationResumer {
  constructor({ context, services, workItems, emit }) {
    this.context = context;
    this.services = services;
    this.workItems = workItems;
    this.emit = emit;
  }

  /** Returns the tickets it had something to do for. */
  async run() {
    const { publications, executionAgent } = this.services;
    const unfinished = await publications.listUnfinished("ticket");
    if (unfinished.length === 0 || (await executionAgent.resolvePolicy()).mode !== "real") {
      return [];
    }

    const worked = [];
    for (const publication of unfinished) {
      if (this.context.abortSignal?.aborted) {
        break;
      }
      worked.push(publication.ticketKey);
      try {
        const result = await executionAgent.resumePublication(publication);
        if (result.status === "pr_opened") {
          await this.recordSuccess(publication, result);
        } else {
          await this.recordFailure(publication, new Error(result.reason));
        }
      } catch (error) {
        await this.recordFailure(publication, error);
      }
    }
    return worked;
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

  async recordFailure(publication, error) {
    const { publications } = this.services;
    const { ticketKey } = publication;
    const message = redactText(error.message, this.context.config.security?.redaction);
    this.context.logger.warn("Finished work could not be published", { ticketKey, error: message });
    const tries = (publication.tries ?? 0) + 1;
    if (!isDefinitiveGitRefusal(error) && tries < maxTries) {
      await publications.save({ ...publication, tries });
      await this.workItems.update(ticketKey, { status: "failed", reason: `finished, but not published yet: ${message}` });
      return;
    }

    await publications.remove(ticketKey);
    await this.workItems.update(ticketKey, {
      status: "needs_human",
      reason: `finished on the local branch ${publication.branchName} (${publication.commitSha.slice(0, 12)}), but it cannot be published: ${message}`,
      attempts: { count: this.context.config.unattended.maxAttemptsPerTicket, retryAt: "" }
    });
    this.emit("ticket.blocked", {
      level: "WARN",
      ticketKey,
      status: "needs_human",
      reasonCode: describeBridgeCode(error)
    });
  }
}
