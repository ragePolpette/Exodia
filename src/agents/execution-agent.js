import { loadPrompt } from "../prompts/load-prompt.js";
import { assertGitVersion, runGit } from "../process/run-git.js";
import { ExecutionService } from "../execution/execution-service.js";
import { appendEpisode } from "../contracts/memory-record.js";
import { formatMemoryReference } from "../memory/memory-recall.js";
import { buildExecutionInsight } from "../memory/semantic-insights.js";
import { buildWorktreeKey, WorktreeClaims } from "../memory/worktree-claim.js";
import { VerificationService } from "../verification/verification-service.js";
import { AgentPromptContextBuilder } from "../agent-runtime/agent-prompt-context.js";
import { resolveVerificationLoops } from "../agent-runtime/agent-runtime-contracts.js";
import { isDeferredStatus } from "../contracts/harness-contracts.js";
import { createRunCancelledError, deferredStatusOf, isDeferredError, isRunStoppedError } from "../agent-runtime/runtime-usage-ledger.js";
import { buildChangeNames, toPublishableTicket } from "../execution/change-names.js";
import { assertNothingPushed, readRemoteState } from "../execution/remote-watch.js";
import { assessFailure, holdsCommit } from "../execution/publication-store.js";
import { describeBridgeCode, isServiceOutage } from "../mcp/service-outage.js";
import { readGitSettings } from "../process/git-settings.js";
import { isWorkIncident } from "../process/work-incident.js";
import { redactText } from "../security/redaction.js";

function unique(values) {
  return [...new Set((values ?? []).filter(Boolean))];
}

function normalizeList(values) {
  return Array.isArray(values) ? values.filter(Boolean) : [];
}

function sanitizeSingleLine(value) {
  return `${value ?? ""}`.replace(/\s+/g, " ").trim();
}

function compactText(value, maxLength = 1200) {
  const text = `${value ?? ""}`.replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return text.length > maxLength ? `${text.slice(0, maxLength - 3).trim()}...` : text;
}

function markdownList(values, { maxItems = 8, redaction } = {}) {
  const list = normalizeList(values)
    .map((value) => compactText(redactText(`${value}`, redaction), 300))
    .filter(Boolean);
  if (list.length === 0) {
    return "- None provided";
  }

  const rendered = list.slice(0, maxItems).map((value) => `- ${value}`);
  if (list.length > maxItems) {
    rendered.push(`- ...and ${list.length - maxItems} more`);
  }

  return rendered.join("\n");
}

/** Text of the ticket, marked as a quotation: whoever wrote it is not the author of the pull request. */
function quote(text) {
  return text
    .split("\n")
    .map((line) => `> ${line}`.trimEnd())
    .join("\n");
}

const PULL_REQUEST_SIGNATURE = "Signed-off-by: Exodia";

export class ExecutionAgent {
  constructor({
    bitbucketAdapter,
    jiraAdapter,
    ticketMemoryAdapter,
    semanticMemoryAdapter,
    sqlDbAdapter,
    executionConfig,
    verificationConfig,
    interactionService,
    agentRuntime,
    analysisArtifactStore,
    implementationArtifactStore,
    publications = null,
    logger,
    securityConfig,
    runtimePromptConfig,
    abortSignal = null,
    childRegistry = null
  }) {
    this.bitbucketAdapter = bitbucketAdapter;
    this.jiraAdapter = jiraAdapter;
    this.ticketMemoryAdapter = ticketMemoryAdapter;
    this.semanticMemoryAdapter = semanticMemoryAdapter;
    this.worktreeClaims = new WorktreeClaims({
      semanticMemoryAdapter,
      logger,
      journalFile: runtimePromptConfig?.unattended?.activeWorkFile
    });
    this.sqlDbAdapter = sqlDbAdapter;
    this.executionConfig = executionConfig;
    this.interactionService = interactionService;
    this.agentRuntime = agentRuntime;
    this.analysisArtifactStore = analysisArtifactStore;
    this.implementationArtifactStore = implementationArtifactStore;
    this.publications = publications;
    this.logger = logger;
    this.securityConfig = securityConfig;
    this.promptContextBuilder = new AgentPromptContextBuilder(runtimePromptConfig ?? {});
    this.abortSignal = abortSignal;
    this.service = new ExecutionService();
    this.verificationService = new VerificationService(verificationConfig, {
      abortSignal,
      childRegistry,
      runGitHooks: bitbucketAdapter.options?.runGitHooks === true
    });
  }

  async preparePromptContext() {
    return this.promptContextBuilder.loadInstructionFiles();
  }

  resolveWorkspaceRoot() {
    const workspaceRoot = this.executionConfig.workspaceRoot || this.bitbucketAdapter.workspaceRoot;
    if (!workspaceRoot) {
      throw new Error(
        "Execution requires execution.workspaceRoot (or the Bitbucket adapter workspaceRoot); Exodia never falls back to the current directory"
      );
    }

    return workspaceRoot;
  }

  resolveAllowedCommitPaths(scopedTicket) {
    return this.verificationService.resolveAllowedPathPrefixes(scopedTicket.repoTarget);
  }

  shouldRunImplementation(executionMode) {
    return (
      executionMode === "real" ||
      this.agentRuntime?.provider === "mock" ||
      this.executionConfig.dryRunImplementation === true
    );
  }

  /** Back to `startSha`, which also drops commits that nobody checked; then the ticket branch is left. */
  async resetTicketWorkspace(scopedTicket, { branchName, startSha = "" }, executionMode) {
    if (executionMode !== "real" || !this.bitbucketAdapter.resetWorkspace) {
      return {};
    }

    try {
      await this.bitbucketAdapter.resetWorkspace(scopedTicket, branchName, { commitSha: startSha });
      return { workspaceReset: "done" };
    } catch (error) {
      this.logger?.warn?.("Ticket workspace reset failed", {
        ticketKey: scopedTicket.key,
        branchName,
        error: error.message
      });
      this.worktreeClaims.markUntidy();
      return { workspaceReset: "failed" };
    }
  }

  async finishWithoutPullRequest(scopedTicket, payload, executionMode, status, reason, extras = {}) {
    const resetExtras = await this.resetTicketWorkspace(scopedTicket, payload, executionMode);
    return this.service.buildPlannedResult(scopedTicket, status, reason, {
      ...extras,
      ...resetExtras
    });
  }

  async loadAnalysisArtifacts() {
    const artifacts = await this.analysisArtifactStore?.list?.();
    return new Map((artifacts ?? []).map((artifact) => [artifact.ticketKey, artifact]));
  }

  buildFallbackAnalysis(item) {
    return {
      phase: "analysis",
      provider: "heuristic",
      model: "",
      status:
        item.decision.status_decision === "feasible_low_confidence"
          ? "needs_human"
          : item.decision.status_decision === "blocked" || item.decision.status_decision === "not_feasible"
            ? "blocked"
            : "proposal_ready",
      summary: item.decision.short_reason ?? "",
      feasibility:
        item.decision.status_decision === "feasible"
          ? "feasible"
          : item.decision.status_decision,
      confidence: item.decision.confidence ?? 0,
      productTarget: item.decision.product_target ?? item.ticket.productTarget ?? "unknown",
      repoTarget: item.decision.repo_target ?? item.ticket.repoTarget ?? "UNKNOWN",
      area: item.ticket.area ?? item.decision.product_target ?? "unknown",
      proposedFix: {
        summary: item.decision.implementation_hint ?? item.decision.short_reason ?? "",
        steps: item.decision.implementation_hint ? [item.decision.implementation_hint] : [],
        risks: [],
        assumptions: []
      },
      verificationPlan: {
        summary: "",
        checks: [],
        successCriteria: [],
        maxVerificationLoops: this.agentRuntime?.config?.implementation?.maxVerificationLoops ?? 3
      },
      questions: []
    };
  }

  /** A branch that was pushed once keeps its name, even if somebody renames the ticket. */
  async planBranch(ticket) {
    const published = await this.publications?.get(ticket.key);
    return published?.branchName || this.bitbucketAdapter.planBranch(toPublishableTicket(ticket, this.securityConfig?.redaction));
  }

  async buildInitialPayload(ticket, analysis) {
    return {
      branchName: await this.planBranch(ticket),
      ...buildChangeNames(ticket, analysis, this.verificationService.config, this.securityConfig?.redaction)
    };
  }

  buildExecutionClarificationQuestion(ticket, implementation) {
    const implementationQuestions = normalizeList(implementation?.questions)
      .map((question) => question.question)
      .filter(Boolean)
      .join(" ");

    return [
      `Please clarify ${ticket.key}: execution is waiting for missing implementation details.`,
      implementation?.summary ? `Implementation summary: ${implementation.summary}.` : "",
      implementationQuestions ? `Open questions: ${implementationQuestions}` : "",
      "Reply with the missing functional or technical detail needed to continue the fix."
    ]
      .filter(Boolean)
      .join(" ");
  }

  async runPreflightChecks(item, scopedTicket, payload, executionMode) {
    return this.verificationService.runPreflight({
      item: {
        ...item,
        ticket: scopedTicket
      },
      workspaceRoot: this.resolveWorkspaceRoot(),
      payload,
      executionMode
    });
  }

  async maybeRunDiagnostics(ticket) {
    const request = ticket.diagnostics?.execution;
    if (!request?.query && !request?.statement) {
      return null;
    }

    return this.sqlDbAdapter.runDiagnosticQuery({
      phase: "execution",
      ticketKey: ticket.key,
      ...request
    });
  }

  async checkoutBaseBranch(scopedTicket, executionMode) {
    if (executionMode === "dry-run-mcp") {
      return;
    }

    const baseBranch = this.bitbucketAdapter.baseBranch || this.executionConfig.baseBranch;
    if (baseBranch) {
      await this.bitbucketAdapter.checkoutBranch(scopedTicket, baseBranch);
    }
  }

  /**
   * Notes what is public and what git is told to do, before the agent and the checks run. Also on
   * disk, so that the next run can put the settings back and look at the remote after a crash.
   */
  async watchWorktree(executionMode, options) {
    if (executionMode !== "real" || !this.bitbucketAdapter.listRemoteRefs) {
      return null;
    }
    const workspaceRoot = this.resolveWorkspaceRoot();
    const remote = await readRemoteState(workspaceRoot, this.bitbucketAdapter, options);
    const gitSettings = await readGitSettings(workspaceRoot, { hooks: this.verificationService.runGitHooks });
    await this.worktreeClaims.markWatched({ remote, gitSettings });
    return remote;
  }

  /**
   * Runs a part of the work and then makes sure that nothing was pushed meanwhile, however it ended.
   * When the remote does not answer, `remote.unread` says so and the check is made before the push:
   * finished work is not lost with the network.
   */
  async whileWatching(remote, work) {
    let result;
    let failure = null;
    try {
      result = await work();
    } catch (error) {
      failure = error;
    }
    if (remote && !isWorkIncident(failure)) {
      try {
        await assertNothingPushed(this.resolveWorkspaceRoot(), this.bitbucketAdapter, remote);
        remote.unread = false;
      } catch (error) {
        if (isWorkIncident(error)) {
          failure = error;
        } else {
          remote.unread = true;
          this.logger?.warn?.("The remote could not be compared with its state before the work", { error: error.message });
        }
      }
    }
    if (failure) {
      throw failure;
    }
    return result;
  }

  async runImplementationVerification({
    item,
    scopedTicket,
    prompt,
    executionMode,
    payload,
    analysisArtifact,
    diagnostics,
    reviewFeedback,
    implementation,
    attemptNumber,
    attempts
  }) {
    if (!this.agentRuntime?.isPhaseEnabled("implementation_verification")) {
      return {
        status: "passed",
        summary: "implementation verification runtime is disabled",
        confidence: 1,
        issues: [],
        verificationResults: implementation?.verificationResults ?? [],
        followUp: [],
        questions: []
      };
    }

    try {
      return await this.agentRuntime.verifyImplementation({
        prompt,
        ticket: scopedTicket,
        decision: item.decision,
        verification: item.verification ?? null,
        analysisProposal: analysisArtifact,
        verificationPlan: analysisArtifact?.verificationPlan ?? implementation?.verificationPlan ?? null,
        diagnostics,
        ...(reviewFeedback ? { reviewFeedback } : {}),
        executionMode,
        workspaceRoot: this.resolveWorkspaceRoot(),
        payload,
        implementation,
        attemptNumber,
        previousAttempts: attempts
      });
    } catch (error) {
      if (isRunStoppedError(error) || isWorkIncident(error)) {
        throw error;
      }

      return {
        phase: "implementation_verification",
        provider: this.agentRuntime.provider,
        model: this.agentRuntime.model,
        status: "failed",
        summary: `implementation verification runtime failed: ${error.message}`,
        confidence: 0,
        issues: [error.message],
        verificationResults: implementation?.verificationResults ?? [],
        followUp: ["Review the implementation manually or retry the run."],
        questions: [],
        failureKind: "runtime_verification_failed",
        runtimeDiagnostics: error.diagnostics ?? { code: error.code ?? "" }
      };
    }
  }

  async runImplementationLoop({
    item,
    scopedTicket,
    implementationPrompt,
    implementationVerificationPrompt,
    executionMode,
    payload,
    analysisArtifact,
    diagnostics,
    reviewFeedback = null
  }) {
    if (!this.agentRuntime?.isPhaseEnabled("implementation")) {
      return {
        implementation: null,
        payload,
        attempts: []
      };
    }

    if (!this.shouldRunImplementation(executionMode)) {
      return {
        implementation: null,
        skippedReason: "skipped_dry_run",
        payload,
        attempts: []
      };
    }

    const attempts = [];
    let currentPayload = { ...payload };
    let finalImplementation = null;
    let finalImplementationVerification = null;
    const maxLoops = resolveVerificationLoops(
      analysisArtifact?.verificationPlan?.maxVerificationLoops,
      this.agentRuntime.config.implementation.maxVerificationLoops
    );

    for (let attemptNumber = 1; attemptNumber <= maxLoops; attemptNumber += 1) {
      const implementation = await this.agentRuntime.implementPlan({
        prompt: implementationPrompt,
        ticket: scopedTicket,
        decision: item.decision,
        verification: item.verification ?? null,
        memory: { recall: item.memoryRecall ?? null },
        analysisProposal: analysisArtifact,
        verificationPlan: analysisArtifact?.verificationPlan ?? null,
        diagnostics,
        ...(reviewFeedback ? { reviewFeedback } : {}),
        executionMode,
        workspaceRoot: this.resolveWorkspaceRoot(),
        payload: currentPayload,
        attemptNumber,
        maxVerificationLoops: maxLoops,
        previousAttempts: attempts
      });

      finalImplementation = implementation;

      const attemptRecord = {
        attemptNumber,
        status: implementation.status,
        summary: implementation.summary,
        verificationResults: implementation.verificationResults,
        followUp: implementation.followUp,
        failureKind: implementation.failureKind,
        runtimeDiagnostics: implementation.runtimeDiagnostics,
        implementationVerification: null
      };
      attempts.push(attemptRecord);

      await this.implementationArtifactStore?.upsertArtifacts?.([
        {
          ticket: scopedTicket,
          implementation: {
            ...implementation,
            branchName: currentPayload.branchName,
            commitMessage: currentPayload.commitMessage,
            pullRequestTitle: currentPayload.pullRequestTitle,
            verificationPlan: analysisArtifact?.verificationPlan ?? implementation.verificationPlan
          },
          attemptNumber
        }
      ]);

      if (implementation.status === "completed") {
        const implementationVerification = await this.runImplementationVerification({
          item,
          scopedTicket,
          prompt: implementationVerificationPrompt,
          executionMode,
          payload: currentPayload,
          analysisArtifact,
          diagnostics,
          reviewFeedback,
          implementation,
          attemptNumber,
          attempts
        });
        finalImplementationVerification = implementationVerification;
        attemptRecord.implementationVerification = implementationVerification;

        if (implementationVerification.status === "passed") {
          break;
        }

        if (implementationVerification.status === "needs_changes" && attemptNumber < maxLoops) {
          finalImplementation = {
            ...implementation,
            status: "failed",
            summary: implementationVerification.summary || implementation.summary,
            verificationResults: unique([
              ...normalizeList(implementation.verificationResults),
              ...normalizeList(implementationVerification.verificationResults)
            ]),
            followUp: unique([
              ...normalizeList(implementation.followUp),
              ...normalizeList(implementationVerification.followUp),
              ...normalizeList(implementationVerification.issues)
            ])
          };
          continue;
        }

        finalImplementation = {
          ...implementation,
          status:
            implementationVerification.status === "needs_human"
              ? "needs_human"
              : implementationVerification.status === "blocked"
                ? "blocked"
                : "failed",
          summary: implementationVerification.summary || implementation.summary,
          verificationResults: unique([
            ...normalizeList(implementation.verificationResults),
            ...normalizeList(implementationVerification.verificationResults)
          ]),
          questions: implementationVerification.questions ?? implementation.questions,
          followUp: unique([
            ...normalizeList(implementation.followUp),
            ...normalizeList(implementationVerification.followUp),
            ...normalizeList(implementationVerification.issues)
          ]),
          failureKind:
            implementationVerification.status === "failed"
              ? (implementationVerification.failureKind ?? "implementation_verification_failed")
              : implementation.failureKind,
          runtimeDiagnostics: implementationVerification.runtimeDiagnostics ?? implementation.runtimeDiagnostics
        };
        break;
      }

      if (
        implementation.status === "blocked" ||
        implementation.status === "needs_human" ||
        (implementation.status === "failed" && implementation.failureKind?.startsWith("runtime_"))
      ) {
        break;
      }
    }

    return {
      implementation: finalImplementation,
      implementationVerification: finalImplementationVerification,
      payload: currentPayload,
      attempts
    };
  }

  buildImplementationExtras(implementationLoop) {
    const implementation = implementationLoop.implementation;
    return {
      implementationStatus: implementation?.status ?? implementationLoop.skippedReason ?? "not_run",
      implementationSummary: implementation?.summary ?? "",
      changedFiles: implementation?.changedFiles ?? [],
      verificationResults: implementation?.verificationResults ?? [],
      implementationVerificationStatus: implementationLoop.implementationVerification?.status ?? "not_run",
      implementationVerificationSummary: implementationLoop.implementationVerification?.summary ?? "",
      followUp: implementation?.followUp ?? [],
      failureKind: implementation?.failureKind ?? "",
      runtimeDiagnostics: implementation?.runtimeDiagnostics ?? null,
      implementationAttempts: implementationLoop.attempts.length
    };
  }

  buildPullRequestDescription({
    scopedTicket,
    analysisArtifact,
    implementationExtras,
    diagnostics,
    memoryUsed = [],
    diffStat = "",
    testNotes = []
  }) {
    const redactionConfig = this.securityConfig?.redaction;
    const ticketDescription = compactText(
      redactText(scopedTicket.description || scopedTicket.summary || "", redactionConfig)
    );
    const analysisSummary = compactText(redactText(analysisArtifact?.summary ?? "", redactionConfig));
    const proposedFix = analysisArtifact?.proposedFix ?? {};
    const verificationPlan = analysisArtifact?.verificationPlan ?? {};
    const diagnosticsSummary = diagnostics?.used
      ? compactText(redactText(diagnostics.summary ?? "", redactionConfig), 500)
      : "";

    return [
      ...(testNotes.length > 0
        ? [
            "## Look at the tests first",
            "",
            "This change takes something away from the tests. Exodia lets that pass, so a person has to judge it.",
            "",
            markdownList(testNotes.map(sanitizeSingleLine), { maxItems: 20, redaction: redactionConfig }),
            ""
          ]
        : []),
      `# ${scopedTicket.key}: ${sanitizeSingleLine(redactText(scopedTicket.summary ?? "", redactionConfig))}`,
      "",
      "## Bug",
      ticketDescription ? quote(ticketDescription) : "No ticket description provided.",
      "",
      "## Analysis",
      analysisSummary || "No analysis summary provided.",
      "",
      ...[
        `- Product target: ${scopedTicket.productTarget ?? "unknown"}`,
        `- Repository target: ${scopedTicket.repoTarget ?? "UNKNOWN"}`,
        `- Area: ${analysisArtifact?.area ?? scopedTicket.area ?? "unknown"}`
      ].map((line) => sanitizeSingleLine(redactText(line, redactionConfig))),
      diagnosticsSummary ? `- Diagnostics: ${diagnosticsSummary}` : null,
      "",
      memoryUsed.length > 0 ? "## Memory used" : null,
      memoryUsed.length > 0
        ? markdownList(memoryUsed.map(formatMemoryReference).map(sanitizeSingleLine), { redaction: redactionConfig })
        : null,
      memoryUsed.length > 0 ? "" : null,
      "## Proposed Fix",
      proposedFix.summary ? compactText(redactText(proposedFix.summary, redactionConfig), 700) : "No proposed fix summary provided.",
      "",
      markdownList(proposedFix.steps, { redaction: redactionConfig }),
      "",
      "## Implementation",
      implementationExtras.implementationSummary
        ? compactText(redactText(implementationExtras.implementationSummary, redactionConfig), 700)
        : "Implementation runtime did not provide a summary.",
      "",
      "Changed files:",
      markdownList(implementationExtras.changedFiles, { redaction: redactionConfig }),
      "",
      diffStat ? "Diff stat:" : null,
      diffStat ? ["```", redactText(diffStat, redactionConfig), "```"].join("\n") : null,
      diffStat ? "" : null,
      "## Verification",
      verificationPlan.summary
        ? compactText(redactText(verificationPlan.summary, redactionConfig), 700)
        : "No verification plan summary provided.",
      "",
      "Planned checks:",
      markdownList(verificationPlan.checks, { redaction: redactionConfig }),
      "",
      "Runtime evidence:",
      markdownList(implementationExtras.verificationResults, { redaction: redactionConfig }),
      "",
      `Implementation verifier: ${implementationExtras.implementationVerificationStatus}`,
      implementationExtras.implementationVerificationSummary
        ? compactText(redactText(implementationExtras.implementationVerificationSummary, redactionConfig), 700)
        : null,
      "",
      "Verifier success criteria:",
      markdownList(verificationPlan.successCriteria, { redaction: redactionConfig }),
      "",
      "---",
      PULL_REQUEST_SIGNATURE
    ]
      .filter((line) => line !== null)
      .join("\n");
  }

  async postPullRequestTicketComment(scopedTicket, pullRequest, { branchName, commitResult } = {}) {
    if (!pullRequest?.link || !this.jiraAdapter?.postPullRequestComment) {
      return {};
    }

    try {
      const ticketComment = await this.jiraAdapter.postPullRequestComment(scopedTicket, pullRequest, {
        branchName,
        commitSha: commitResult?.commitSha ?? ""
      });

      return {
        ticketCommentId: ticketComment.commentId ?? "",
        ticketCommentStatus: ticketComment.commentId ? "posted" : "posted_without_id"
      };
    } catch (error) {
      this.logger?.warn?.("Pull request ticket comment failed", {
        ticketKey: scopedTicket.key,
        pullRequestUrl: pullRequest.link,
        error: error.message
      });

      return {
        ticketCommentStatus: "failed"
      };
    }
  }

  async buildPrompts() {
    const basePrompt = await loadPrompt("execution-agent.md");
    return {
      implementationPrompt: await this.promptContextBuilder.buildPrompt(basePrompt, {
        phase: "implementation",
        agentRole: "implementation-agent"
      }),
      implementationVerificationPrompt: await this.promptContextBuilder.buildPrompt(basePrompt, {
        phase: "implementation_verification",
        agentRole: "implementation-verifier"
      })
    };
  }

  /** Checks every execution policy and returns the mode they allow. */
  async resolvePolicy() {
    await this.bitbucketAdapter.assertNoMergePolicy();
    const policy = this.service.resolveMode({
      executionConfig: this.executionConfig,
      verificationConfig: this.verificationService.config,
      bitbucketKind: this.bitbucketAdapter.kind,
      bitbucketAdapter: this.bitbucketAdapter
    });
    if (policy.mode === "real") {
      assertGitVersion(await runGit(process.cwd(), ["--version"]));
    }
    return policy;
  }

  async run(items) {
    const prompts = await this.buildPrompts();
    const policy = await this.resolvePolicy();
    const executionMode = policy.mode;
    const analysisByTicket = await this.loadAnalysisArtifacts();

    this.logger?.info("Execution mode resolved", {
      mode: executionMode,
      trustLevel: policy.trustLevel,
      adapter: this.bitbucketAdapter.kind
    });

    if (executionMode === "disabled") {
      return [];
    }

    this.resolveWorkspaceRoot();
    const results = [];

    for (const item of items) {
      const executionResult = await this.executeItemSafely(
        item,
        prompts,
        executionMode,
        analysisByTicket
      );
      const result = { ...executionResult, memoryUsed: item.decision.memory_used ?? [] };
      results.push(result);
      if (isDeferredStatus(result.status) || result.reasonCode === "worktree_claimed") {
        // Nothing was tried: a remembered outcome would keep the next run away from the ticket.
        continue;
      }

      await this.recordOutcome(item, result, executionMode);
      if (result.status === "blocked" || result.status === "not_feasible" || result.status === "failed") {
        this.logger?.warn?.("Execution item did not complete; continuing with the next ticket", {
          ticketKey: result.ticketKey,
          status: result.status,
          reason: result.reason
        });
      }
    }

    return results;
  }

  /** Remembers the outcome, so that later runs know the ticket, and tells the shared memory. */
  async recordOutcome(item, result, executionMode) {
    const changedFiles = result.committedPaths ?? result.changedFiles ?? [];
    const ticketRecord = {
      ticket_key: result.ticketKey,
      project_key: result.projectKey,
      product_target: result.productTarget,
      repo_target: result.repoTarget,
      status_decision: item.decision.status_decision,
      confidence: item.decision.confidence,
      short_reason: result.reason,
      implementation_hint: item.decision.implementation_hint ?? "",
      branch_name: result.branchName,
      pr_url: result.pullRequestUrl,
      // A retry was promised: "blocked" would keep the next run away from the ticket.
      last_outcome: result.retryable ? "failed" : result.status,
      recheck_conditions: item.decision.recheck_conditions ?? [],
      pr_id: result.pullRequestId,
      ...(executionMode === "dry-run-mock" ? { dry_run: true } : {}),
      ...(result.pullRequestUrl && changedFiles.length > 0 ? { changed_files: changedFiles } : {})
    };
    await this.ticketMemoryAdapter.upsertRecords([ticketRecord]);
    if (executionMode === "real" && result.status === "pr_opened") {
      // Only now: at every moment one of the two knows the pull request, should Exodia be killed.
      const publication = await this.publications?.get(result.ticketKey);
      if (publication?.state === "committed") {
        await this.publications.markPublished(publication);
      }
    }

    try {
      // Mock execution opens imaginary pull requests: they must not become shared memories.
      const insight =
        executionMode === "dry-run-mock"
          ? null
          : buildExecutionInsight(item.ticket, item.decision, result, this.securityConfig?.redaction);
      if (insight) {
        const note = await this.semanticMemoryAdapter?.captureExecutionInsight?.(insight);
        if (note?.id) {
          await this.ticketMemoryAdapter.upsertRecords([
            {
              ...ticketRecord,
              memory_episode_ids: appendEpisode(item.decision.memory_episode_ids, note.id)
            }
          ]);
        }
      }
    } catch (error) {
      this.logger?.debug("Semantic memory execution capture skipped", {
        ticketKey: item.ticket?.key ?? result.ticketKey,
        error: error.toolCode ?? error.message
      });
    }
  }

  async executeItemSafely(item, prompts, executionMode, analysisByTicket) {
    const state = { branchName: "", startSha: "", worktreeClaim: null, publication: null };
    try {
      return await this.executeItem(item, prompts, executionMode, analysisByTicket, state);
    } catch (error) {
      const scopedTicket = {
        ...item.ticket,
        productTarget: item.decision?.product_target ?? item.ticket.productTarget ?? "unknown",
        repoTarget: item.decision?.repo_target ?? item.ticket.repoTarget ?? "UNKNOWN"
      };
      if (state.publication) {
        return await this.leaveUnpublished(scopedTicket, state.publication, executionMode, error);
      }
      if (isWorkIncident(error)) {
        this.logger?.error?.("Work stopped by an incident", { ticketKey: scopedTicket.key, reasonCode: error.code, reason: error.message });
        return await this.finishWithoutPullRequest(scopedTicket, state, executionMode, "blocked", error.message, {
          reasonCode: error.code,
          needsHuman: true
        });
      }
      if (isDeferredError(error)) {
        return await this.deferItem(scopedTicket, state, executionMode, error);
      }

      this.logger?.error?.("Execution item failed with an unexpected error", {
        ticketKey: scopedTicket.key,
        error: error.message
      });
      const reason = `execution failed: ${redactText(error.message, this.securityConfig?.redaction)}`;
      const extras = { reasonCode: describeBridgeCode(error), retryable: isServiceOutage(error) };
      return state.branchName
        ? await this.finishWithoutPullRequest(scopedTicket, state, executionMode, "failed", reason, extras)
        : this.service.buildPlannedResult(scopedTicket, "failed", reason, extras);
    } finally {
      await this.worktreeClaims.release(state.worktreeClaim);
    }
  }

  async deferItem(scopedTicket, state, executionMode, error) {
    const status = deferredStatusOf(error);
    const reason = `deferred to the next run: ${error.message}`;
    const extras = { reasonCode: error.code };
    return state.branchName
      ? this.finishWithoutPullRequest(scopedTicket, state, executionMode, status, reason, extras)
      : this.service.buildPlannedResult(scopedTicket, status, reason, extras);
  }

  /** Checked before new work and before the commit; from the commit on, the work is brought to its end. */
  assertNotStopping() {
    if (this.abortSignal?.aborted) {
      throw createRunCancelledError();
    }
  }

  async executeItem(item, prompts, executionMode, analysisByTicket, state = {}) {
    this.assertNotStopping();
    const { ticket, decision } = item;
    const scopedTicket = {
      ...ticket,
      productTarget: decision.product_target ?? ticket.productTarget ?? ticket.product_target ?? "unknown",
      repoTarget: decision.repo_target ?? ticket.repoTarget ?? ticket.repo_target ?? "UNKNOWN"
    };
    const analysisArtifact =
      item.verification?.analysisArtifact ??
      analysisByTicket.get(ticket.key) ??
      this.buildFallbackAnalysis(item);

    if (decision.status_decision === "feasible_low_confidence") {
      return this.service.buildPlannedResult(
        scopedTicket,
        "skipped_low_confidence",
        decision.short_reason || "execution skipped because triage confidence is too low"
      );
    }

    if (decision.status_decision === "blocked") {
      return this.service.buildPlannedResult(
        scopedTicket,
        "blocked",
        decision.short_reason || "execution stopped because the ticket is blocked"
      );
    }

    if (decision.status_decision === "not_feasible") {
      return this.service.buildPlannedResult(
        scopedTicket,
        "not_feasible",
        decision.short_reason || "execution stopped because the ticket is not feasible"
      );
    }

    if (executionMode === "real" && this.resolveAllowedCommitPaths(scopedTicket).length === 0) {
      return this.service.buildPlannedResult(
        scopedTicket,
        "blocked",
        `path policy denies all changes: no allowedPathPrefixesByRepo entry for ${scopedTicket.repoTarget}`
      );
    }

    if (executionMode === "real") {
      state.worktreeClaim = await this.worktreeClaims.acquire(
        buildWorktreeKey({
          workspaceRoot: this.resolveWorkspaceRoot(),
          repoTarget: scopedTicket.repoTarget
        }),
        { branchName: await this.planBranch(scopedTicket), ticketKey: scopedTicket.key }
      );
      if (!state.worktreeClaim.acquired) {
        return this.service.buildPlannedResult(scopedTicket, "blocked", state.worktreeClaim.reason, {
          reasonCode: "worktree_claimed"
        });
      }
    }

    await this.checkoutBaseBranch(scopedTicket, executionMode);

    const diagnostics = await this.maybeRunDiagnostics(scopedTicket);
    let payload = await this.buildInitialPayload(scopedTicket, analysisArtifact);

    if (diagnostics?.used && (diagnostics.shouldBlock || (diagnostics.blockers ?? []).length > 0)) {
      return this.service.buildPlannedResult(
        scopedTicket,
        "blocked",
        diagnostics.summary || "execution blocked by SQL diagnostics"
      );
    }

    const shouldReuseOpenPullRequests = this.executionConfig.reuseOpenPullRequests !== false;
    const existingPullRequest = shouldReuseOpenPullRequests
      ? await this.bitbucketAdapter.findOpenPullRequest?.(
          scopedTicket,
          payload.branchName
        )
      : null;

    if (existingPullRequest) {
      return this.service.buildExistingPullRequestResult(
        scopedTicket,
        payload.branchName,
        existingPullRequest,
        {
          implementationStatus: "reused_existing_pr",
          implementationSummary: "execution skipped because an open pull request already exists",
          changedFiles: [],
          verificationResults: [],
          followUp: [],
          implementationAttempts: 0
        }
      );
    }

    if (this.agentRuntime?.isPhaseEnabled("implementation") && this.shouldRunImplementation(executionMode)) {
      this.agentRuntime.assertRunBudget?.("implementation");
    }

    if (executionMode !== "dry-run-mcp") {
      const created = await this.bitbucketAdapter.createBranch(scopedTicket, payload.branchName, {
        avoidExisting: executionMode === "real"
      });
      this.warnAboutBackup(created, scopedTicket);
      payload = {
        ...payload,
        branchName: created?.branchName ?? payload.branchName,
        startSha: created?.commitSha ?? ""
      };
      Object.assign(state, { branchName: payload.branchName, startSha: payload.startSha });
      if (executionMode === "real") {
        await this.worktreeClaims.markCheckedOut({ branchName: payload.branchName });
      }
      await this.bitbucketAdapter.checkoutBranch(scopedTicket, payload.branchName);
    }

    const remote = await this.watchWorktree(executionMode);
    const implementationLoop = await this.whileWatching(remote, () => this.runImplementationLoop({
      item,
      scopedTicket,
      implementationPrompt: prompts.implementationPrompt,
      implementationVerificationPrompt: prompts.implementationVerificationPrompt,
      executionMode,
      payload,
      analysisArtifact,
      diagnostics
    }));
    payload = implementationLoop.payload;
    const implementation = implementationLoop.implementation;
    const implementationExtras = this.buildImplementationExtras(implementationLoop);
    payload = {
      ...payload,
      pullRequestDescription: this.buildPullRequestDescription({
        scopedTicket,
        analysisArtifact,
        implementationExtras,
        diagnostics,
        memoryUsed: decision.memory_used
      })
    };

    if (implementation?.status === "needs_human") {
      let reason = implementation.summary || "execution paused for human clarification";
      if (this.interactionService?.isEnabledForPhase("execution")) {
        const interaction = await this.interactionService.requestClarification({
          phase: "execution",
          ticket: scopedTicket,
          question: this.buildExecutionClarificationQuestion(scopedTicket, implementation),
          reason,
          context: {
            productTarget: scopedTicket.productTarget,
            repoTarget: scopedTicket.repoTarget,
            branchName: payload.branchName,
            verificationResults: implementation.verificationResults ?? []
          }
        });
        if (interaction) {
          reason = `awaiting human clarification (${interaction.id}) on ${interaction.destinations?.join("+") || "configured channels"}: ${reason}`;
        }
      }

      return this.finishWithoutPullRequest(scopedTicket, payload, executionMode, "blocked", reason, implementationExtras);
    }

    if (implementation?.status === "blocked") {
      return this.finishWithoutPullRequest(
        scopedTicket,
        payload,
        executionMode,
        "blocked",
        implementation.summary || "execution blocked by implementation runtime",
        implementationExtras
      );
    }

    if (implementation?.status === "failed") {
      return this.finishWithoutPullRequest(
        scopedTicket,
        payload,
        executionMode,
        "failed",
        implementation.summary || "implementation verify loop exhausted before completion",
        implementationExtras
      );
    }

    // Before the changes are counted: committed ones would look like no changes at all.
    const moved = await this.verificationService.enforceStartingPoint({
      item: { ...item, ticket: scopedTicket },
      workspaceRoot: this.resolveWorkspaceRoot(),
      payload
    });
    if (moved) {
      return this.finishWithoutPullRequest(scopedTicket, payload, executionMode, "blocked", moved.reason, implementationExtras);
    }

    if (
      implementation?.status === "completed" &&
      Array.isArray(implementation.changedFiles) &&
      implementation.changedFiles.length === 0
    ) {
      await this.resetTicketWorkspace(scopedTicket, payload, executionMode);
      return {
        ...this.service.buildPlannedResult(
          scopedTicket,
          "implemented",
          implementation.summary || "target worktree already satisfies the ticket",
          implementationExtras
        ),
        branchName: payload.branchName,
        commitMessage: payload.commitMessage,
        pullRequestTitle: payload.pullRequestTitle,
        pullRequestDescription: payload.pullRequestDescription,
        pullRequestUrl: ""
      };
    }

    const preflightResult = await this.whileWatching(remote, () =>
      this.runPreflightChecks(item, scopedTicket, payload, executionMode)
    );
    const diffExtras = preflightResult.diffStat ? { diffStat: preflightResult.diffStat } : {};
    if (preflightResult.status !== "approved") {
      return this.finishWithoutPullRequest(
        scopedTicket,
        payload,
        executionMode,
        "blocked",
        preflightResult.reason,
        {
          ...implementationExtras,
          ...diffExtras,
          ...(preflightResult.needsHuman ? { needsHuman: true } : {}),
          ...(preflightResult.reasonCode ? { reasonCode: preflightResult.reasonCode, retryable: true } : {})
        }
      );
    }

    if (diffExtras.diffStat || preflightResult.testNotes?.length > 0) {
      payload = {
        ...payload,
        pullRequestDescription: this.buildPullRequestDescription({
          scopedTicket,
          analysisArtifact,
          implementationExtras,
          diagnostics,
          memoryUsed: decision.memory_used,
          diffStat: diffExtras.diffStat,
          testNotes: preflightResult.testNotes
        })
      };
    }

    if (executionMode === "dry-run-mcp") {
      return {
        ...this.service.buildPlannedResult(
          scopedTicket,
          "dry_run_planned",
          diagnostics?.summary
            ? `execution dry-run planned with diagnostics: ${diagnostics.summary}`
            : "execution dry-run planned with MCP adapter; no real PR opened",
          { ...implementationExtras, ...diffExtras }
        ),
        branchName: payload.branchName,
        commitMessage: payload.commitMessage,
        pullRequestTitle: payload.pullRequestTitle,
        pullRequestDescription: payload.pullRequestDescription,
        pullRequestUrl: ""
      };
    }

    this.assertNotStopping();
    const commitResult = await this.bitbucketAdapter.createCommit(
      scopedTicket,
      payload.branchName,
      payload.commitMessage,
      { allowedPaths: this.resolveAllowedCommitPaths(scopedTicket), expectedHead: payload.startSha }
    );

    if (commitResult?.skipped) {
      return this.finishWithoutPullRequest(
        scopedTicket,
        payload,
        executionMode,
        "failed",
        "no changes inside the allowed paths were available to commit; pull request not opened",
        { ...implementationExtras, ...diffExtras }
      );
    }

    const publication = {
      ticketKey: scopedTicket.key,
      kind: "ticket",
      state: "committed",
      // Without the text of the ticket, which nobody needs any more.
      ticket: {
        ...scopedTicket,
        summary: payload.pullRequestTitle.replace(/^\[[^\]]+\]\s*/, "") || scopedTicket.summary,
        description: "",
        humanClarifications: []
      },
      decision,
      branchName: payload.branchName,
      startSha: payload.startSha,
      commitSha: commitResult?.commitSha ?? "",
      ...(remote?.unread ? { remote } : {}),
      committedAt: new Date().toISOString(),
      commitMessage: payload.commitMessage,
      title: payload.pullRequestTitle,
      description: payload.pullRequestDescription,
      extras: {
        ...implementationExtras,
        ...diffExtras,
        ...(commitResult?.committedPaths ? { committedPaths: commitResult.committedPaths } : {})
      }
    };
    if (executionMode === "real") {
      await this.publications?.save(publication);
      state.publication = publication;
    }
    const result = await this.publish(publication, { executionMode });
    await this.resetTicketWorkspace(scopedTicket, { branchName: payload.branchName }, executionMode);
    return result;
  }

  /** Somebody worked in Exodia's worktree: the commits are not lost, but have to be fetched from there. */
  warnAboutBackup(checkout, ticket = null) {
    if (checkout?.backupRef) {
      this.logger?.warn?.("The worktree had commits that were never pushed, they are kept in a backup ref", {
        ticketKey: ticket?.key ?? "",
        backupRef: checkout.backupRef
      });
    }
  }

  /** The work is done and paid: the publication store keeps it until it is public (see PublicationResumer). */
  async leaveUnpublished(scopedTicket, publication, executionMode, error) {
    const { branchName, commitMessage, extras } = publication;
    const { isFinal, isHandedOver, reason } = assessFailure(publication, error, {
      problem: redactText(error.message, this.securityConfig?.redaction),
      maxTries: Infinity
    });
    if (isFinal) {
      await this.publications?.remove(scopedTicket.key);
    } else {
      await this.publications?.save({ ...publication, handedOver: isHandedOver });
    }
    this.logger?.warn?.("Finished work could not be published", { ticketKey: scopedTicket.key, reason });
    // Without a commit to go back to: the finished one stays on its local branch, where a person finds it.
    return this.finishWithoutPullRequest(
      scopedTicket,
      { branchName },
      executionMode,
      // "blocked" is remembered, so that nobody pays for the same work again.
      isHandedOver ? "blocked" : isDeferredError(error) ? deferredStatusOf(error) : "failed",
      reason,
      { ...extras, branchName, commitMessage, reasonCode: describeBridgeCode(error), unpublished: true }
    );
  }

  /** The check that could not be made when the work ended. */
  async assertStillUntouched(publication) {
    if (publication.remote) {
      await assertNothingPushed(this.resolveWorkspaceRoot(), this.bitbucketAdapter, publication.remote);
      delete publication.remote;
    }
  }

  /** The pull request that has this commit already, also a closed one: whoever closed it wants no second one. */
  async findPublished(publication) {
    const { ticket, branchName } = publication;
    const open = await this.bitbucketAdapter.findOpenPullRequest?.(ticket, branchName);
    if (open && holdsCommit(open, publication)) {
      return open;
    }
    const closed = (await this.bitbucketAdapter.findClosedPullRequests?.(ticket, branchName)) ?? [];
    return closed.find((pullRequest) => holdsCommit(pullRequest, publication)) ?? null;
  }

  /**
   * Pushes the commit and opens its pull request. With `resume` either may have happened already,
   * and a pull request that a person opened for the commit in the meantime is taken over.
   */
  async publish(publication, { executionMode = "real", resume = false } = {}) {
    const { ticket, branchName, commitSha, startSha } = publication;
    let pullRequest = resume ? await this.findPublished(publication) : null;
    // After the hand-over a person decides about a branch that is public: if it is gone, it stays gone.
    if (!pullRequest && !(publication.handedOver && publication.pushed)) {
      await this.assertStillUntouched(publication);
      const push = await this.bitbucketAdapter.pushBranch?.(ticket, branchName, {
        commitSha,
        startSha,
        allowedPaths: this.resolveAllowedCommitPaths(ticket),
        resume
      });
      publication.pushed = true;
      // The run that pushed it did not live to say so: only now is it known whose branch it is.
      pullRequest = push?.alreadyPushed ? await this.findPublished(publication) : null;
    }
    pullRequest ??= await this.bitbucketAdapter.openPullRequest(ticket, branchName, { commitSha }, { description: publication.description });
    if (executionMode === "real" && !pullRequest?.link) {
      throw new Error("pull request creation did not return a URL");
    }

    const isClosed = Boolean(pullRequest.state) && pullRequest.state !== "OPEN";
    const ticketCommentExtras = isClosed
      ? {}
      : await this.postPullRequestTicketComment(ticket, pullRequest, { branchName, commitResult: { commitSha } });
    return this.service.buildExecutionResult(
      ticket,
      branchName,
      publication.commitMessage,
      { ...pullRequest, title: publication.title || pullRequest.title },
      { ...publication.extras, ...ticketCommentExtras }
    );
  }

  /** Finishes what an earlier run committed but could not publish. Costs nothing. */
  async resumePublication(publication) {
    return this.publish(publication, { resume: true });
  }
}
