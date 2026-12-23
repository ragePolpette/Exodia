import { isDeferredError, isRunStoppedError } from "../agent-runtime/runtime-usage-ledger.js";
import { assessFailure } from "../execution/publication-store.js";
import { buildOutcomeInsight } from "../memory/semantic-insights.js";
import { createFollowUpState } from "../orchestration/work-item-store.js";
import { describeBridgeCode } from "../mcp/service-outage.js";
import { isWorkIncident } from "../process/work-incident.js";
import { redactText } from "../security/redaction.js";
import { isAuthorizedReviewer, replyPrefix, selectFeedback } from "./pull-request-feedback.js";
import { PullRequestRound } from "./pull-request-round.js";

const maxHandledIds = 500;
const maxLessonAttempts = 10;
const maxReplyLength = 1000;
const maxNoteLength = 300;
const closedStates = { MERGED: "merged", DECLINED: "declined", SUPERSEDED: "declined" };

function remember(known, added) {
  return [...new Set([...known, ...added.map(String)])].slice(-maxHandledIds);
}

function resolvePullRequestId(record) {
  return Number(record.pr_id) || Number(/\/pull-requests\/(\d+)/.exec(record.pr_url ?? "")?.[1]) || null;
}

/** Ticket memory is the source of truth for open pull requests; this gives each one its follow-up state. */
export async function trackPullRequests({ records, workItems }) {
  const items = new Map((await workItems.list()).map((item) => [item.ticketKey, item]));
  for (const record of records) {
    const pullRequestId = resolvePullRequestId(record);
    const item = items.get(record.ticket_key);
    // A pull request of the mock adapter exists nowhere, so there is nothing to follow.
    if (record.last_outcome !== "pr_opened" || !pullRequestId || `${record.pr_url}`.startsWith("mock:")) {
      continue;
    }
    if (item?.followUp && item.pullRequestId === pullRequestId) {
      continue;
    }

    await workItems.update(record.ticket_key, {
      repoTarget: record.repo_target,
      phase: "execution",
      status: "pr_opened",
      // Whatever an earlier attempt ended with is over.
      reason: (item?.status === "pr_opened" && item.reason) || record.short_reason,
      attempts: { count: 0, retryAt: "" },
      branchName: record.branch_name,
      pullRequestUrl: record.pr_url,
      pullRequestId,
      followUp: createFollowUpState()
    });
  }
}

/**
 * Follows the pull requests Exodia opened until a person merges or declines them, and answers
 * review comments and failed builds in between. It never merges, approves or declines.
 */
export class PullRequestFollowUpService {
  constructor({ config, services, workItems, logger, emit, dryRun, abortSignal = null }) {
    this.config = config;
    this.services = services;
    this.workItems = workItems;
    this.logger = logger;
    this.emit = emit;
    this.dryRun = dryRun;
    this.abortSignal = abortSignal;
    this.bitbucketAdapter = services.adapters.bitbucket;
    this.round = new PullRequestRound({ services, config, logger });
  }

  /**
   * Returns how many pull requests had something to do and how many could not be read. `unpublished`
   * are the reasons why the finished commits of rounds could not be pushed.
   */
  async run() {
    const { ticketMemoryAdapter, executionAgent } = this.services;
    const records = await ticketMemoryAdapter.listRecords();
    await trackPullRequests({ records, workItems: this.workItems });
    const tracked = (await this.workItems.list()).filter(
      (item) => ["open", "needs_human"].includes(item.followUp?.state) || item.followUp?.lessonPending
    );
    const result = { handled: 0, unreadable: 0, unpublished: [], worked: [] };
    if (tracked.length === 0) {
      return result;
    }

    const { mode } = await executionAgent.resolvePolicy();
    const recordByTicket = new Map(records.map((record) => [record.ticket_key, record]));
    for (const item of tracked) {
      if (this.abortSignal?.aborted) {
        break;
      }

      try {
        const handled = await this.followUp(item, recordByTicket.get(item.ticketKey), mode, result.unpublished);
        if (handled) {
          result.handled += 1;
          result.worked.push(item.ticketKey);
        }
      } catch (error) {
        if (isRunStoppedError(error)) {
          break;
        }
        result.unreadable += 1;
        this.logger.warn("Pull request could not be followed", { ticketKey: item.ticketKey, error: error.message });
        await this.note(item, `the pull request could not be read: ${error.message}`);
        if (isDeferredError(error)) {
          // The others would run into the same: they are all looked at again in the next cycle.
          break;
        }
      }
    }
    return result;
  }

  async followUp(item, record, mode, unpublished) {
    if (!record) {
      return false;
    }
    const pullRequest = await this.bitbucketAdapter.getPullRequest(item.pullRequestId);
    const closed = closedStates[pullRequest.state];
    if (closed) {
      return this.close({ item, record, pullRequest, outcome: closed });
    }
    if (pullRequest.state !== "OPEN") {
      throw new Error(`unexpected pull request state "${pullRequest.state}"`);
    }
    // Switched off, Exodia still has to know which pull requests are closed: they limit new tickets.
    if (!this.config.followUp.enabled) {
      if (item.followUp.actionable && !this.dryRun) {
        await this.updateFollowUp(item.ticketKey, { actionable: false });
      }
      await this.note(item, "");
      return false;
    }
    if (mode === "real" && (await this.finishRound({ item, record, unpublished }))) {
      return true;
    }

    // One after the other: two connections at once could both try to renew the same sign-in.
    const comments = await this.bitbucketAdapter.listPullRequestComments(item.pullRequestId);
    const statuses = await this.readStatuses(item);
    const feedback = selectFeedback({
      comments,
      statuses,
      followUp: item.followUp,
      allowedReviewers: this.config.followUp.allowedReviewers
    });
    if (!feedback.actionable) {
      await this.wait(item, feedback);
      return false;
    }
    if (mode !== "real") {
      return this.plan(item, feedback);
    }
    if (item.followUp.rounds >= this.config.followUp.maxRoundsPerPullRequest) {
      return this.askForHelp({
        item,
        feedback,
        reason: `${item.followUp.rounds} rounds of changes did not settle the review`
      });
    }
    return this.work({ item, record, pullRequest, feedback });
  }

  /** The state of the builds is one thing among others: without it the review goes on. */
  async readStatuses(item) {
    let statuses = [];
    let problem;
    try {
      statuses = await this.bitbucketAdapter.listPullRequestStatuses(item.pullRequestId);
      problem = statuses.find((status) => status.incomplete)?.description ?? "";
    } catch (error) {
      if (isRunStoppedError(error) || error.code === "MCP_SIGN_IN_REQUIRED") {
        throw error;
      }
      problem = error.message;
    }
    if (await this.note(item, problem && `the state of the builds is unknown: ${problem}`)) {
      this.logger.warn("The state of the builds is unknown", { ticketKey: item.ticketKey, reason: problem });
    }
    return statuses;
  }

  /** What Exodia could not find out about a pull request, shown with its work item. True when it is news. */
  async note(item, text) {
    const note = redactText(text, this.config.security?.redaction).slice(0, maxNoteLength);
    if (note === (item.followUp.note ?? "")) {
      return false;
    }
    await this.updateFollowUp(item.ticketKey, { note });
    return note !== "";
  }

  async updateFollowUp(ticketKey, changes, itemChanges = {}) {
    const item = await this.workItems.get(ticketKey);
    return this.workItems.update(ticketKey, { ...itemChanges, followUp: { ...item.followUp, ...changes } });
  }

  async wait(item, feedback) {
    if (this.dryRun || (feedback.acknowledgements.length === 0 && !item.followUp.actionable)) {
      return;
    }
    await this.updateFollowUp(item.ticketKey, {
      actionable: false,
      handledCommentIds: remember(item.followUp.handledCommentIds, feedback.acknowledgements.map(({ id }) => id))
    });
  }

  async plan(item, feedback) {
    const reason = `${this.dryRun ? "dry run" : "execution disabled"}: would answer ${feedback.requests.length} review comment(s) and ${feedback.failures.length} failed build(s)`;
    if (item.reason !== reason) {
      await this.workItems.update(item.ticketKey, { phase: "follow_up", status: "in_review", reason });
      this.emit("pr.followup", { ticketKey: item.ticketKey, status: "planned", pullRequestUrl: item.pullRequestUrl });
    }
    return true;
  }

  async work({ item, record, pullRequest, feedback }) {
    const { ticketKey } = item;
    const round = item.followUp.rounds + 1;
    await this.updateFollowUp(ticketKey, { actionable: true }, { phase: "follow_up", status: "running", reason: "" });
    const result = await this.round.run({
      item,
      record,
      pullRequest,
      feedback,
      round,
      // Counted before the work, so that a round that kills the process still counts.
      onStarted: () => this.updateFollowUp(ticketKey, { rounds: round, state: "open" })
    });
    this.logger.info("Pull request follow-up round ended", { ticketKey, round, status: result.status });

    if (result.status === "needs_human") {
      return this.askForHelp({ item, feedback, reason: result.reason, reasonCode: result.reasonCode });
    }
    if (result.status === "deferred" || result.status === "retry") {
      await this.updateFollowUp(
        ticketKey,
        { rounds: result.status === "deferred" ? item.followUp.rounds : round },
        { status: this.abortSignal?.aborted ? "interrupted" : "in_review", reason: `will be retried: ${result.reason}` }
      );
      this.emit("pr.followup", {
        level: "WARN",
        ticketKey,
        status: result.status,
        reasonCode: result.reasonCode,
        pullRequestUrl: item.pullRequestUrl
      });
      return true;
    }

    await this.settleRound({ item, record, feedback, result });
    return true;
  }

  async settleRound({ item, record, feedback, result }) {
    const { ticketKey } = item;
    // Saved right after the push and before the replies: losing a reply is better than redoing the work.
    await this.settleFeedback(
      ticketKey,
      feedback,
      { state: "open" },
      { phase: "follow_up", status: "in_review", reason: result.reason }
    );
    await this.services.publications.markPublished({
      ticketKey,
      kind: "round",
      branchName: record.branch_name,
      commitSha: result.commitSha
    });
    await this.services.ticketMemoryAdapter.upsertRecords([
      { ...record, changed_files: [...new Set([...(record.changed_files ?? []), ...result.changedFiles])] }
    ]);
    this.emit("pr.followup", { ticketKey, status: "updated", pullRequestUrl: item.pullRequestUrl });
    await this.reply(item, feedback, `Addressed in ${result.commitSha.slice(0, 12)}. ${result.reason}`);
  }

  /**
   * A round that was committed, but whose run ended before the feedback was settled. True when that
   * was all there is to do now: no comment is read while its commit cannot be pushed, because the
   * next round could not be pushed either.
   */
  async finishRound({ item, record, unpublished }) {
    const { publications } = this.services;
    const unfinished = await publications.get(item.ticketKey);
    if (unfinished?.kind !== "round" || unfinished.state !== "committed") {
      return false;
    }

    try {
      await this.round.push(unfinished, { resume: true });
    } catch (error) {
      if (isRunStoppedError(error)) {
        throw error;
      }
      if (isWorkIncident(error)) {
        await publications.save({ ...unfinished, state: "published", commitSha: unfinished.startSha, remote: undefined });
        return this.askForHelp({ item, feedback: unfinished.feedback, reason: error.message, reasonCode: error.code });
      }
      if (await this.recordUnpushed({ item, publication: unfinished, error })) {
        unpublished.push(error);
        return true;
      }
      // Somebody pushed something else in the meantime: the feedback is worked on again.
      this.logger.warn("The commit of an interrupted round cannot be pushed any more", { ticketKey: item.ticketKey });
      await publications.save({ ...unfinished, state: "published", commitSha: unfinished.startSha });
      return false;
    }
    await this.settleRound({ item, record, feedback: unfinished.feedback, result: unfinished.result });
    return true;
  }

  /** False when the commit can never be pushed. Otherwise it is tried again in every cycle, and a person is told in the end. */
  async recordUnpushed({ item, publication, error }) {
    const { ticketKey } = item;
    const tries = (publication.tries ?? 0) + 1;
    const { isFinal, isHandedOver, reason } = assessFailure({ ...publication, pushed: false }, error, {
      problem: redactText(error.message, this.config.security?.redaction),
      tries,
      maxTries: this.config.unattended.maxAttemptsPerTicket
    });
    if (isFinal) {
      return false;
    }
    this.logger.warn("The commit of a round could not be pushed", { ticketKey, reason });
    await this.services.publications.save({ ...publication, tries, handedOver: isHandedOver });
    await this.updateFollowUp(
      ticketKey,
      { note: "", state: isHandedOver ? "needs_human" : "open" },
      { phase: "follow_up", status: isHandedOver ? "needs_human" : "in_review", reason }
    );
    if (isHandedOver && !publication.handedOver) {
      this.emit("pr.needs_human", {
        level: "WARN",
        ticketKey,
        status: "needs_human",
        reasonCode: describeBridgeCode(error),
        pullRequestUrl: item.pullRequestUrl
      });
    }
    return true;
  }

  async settleFeedback(ticketKey, feedback, changes, itemChanges) {
    const { followUp } = await this.workItems.get(ticketKey);
    return this.updateFollowUp(
      ticketKey,
      {
        actionable: false,
        handledCommentIds: remember(
          followUp.handledCommentIds,
          [...feedback.requests, ...feedback.acknowledgements].map(({ id }) => id)
        ),
        handledFailures: remember(followUp.handledFailures, feedback.failureSignatures),
        ...changes
      },
      itemChanges
    );
  }

  async askForHelp({ item, feedback, reason, reasonCode = "" }) {
    const alreadyAsked = item.followUp.state === "needs_human";
    await this.settleFeedback(
      item.ticketKey,
      feedback,
      { state: "needs_human" },
      { phase: "follow_up", status: "needs_human", reason }
    );
    if (!alreadyAsked) {
      this.emit("pr.needs_human", {
        level: "WARN",
        ticketKey: item.ticketKey,
        status: "needs_human",
        ...(reasonCode ? { reasonCode } : {}),
        pullRequestUrl: item.pullRequestUrl
      });
    }
    // Past the limit every further comment lands here: one answer is enough.
    if (!alreadyAsked || item.followUp.rounds < this.config.followUp.maxRoundsPerPullRequest) {
      await this.reply(item, feedback, `No change was pushed, a person needs to look at this. ${reason}`);
    }
    return true;
  }

  async reply(item, feedback, message) {
    const text = redactText(message, this.config.security?.redaction).replace(/\s+/g, " ").trim();
    const replyIds = [];
    for (const comment of feedback.requests) {
      try {
        const reply = await this.bitbucketAdapter.replyToPullRequestComment(
          item.pullRequestId,
          comment.id,
          `${replyPrefix} ${text}`.slice(0, maxReplyLength)
        );
        replyIds.push(reply.commentId);
      } catch (error) {
        this.logger.warn("Review comment could not be answered", { ticketKey: item.ticketKey, error: error.message });
        break;
      }
    }
    if (replyIds.length > 0) {
      const { followUp } = await this.workItems.get(item.ticketKey);
      await this.updateFollowUp(item.ticketKey, { replyIds: remember(followUp.replyIds, replyIds.filter(Boolean)) });
    }
  }

  async close({ item, record, pullRequest, outcome }) {
    const announced = this.dryRun ? `dry-run:${outcome}` : outcome;
    const isNews = item.followUp.announced !== announced;
    if (isNews) {
      this.emit(`pr.${outcome}`, { ticketKey: item.ticketKey, status: outcome, pullRequestUrl: item.pullRequestUrl });
    }
    if (this.dryRun) {
      if (isNews) {
        await this.updateFollowUp(item.ticketKey, { announced }, { status: outcome, reason: "dry run: not recorded" });
      }
      return isNews;
    }

    // First what must not be lost, then the lesson, which can be retried.
    await this.updateFollowUp(
      item.ticketKey,
      { state: outcome, actionable: false, announced, lessonPending: true },
      { phase: "follow_up", status: outcome, reason: `the pull request was ${outcome}` }
    );
    await this.services.ticketMemoryAdapter.upsertRecords([{ ...record, last_outcome: outcome }]);
    await this.services.workflowStore?.markPhase(item.ticketKey, "", outcome);
    await this.teach({ item, record, pullRequest, outcome });
    return isNews;
  }

  async teach({ item, record, pullRequest, outcome }) {
    const { analysisArtifactStore, implementationArtifactStore, adapters } = this.services;
    const find = async (store) => (await store.list()).find((artifact) => artifact.ticketKey === item.ticketKey);
    const [analysis, implementation] = await Promise.all([
      find(analysisArtifactStore),
      find(implementationArtifactStore)
    ]);
    const insight = buildOutcomeInsight(
      {
        ticket: {
          key: item.ticketKey,
          summary: item.summary,
          productTarget: record.product_target,
          repoTarget: record.repo_target
        },
        pullRequest,
        outcome,
        fixSummary: implementation?.summary || analysis?.proposedFix?.summary,
        cause: analysis?.summary,
        howTo: analysis?.verificationPlan?.summary,
        changedFiles: record.changed_files,
        episodeIds: record.memory_episode_ids,
        reason: outcome === "declined" ? await this.readDeclineReason(item.pullRequestId) : ""
      },
      this.config.security?.redaction
    );
    const saved = await adapters.llmMemory.captureOutcomeInsight(insight);
    const attempts = item.followUp.lessonAttempts + 1;
    // A refusal would be repeated; a memory that did not answer is worth another cycle.
    const unavailable = saved?.source === "fallback" && /^(MCP_|paused|unavailable)/.test(saved.code ?? "");
    await this.updateFollowUp(item.ticketKey, {
      lessonAttempts: attempts,
      lessonPending: unavailable && attempts < maxLessonAttempts
    });
  }

  async readDeclineReason(pullRequestId) {
    try {
      const comments = await this.bitbucketAdapter.listPullRequestComments(pullRequestId);
      return (
        comments
          .filter((comment) => isAuthorizedReviewer(comment, this.config.followUp.allowedReviewers))
          .filter((comment) => !comment.text.trimStart().startsWith(replyPrefix))
          .at(-1)?.text ?? ""
      ).slice(0, 500);
    } catch {
      return "";
    }
  }
}
