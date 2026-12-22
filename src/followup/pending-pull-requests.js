import { isDeferredError, isRunStoppedError } from "../agent-runtime/runtime-usage-ledger.js";
import { toPublicUrl } from "../orchestration/work-item-store.js";

/**
 * Finishes work whose branch was pushed but whose pull request could not be opened. It looks for the
 * pull request first and never runs an agent or a push again, so trying in every cycle is free.
 */
export class PendingPullRequests {
  constructor({ services, workItems, logger, emit, maxAttempts, abortSignal = null }) {
    this.services = services;
    this.workItems = workItems;
    this.logger = logger;
    this.emit = emit;
    this.maxAttempts = maxAttempts;
    this.abortSignal = abortSignal;
  }

  /**
   * `waiting` pull requests are still likely to be opened. `unavailable` says that Bitbucket opens
   * none at the moment, so that new tickets would end the same way after paid work.
   */
  async run() {
    const result = { opened: [], waiting: 0, unavailable: false };
    for (const item of (await this.workItems.list()).filter((entry) => entry.pendingPullRequest)) {
      if (this.abortSignal?.aborted) {
        break;
      }
      try {
        await this.open(item);
        result.opened.push(item.ticketKey);
      } catch (error) {
        if (isRunStoppedError(error)) {
          break;
        }
        const attempts = await this.recordFailure(item, error);
        result.unavailable ||= isDeferredError(error);
        result.waiting += attempts < this.maxAttempts ? 1 : 0;
      }
    }
    return result;
  }

  async open({ ticketKey, pendingPullRequest }) {
    const { executionAgent, workflowStore } = this.services;
    const result = await executionAgent.openPendingPullRequest(pendingPullRequest);
    await workflowStore?.markPhase(ticketKey, "implementationCheck", "pr_opened", "pr_opened");
    await this.workItems.update(ticketKey, {
      pendingPullRequest: null,
      phase: "execution",
      status: "pr_opened",
      reason: result.reason,
      branchName: result.branchName,
      pullRequestUrl: result.pullRequestUrl,
      attempts: { count: 0, retryAt: "" }
    });
    this.emit("pr.opened", { ticketKey, status: "pr_opened", pullRequestUrl: toPublicUrl(result.pullRequestUrl) });
  }

  async recordFailure({ ticketKey, pendingPullRequest }, error) {
    const attempts = (pendingPullRequest.attempts ?? 0) + 1;
    const needsHuman = attempts >= this.maxAttempts;
    this.logger.warn("Pull request could not be opened", { ticketKey, error: error.message });
    await this.workItems.update(ticketKey, {
      pendingPullRequest: { ...pendingPullRequest, attempts },
      ...(needsHuman ? { status: "needs_human" } : {}),
      reason: `the branch ${pendingPullRequest.branchName} is pushed, but its pull request could not be opened: ${error.message}. Exodia keeps trying, and takes over a pull request that a person opens for the branch`
    });
    if (attempts === this.maxAttempts) {
      this.emit("ticket.blocked", { level: "WARN", ticketKey, status: "needs_human", reasonCode: error.code });
    }
    return attempts;
  }
}
