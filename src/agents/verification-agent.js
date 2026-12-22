import { loadPrompt } from "../prompts/load-prompt.js";
import { VerificationService } from "../verification/verification-service.js";
import { AgentPromptContextBuilder } from "../agent-runtime/agent-prompt-context.js";
import { deferredStatusOf, isRunStoppedError } from "../agent-runtime/runtime-usage-ledger.js";
import { inferChangeType } from "../adapters/bitbucket-adapter.js";
import { buildTargetPolicy, capAgentConfidence, collectTargetViolations } from "../targeting/target-policy.js";

function unique(values) {
  return [...new Set((values ?? []).filter(Boolean))];
}

function normalizeList(values) {
  return Array.isArray(values) ? values.filter(Boolean) : [];
}

function compactSingleLine(value, maxLength) {
  const normalized = `${value ?? ""}`.replace(/\s+/g, " ").trim();
  if (!maxLength || normalized.length <= maxLength) {
    return normalized;
  }

  return normalized
    .slice(0, Math.max(0, maxLength - 1))
    .replace(/\s+\S*$/, "")
    .trim();
}

export class VerificationAgent {
  constructor({
    bitbucketAdapter,
    verificationConfig,
    interactionService,
    agentRuntime,
    analysisArtifactStore,
    logger,
    runtimePromptConfig
  }) {
    this.bitbucketAdapter = bitbucketAdapter;
    this.interactionService = interactionService;
    this.agentRuntime = agentRuntime;
    this.analysisArtifactStore = analysisArtifactStore;
    this.logger = logger;
    this.promptContextBuilder = new AgentPromptContextBuilder(runtimePromptConfig ?? {});
    this.targetPolicy = buildTargetPolicy(runtimePromptConfig ?? {});
    this.service = new VerificationService(verificationConfig);
  }

  async preparePromptContext() {
    return this.promptContextBuilder.loadInstructionFiles();
  }

  buildScopedTicket(ticket, decision) {
    return {
      ...ticket,
      productTarget: decision.product_target ?? ticket.productTarget ?? ticket.product_target ?? "unknown",
      repoTarget: decision.repo_target ?? ticket.repoTarget ?? ticket.repo_target ?? "UNKNOWN"
    };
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

  async loadAnalysisArtifacts() {
    const artifacts = await this.analysisArtifactStore?.list?.();
    return new Map((artifacts ?? []).map((artifact) => [artifact.ticketKey, artifact]));
  }

  buildClarificationQuestion(item, result, audit) {
    const triageTarget = [item.decision.product_target, item.decision.repo_target]
      .filter(Boolean)
      .join(" / ");
    const ticketTarget = [item.ticket.productTarget, item.ticket.repoTarget]
      .filter(Boolean)
      .join(" / ");
    const auditQuestions = normalizeList(audit?.questions)
      .map((question) => question.question)
      .filter(Boolean)
      .join(" ");

    return [
      `Please clarify ${item.ticket.key}: verification stopped with "${result.reason}".`,
      triageTarget ? `Triage target: ${triageTarget}.` : "",
      ticketTarget ? `Ticket target: ${ticketTarget}.` : "",
      auditQuestions ? `Audit questions: ${auditQuestions}` : "",
      "Confirm the correct target or provide the missing functional context needed to continue."
    ]
      .filter(Boolean)
      .join(" ");
  }

  buildBranchName(ticket) {
    return this.bitbucketAdapter.planBranch(ticket);
  }

  buildCommitMessage(ticket, analysis) {
    const summary = analysis?.proposedFix?.summary?.trim() || ticket.summary;
    const prefix = `${inferChangeType(ticket)}(${ticket.key}): `;
    const fallback = "implement ticket fix";
    const compactSummary = compactSingleLine(
      summary,
      this.service.config.maxCommitMessageLength - prefix.length
    ) || fallback;
    return `${prefix}${compactSummary}`;
  }

  buildPullRequestTitle(ticket, analysis) {
    const summary = analysis?.proposedFix?.summary?.trim() || ticket.summary;
    const prefix = `[${ticket.key}] `;
    const fallback = "Implement ticket fix";
    const compactSummary = compactSingleLine(
      summary,
      this.service.config.maxPullRequestTitleLength - prefix.length
    ) || fallback;
    return `${prefix}${compactSummary}`;
  }

  applyAnalysisToDecision(decision, analysis) {
    const violations = collectTargetViolations(
      this.targetPolicy,
      { productTarget: analysis.productTarget, repoTarget: analysis.repoTarget },
      "agent analysis"
    );
    if (violations.length > 0) {
      return {
        ...decision,
        status_decision: "blocked",
        short_reason: `blocked by ${violations.join(", ")}`
      };
    }

    const nextStatus =
      analysis.status === "blocked"
        ? "blocked"
        : analysis.status === "needs_human" || analysis.feasibility === "feasible_low_confidence"
          ? "feasible_low_confidence"
          : analysis.feasibility === "not_feasible"
            ? "not_feasible"
            : "feasible";

    return {
      ...decision,
      product_target: analysis.productTarget || decision.product_target,
      repo_target: analysis.repoTarget || decision.repo_target,
      confidence: capAgentConfidence(analysis.confidence, decision.confidence),
      status_decision: nextStatus,
      short_reason: analysis.summary || decision.short_reason,
      implementation_hint: [
        analysis.proposedFix?.summary,
        ...(analysis.proposedFix?.steps ?? []),
        decision.implementation_hint
      ]
        .filter(Boolean)
        .join(" | "),
      recheck_conditions: unique([
        ...(decision.recheck_conditions ?? []),
        ...normalizeList(analysis.questions).map((question) => `analysis:${question.reason || "question"}`)
      ])
    };
  }

  async refineAnalysis(item, analysis, audit, analysisPrompt) {
    if (!this.agentRuntime?.isPhaseEnabled("analysis")) {
      return null;
    }

    const refined = await this.agentRuntime.analyzeTicket({
      prompt: analysisPrompt,
      ticket: item.ticket,
      memory: { recall: item.memoryRecall ?? null },
      mapping: {
        productTarget: analysis.productTarget,
        repoTarget: analysis.repoTarget,
        area: analysis.area,
        feasibility: analysis.feasibility,
        confidence: analysis.confidence,
        implementationHint: analysis.proposedFix?.summary
      },
      previousAnalysis: analysis,
      auditFeedback: {
        summary: audit.summary,
        issues: audit.issues ?? [],
        refinementRequests: audit.refinementRequests ?? []
      },
      humanClarifications: item.ticket.humanClarifications ?? [],
      missingInformation: []
    });

    await this.analysisArtifactStore?.upsertArtifacts?.([
      {
        ticket: item.ticket,
        analysis: refined
      }
    ]);

    return refined;
  }

  async runCodeAnalysis(item, candidateAnalysis, analysisPrompt) {
    if (!["feasible", "feasible_low_confidence"].includes(item.decision.status_decision)) {
      return candidateAnalysis;
    }

    if (!this.agentRuntime?.isPhaseEnabled("analysis")) {
      return candidateAnalysis;
    }

    try {
      const analysis = await this.agentRuntime.analyzeTicket({
        prompt: analysisPrompt,
        task: "code_analysis",
        ticket: item.ticket,
        decision: item.decision,
        memory: { recall: item.memoryRecall ?? null },
        mapping: {
          productTarget: item.decision.product_target ?? candidateAnalysis.productTarget,
          repoTarget: item.decision.repo_target ?? candidateAnalysis.repoTarget,
          area: candidateAnalysis.area,
          feasibility: item.decision.status_decision,
          confidence: item.decision.confidence,
          implementationHint: item.decision.implementation_hint
        },
        candidateAnalysis,
        humanClarifications: item.ticket.humanClarifications ?? [],
        missingInformation: []
      });

      await this.analysisArtifactStore?.upsertArtifacts?.([
        {
          ticket: item.ticket,
          analysis
        }
      ]);

      this.logger?.debug("Code analysis completed", {
        ticketKey: item.ticket.key,
        provider: analysis.provider,
        status: analysis.status
      });

      return analysis;
    } catch (error) {
      if (isRunStoppedError(error)) {
        return { deferredBy: error };
      }

      this.logger?.warn("Code analysis failed; using candidate analysis", {
        ticketKey: item.ticket.key,
        provider: this.agentRuntime.provider,
        error: error.message
      });

      if (this.agentRuntime.config.fallbackToHeuristics !== false) {
        return candidateAnalysis;
      }

      throw error;
    }
  }

  async runAuditLoop(item, analysis, payload, prompts) {
    if (!this.agentRuntime?.isPhaseEnabled("audit")) {
      return {
        audit: null,
        analysis,
        decision: item.decision,
        refinementIterations: 0
      };
    }

    let currentAnalysis = analysis;
    let currentDecision = item.decision;
    let currentAudit;
    let refinementIterations = 0;
    const maxIterations = this.agentRuntime.config.audit.maxRefinementIterations;

    while (true) {
      try {
        currentAudit = await this.agentRuntime.auditProposal({
          prompt: prompts.audit,
          ticket: item.ticket,
          decision: currentDecision,
          memory: { recall: item.memoryRecall ?? null },
          proposal: currentAnalysis,
          executionPayload: payload,
          refinementIteration: refinementIterations
        });
      } catch (error) {
        if (isRunStoppedError(error)) {
          return { deferredBy: error };
        }

        this.logger?.warn("Audit runtime failed; ticket requires review", {
          ticketKey: item.ticket.key,
          provider: this.agentRuntime.provider,
          error: error.message
        });
        currentAudit = {
          phase: "audit",
          provider: this.agentRuntime.provider,
          model: this.agentRuntime.model,
          verdict: "needs_refinement",
          runtimeFailure: error.code || "AGENT_RUNTIME_FAILED",
          summary: `audit runtime failed: ${error.message}`,
          confidence: 0,
          issues: [error.message],
          refinementRequests: ["Retry audit after runtime availability is restored."],
          questions: []
        };
        break;
      }

      if (currentAudit.verdict !== "needs_refinement") {
        break;
      }

      if (refinementIterations >= maxIterations) {
        break;
      }

      let refinedAnalysis;
      try {
        refinedAnalysis = await this.refineAnalysis(item, currentAnalysis, currentAudit, prompts.analysis);
      } catch (error) {
        if (isRunStoppedError(error)) {
          return { deferredBy: error };
        }

        this.logger?.warn("Analysis refinement failed; ticket requires review", {
          ticketKey: item.ticket.key,
          provider: this.agentRuntime.provider,
          error: error.message
        });
        currentAudit = { ...currentAudit, runtimeFailure: error.code || "AGENT_RUNTIME_FAILED" };
        break;
      }
      if (!refinedAnalysis) {
        break;
      }

      refinementIterations += 1;
      currentAnalysis = refinedAnalysis;
      currentDecision = this.applyAnalysisToDecision(currentDecision, refinedAnalysis);
    }

    return {
      audit: currentAudit,
      analysis: currentAnalysis,
      decision: currentDecision,
      refinementIterations
    };
  }

  buildDeferredResult(item, error) {
    return this.service.buildResult(item, deferredStatusOf(error), `deferred to the next run: ${error.message}`);
  }

  async run(items) {
    if (!this.service.config.enabled) {
      return items.map((item) =>
        this.service.buildResult(item, "approved", "verification disabled by configuration")
      );
    }

    const prompts = {
      analysis: await this.promptContextBuilder.buildPrompt(await loadPrompt("triage-agent.md"), {
        phase: "analysis",
        agentRole: "code-analysis-agent"
      }),
      audit: await this.promptContextBuilder.buildPrompt(await loadPrompt("audit-agent.md"), {
        phase: "audit",
        agentRole: "analysis-audit-agent"
      })
    };
    const analysisByTicket = await this.loadAnalysisArtifacts();
    const results = [];

    for (const item of items) {
      const baseAnalysis = analysisByTicket.get(item.ticket.key) ?? this.buildFallbackAnalysis(item);
      const codeAnalysis = await this.runCodeAnalysis(item, baseAnalysis, prompts.analysis);
      if (codeAnalysis.deferredBy) {
        results.push(this.buildDeferredResult(item, codeAnalysis.deferredBy));
        continue;
      }

      const analyzedDecision = this.applyAnalysisToDecision(item.decision, codeAnalysis);
      const scopedTicket = this.buildScopedTicket(item.ticket, analyzedDecision);
      const branchName = this.buildBranchName(scopedTicket);
      const commitMessage = this.buildCommitMessage(scopedTicket, codeAnalysis);
      const pullRequestTitle = this.buildPullRequestTitle(scopedTicket, codeAnalysis);
      const payload = {
        branchName,
        commitMessage,
        pullRequestTitle
      };

      const auditLoop = await this.runAuditLoop(
        {
          ...item,
          decision: analyzedDecision
        },
        codeAnalysis,
        payload,
        prompts
      );
      if (auditLoop.deferredBy) {
        results.push(this.buildDeferredResult(item, auditLoop.deferredBy));
        continue;
      }

      const refinedDecision = auditLoop.decision;
      const refinedAnalysis = auditLoop.analysis;
      let result = this.service.verify(
        {
          ...item,
          decision: refinedDecision,
          ticket: item.ticket
        },
        payload
      );
      result = this.service.applyAuditVerdict(
        {
          ...item,
          decision: refinedDecision,
          ticket: item.ticket
        },
        payload,
        result,
        auditLoop.audit,
        {
          refinementIterations: auditLoop.refinementIterations,
          refinedDecision,
          analysisArtifact: refinedAnalysis
        }
      );

      if (auditLoop.audit?.runtimeFailure) {
        // Nobody judged the plan: the next run tries again, and there is nothing to ask a person.
        results.push({ ...result, runtimeFailure: auditLoop.audit.runtimeFailure });
        continue;
      }

      this.logger?.debug("Verification evaluated ticket", {
        ticketKey: result.ticketKey,
        status: result.status,
        auditVerdict: result.auditVerdict || "none"
      });

      if (
        this.interactionService?.shouldAskForVerification(result) &&
        this.interactionService.isEnabledForPhase("verification")
      ) {
        const interaction = await this.interactionService.requestClarification({
          phase: "verification",
          ticket: {
            ...scopedTicket,
            productTarget: refinedDecision.product_target,
            repoTarget: refinedDecision.repo_target
          },
          question: this.buildClarificationQuestion(item, result, auditLoop.audit),
          reason: result.reason,
          context: {
            productTarget: refinedDecision.product_target,
            repoTarget: refinedDecision.repo_target,
            confidence: refinedDecision.confidence,
            auditVerdict: result.auditVerdict,
            proposedFixSummary: refinedAnalysis?.proposedFix?.summary ?? ""
          }
        });

        if (interaction) {
          result = this.interactionService.enrichVerificationResult(result, interaction);
        }
      }

      results.push(result);
    }

    return results;
  }
}
