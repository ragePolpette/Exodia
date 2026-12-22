import { isRuntimeUnavailableCode } from "../agent-runtime/runtime-diagnostics.js";
import { isDeferredError, isRunStoppedError } from "../agent-runtime/runtime-usage-ledger.js";
import { buildWorktreeKey } from "../memory/worktree-claim.js";
import { redactText } from "../security/redaction.js";
import { buildReviewFeedback } from "./pull-request-feedback.js";

const maxFailedSteps = 5;

function outcome(status, reason, extras = {}) {
  return { status, reason, ...extras };
}

/**
 * One round of work on an open pull request, with the same gates as a new ticket: implementation,
 * its verification, preflight, diff gate, path policy, allowlisted commit and a plain push.
 *
 * Results: `updated` (pushed), `needs_human` (nothing was pushed, a person must decide), `retry`
 * (Exodia's own problem, the round counts), `deferred` (nothing was tried, the round does not count).
 */
export class PullRequestRound {
  constructor({ services, config, logger }) {
    this.executionAgent = services.executionAgent;
    this.agentRuntime = services.agentRuntime;
    this.bitbucketAdapter = services.adapters.bitbucket;
    this.config = config;
    this.logger = logger;
  }

  async run({ item, record, pullRequest, feedback, round, onStarted }) {
    const agent = this.executionAgent;
    const ticket = {
      key: item.ticketKey,
      projectKey: record.project_key,
      summary: item.summary || pullRequest.title,
      description: "",
      productTarget: record.product_target,
      repoTarget: record.repo_target
    };
    const branchName = record.branch_name;
    const problem = this.findBranchProblem(branchName, pullRequest);
    if (problem) {
      return outcome("needs_human", problem);
    }
    if (agent.resolveAllowedCommitPaths(ticket).length === 0) {
      return outcome("needs_human", `path policy denies all changes: no allowedPathPrefixesByRepo entry for ${ticket.repoTarget}`);
    }

    let claim = null;
    let checkedOut = false;
    let started = false;
    let pushed = false;
    try {
      agent.assertNotStopping();
      this.agentRuntime.assertRunBudget("implementation");
      claim = await agent.worktreeClaims.acquire(
        buildWorktreeKey({ workspaceRoot: agent.resolveWorkspaceRoot(), repoTarget: ticket.repoTarget }),
        { branchName, ticketKey: ticket.key }
      );
      if (!claim.acquired) {
        return outcome("deferred", claim.reason, { reasonCode: "worktree_claimed" });
      }

      const failedSteps = await this.readFailedSteps(pullRequest, feedback);
      await this.bitbucketAdapter.checkoutPullRequestBranch(ticket, branchName);
      // Only now: a checkout refused because of somebody's changes must not end in a reset.
      checkedOut = true;
      await onStarted();
      started = true;
      const result = await this.implement({
        ticket,
        record,
        branchName,
        round,
        reviewFeedback: buildReviewFeedback({ pullRequest, feedback, failedSteps, round })
      });
      pushed = result.status === "updated";
      return result;
    } catch (error) {
      if (isDeferredError(error)) {
        return outcome("deferred", error.message, { reasonCode: error.code });
      }
      this.logger.error("Pull request follow-up failed", { ticketKey: ticket.key, error: error.message });
      return outcome(started ? "retry" : "deferred", error.message, { reasonCode: "followup_error" });
    } finally {
      if (checkedOut && !pushed) {
        await agent.resetTicketWorkspace(ticket, branchName, "real");
      }
      await agent.worktreeClaims.release(claim);
    }
  }

  // The branch was created by Exodia for this ticket. Anything else is not Exodia's to push to.
  findBranchProblem(branchName, pullRequest) {
    const baseBranches = [
      this.bitbucketAdapter.baseBranch,
      this.config.execution.baseBranch,
      ...(this.config.execution.allowedBaseBranches ?? [])
    ];
    if (!branchName || baseBranches.includes(branchName)) {
      return "the ticket has no branch of its own, Exodia does not push to a base branch";
    }
    return pullRequest.sourceBranch && pullRequest.sourceBranch !== branchName
      ? "the pull request no longer comes from the branch Exodia created"
      : "";
  }

  async readFailedSteps(pullRequest, feedback) {
    if (feedback.failures.length === 0) {
      return [];
    }

    try {
      const steps = await this.bitbucketAdapter.getPullRequestFailureOutput(pullRequest.id);
      return steps
        .slice(0, maxFailedSteps)
        .map((step) => ({ step: step.step, log: redactText(step.log, this.config.security?.redaction) }));
    } catch (error) {
      if (isRunStoppedError(error) || error.code === "MCP_SIGN_IN_REQUIRED") {
        throw error;
      }
      this.logger.warn("Build output is not available, continuing with the build status", { error: error.message });
      return [];
    }
  }

  async implement({ ticket, record, branchName, round, reviewFeedback }) {
    const agent = this.executionAgent;
    const item = {
      ticket,
      decision: {
        ticket_key: ticket.key,
        status_decision: "feasible",
        product_target: ticket.productTarget,
        repo_target: ticket.repoTarget,
        confidence: record.confidence,
        short_reason: "follow-up of an open pull request",
        implementation_hint: record.implementation_hint
      }
    };
    const { implementationPrompt, implementationVerificationPrompt } = await agent.buildPrompts();
    const payload = {
      branchName,
      commitMessage: `fix(${ticket.key}): address review feedback (round ${round})`,
      pullRequestTitle: `[${ticket.key}] ${ticket.summary}`
    };
    const loop = await agent.runImplementationLoop({
      item,
      scopedTicket: ticket,
      implementationPrompt,
      implementationVerificationPrompt,
      executionMode: "real",
      payload,
      analysisArtifact: (await agent.loadAnalysisArtifacts()).get(ticket.key) ?? agent.buildFallbackAnalysis(item),
      diagnostics: null,
      reviewFeedback
    });
    const { implementation } = loop;
    if (!implementation) {
      return outcome("needs_human", "the implementation phase is disabled");
    }
    if (implementation.status !== "completed") {
      return this.describeUnfinished(implementation);
    }

    const preflight = await agent.runPreflightChecks(item, ticket, payload, "real");
    if (preflight.status !== "approved") {
      return outcome("needs_human", preflight.reason);
    }

    agent.assertNotStopping();
    const commit = await this.bitbucketAdapter.createCommit(ticket, branchName, payload.commitMessage, {
      allowedPaths: agent.resolveAllowedCommitPaths(ticket)
    });
    if (commit?.skipped) {
      return outcome("needs_human", `no change was needed: ${implementation.summary || "no reason given"}`);
    }

    await this.bitbucketAdapter.pushBranch(ticket, branchName, { hasPullRequest: true });
    return outcome("updated", implementation.summary, {
      commitSha: commit.commitSha ?? "",
      changedFiles: commit.committedPaths ?? []
    });
  }

  describeUnfinished(implementation) {
    if (!implementation.failureKind?.startsWith("runtime_")) {
      return outcome("needs_human", implementation.summary || "the implementation could not be completed");
    }
    const code = implementation.runtimeDiagnostics?.code ?? "";
    return outcome(isRuntimeUnavailableCode(code) ? "deferred" : "retry", implementation.summary, { reasonCode: code });
  }
}
