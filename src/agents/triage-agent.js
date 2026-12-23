import { loadPrompt } from "../prompts/load-prompt.js";
import { appendEpisode, createMemoryRecord } from "../contracts/memory-record.js";
import { isWorkIncident } from "../process/work-incident.js";
import { emptyRecall, summarizeRecall } from "../memory/memory-recall.js";
import { buildTriageInsight } from "../memory/semantic-insights.js";
import { extractPathHints } from "../targeting/path-hints.js";
import { TriageService } from "../triage/triage-service.js";
import { buildInteractionMarkers } from "../interaction/interaction-contracts.js";
import { describeAgentReason } from "./agent-reason.js";
import { AgentPromptContextBuilder } from "../agent-runtime/agent-prompt-context.js";
import { isDeferredStatus } from "../contracts/harness-contracts.js";
import { isRuntimeUnavailableCode } from "../agent-runtime/runtime-diagnostics.js";
import { deferredStatusOf, isRunStoppedError } from "../agent-runtime/runtime-usage-ledger.js";
import {
  buildTargetPolicy,
  capAgentConfidence,
  collectTargetViolations,
  mostConservativeFeasibility
} from "../targeting/target-policy.js";

const phasesUsingRecall = ["analysis", "audit", "implementation"];

export function isClarificationBlocker(blocker) {
  return Boolean(blocker && typeof blocker === "object" && blocker.type === "needs_clarification");
}

export class TriageAgent {
  constructor({
    ticketMapper,
    ticketMemoryAdapter,
    semanticMemoryAdapter,
    sqlDbAdapter,
    interactionService,
    agentRuntime,
    analysisArtifactStore,
    logger,
    securityConfig,
    runtimePromptConfig
  }) {
    this.ticketMapper = ticketMapper;
    this.ticketMemoryAdapter = ticketMemoryAdapter;
    this.semanticMemoryAdapter = semanticMemoryAdapter;
    this.sqlDbAdapter = sqlDbAdapter;
    this.interactionService = interactionService;
    this.agentRuntime = agentRuntime;
    this.analysisArtifactStore = analysisArtifactStore;
    this.logger = logger;
    this.securityConfig = securityConfig;
    this.promptContextBuilder = new AgentPromptContextBuilder(runtimePromptConfig ?? {});
    this.targetPolicy = buildTargetPolicy(runtimePromptConfig ?? {});
    this.service = new TriageService();
    this.recallByTicket = new Map();
    this.analysisByTicket = new Map();
  }

  async preparePromptContext() {
    return this.promptContextBuilder.loadInstructionFiles();
  }

  async maybeRunDiagnostics(ticket) {
    const request = ticket.diagnostics?.triage;
    if (!request?.query && !request?.statement) {
      return null;
    }

    return this.sqlDbAdapter.runDiagnosticQuery({
      phase: "triage",
      ticketKey: ticket.key,
      ...request
    });
  }

  applyDiagnostics(mapping, diagnostics) {
    if (!diagnostics?.used) {
      return mapping;
    }

    const hints = [...(mapping.hints ?? [])];
    if (diagnostics.summary) {
      hints.push(`SQL diagnostic: ${diagnostics.summary}`);
    }

    return {
      ...mapping,
      hints,
      blockers: [...(mapping.blockers ?? []), ...(diagnostics.blockers ?? [])],
      implementationHint: [mapping.implementationHint, diagnostics.summary]
        .filter(Boolean)
        .join(" | ")
    };
  }

  applyHumanClarifications(mapping, ticket) {
    const overrides = ticket.humanInteractionOverrides ?? {};
    const clarificationSummary = `${ticket.clarificationSummary ?? ""}`.trim();
    if (!overrides.productTarget && !overrides.repoTarget && !clarificationSummary) {
      return mapping;
    }

    const violations = collectTargetViolations(this.targetPolicy, overrides, "human clarification");
    const remainingBlockers = clarificationSummary
      ? (mapping.blockers ?? []).filter((blocker) => !isClarificationBlocker(blocker))
      : [...(mapping.blockers ?? [])];
    const blockers = [...remainingBlockers, ...violations];

    return {
      ...mapping,
      productTarget: violations.length === 0 && overrides.productTarget ? overrides.productTarget : mapping.productTarget,
      repoTarget: violations.length === 0 && overrides.repoTarget ? overrides.repoTarget : mapping.repoTarget,
      feasibility:
        violations.length > 0
          ? "blocked"
          : clarificationSummary && mapping.feasibility === "feasible_low_confidence"
            ? "feasible"
            : mapping.feasibility,
      confidence: clarificationSummary && blockers.length === 0
        ? Math.max(mapping.confidence ?? 0, 0.86)
        : mapping.confidence,
      blockers,
      implementationHint: [mapping.implementationHint, clarificationSummary]
        .filter(Boolean)
        .join(" | ")
    };
  }

  buildPendingDecision(ticket, interactionState) {
    const markers = buildInteractionMarkers(interactionState.interactionId);
    return {
      ticket_key: ticket.key,
      project_key: ticket.projectKey,
      product_target:
        ticket.productTarget ??
        ticket.product_target ??
        ticket.humanInteractionOverrides?.productTarget ??
        "unknown",
      repo_target:
        ticket.repoTarget ??
        ticket.repo_target ??
        ticket.humanInteractionOverrides?.repoTarget ??
        "UNKNOWN",
      status_decision: "blocked",
      confidence: 0.45,
      short_reason: this.interactionService.buildAwaitingInputReason(
        {
          id: interactionState.interactionId,
          destinations: interactionState.destinations ?? []
        },
        interactionState.reason || "awaiting human clarification"
      ),
      implementation_hint: interactionState.question ?? "",
      branch_name: "",
      pr_url: "",
      last_outcome: "awaiting_input",
      clarification_summary: ticket.clarificationSummary ?? "",
      recheck_conditions: [...(ticket.recheckConditions ?? []), markers.pending],
      execution_eligible: false
    };
  }

  collectMissingInformation(ticket, mapping) {
    const missing = [];

    if (!mapping.productTarget || mapping.productTarget === "unknown") {
      missing.push("Confirm the correct product target for this ticket.");
    }

    if (!mapping.repoTarget || mapping.repoTarget === "UNKNOWN") {
      missing.push("Confirm the correct repository target for this ticket.");
    }

    if (Array.isArray(ticket.missingInformation)) {
      missing.push(...ticket.missingInformation.filter(Boolean));
    }

    return [...new Set(missing)];
  }

  /** What the agent answered about the ticket in this run, or null: it was not asked, or gave no answer. */
  getAnalysis(ticketKey) {
    return this.analysisByTicket.get(ticketKey) ?? null;
  }

  getRecall(ticketKey) {
    return this.recallByTicket.get(ticketKey) ?? emptyRecall("skipped");
  }

  async recallMemory(ticket, mapping) {
    const consumed = phasesUsingRecall.some((phase) => this.agentRuntime?.isPhaseEnabled(phase));
    if (!consumed || !this.semanticMemoryAdapter?.recallForTicket) {
      return this.getRecall(ticket.key);
    }

    const recall = await this.semanticMemoryAdapter.recallForTicket(ticket, {
      paths: extractPathHints([
        ...(mapping.hints ?? []),
        mapping.implementationHint,
        ticket.summary,
        ticket.description
      ])
    });
    this.recallByTicket.set(ticket.key, recall);
    return recall;
  }

  buildAnalysisInput(ticket, mapping, existingRecord, prompt) {
    return {
      prompt,
      ticket,
      mapping,
      memory: {
        existingRecord: existingRecord ?? null,
        recall: this.getRecall(ticket.key)
      },
      humanClarifications: ticket.humanClarifications ?? [],
      missingInformation: this.collectMissingInformation(ticket, mapping)
    };
  }

  async analyzeTicket(ticket, mapping, existingRecord, prompt) {
    if (!this.agentRuntime?.isPhaseEnabled("analysis")) {
      return null;
    }

    try {
      const analysis = await this.agentRuntime.analyzeTicket(
        this.buildAnalysisInput(ticket, mapping, existingRecord, prompt)
      );

      await this.analysisArtifactStore?.upsertArtifacts([
        {
          ticket,
          analysis
        }
      ]);

      this.analysisByTicket.set(ticket.key, analysis);

      this.logger?.debug("Agent runtime analysis completed", {
        ticketKey: ticket.key,
        provider: analysis.provider,
        status: analysis.status
      });

      return analysis;
    } catch (error) {
      if (isRunStoppedError(error) || isWorkIncident(error)) {
        return { stoppedBy: error };
      }

      this.logger?.warn("Agent runtime analysis failed", {
        ticketKey: ticket.key,
        provider: this.agentRuntime.provider,
        error: error.message
      });

      if (this.agentRuntime.config.fallbackToHeuristics !== false) {
        return isRuntimeUnavailableCode(error.code) ? { unavailable: error.code, message: error.message } : null;
      }

      throw error;
    }
  }

  /** The run ended, or the agent did something that only a person can judge. */
  buildStoppedDecision(ticket, mapping, error) {
    const ending = isWorkIncident(error)
      ? { status_decision: "blocked", short_reason: error.message, last_outcome: "blocked", needs_human: error.code }
      : { status_decision: deferredStatusOf(error), short_reason: `deferred to the next run: ${error.message}`, last_outcome: "" };
    return {
      ticket_key: ticket.key,
      project_key: ticket.projectKey,
      product_target: mapping.productTarget ?? "unknown",
      repo_target: mapping.repoTarget ?? "UNKNOWN",
      ...ending,
      confidence: mapping.confidence ?? 0,
      implementation_hint: "",
      branch_name: "",
      pr_url: "",
      recheck_conditions: ticket.recheckConditions ?? [],
      execution_eligible: false
    };
  }

  applyAgentAnalysis(mapping, analysis) {
    if (!analysis) {
      return mapping;
    }

    const hints = [...(mapping.hints ?? [])];
    if (analysis.summary) {
      hints.push(`Agent analysis: ${analysis.summary}`);
    }
    if (analysis.proposedFix?.summary) {
      hints.push(`Fix plan: ${analysis.proposedFix.summary}`);
    }

    const blockers = [...(mapping.blockers ?? [])];
    const violations = collectTargetViolations(
      this.targetPolicy,
      { productTarget: analysis.productTarget, repoTarget: analysis.repoTarget },
      "agent analysis"
    );
    let feasibility = mostConservativeFeasibility(mapping.feasibility, analysis.feasibility);

    if (violations.length > 0) {
      feasibility = "blocked";
      blockers.push(...violations);
    }

    if (analysis.status === "blocked") {
      feasibility = "blocked";
      if (analysis.summary) {
        blockers.push(analysis.summary);
      }
    }

    if (analysis.status === "needs_human" && feasibility === "feasible") {
      feasibility = "feasible_low_confidence";
    }

    return {
      ...mapping,
      productTarget: violations.length === 0 && analysis.productTarget ? analysis.productTarget : mapping.productTarget,
      repoTarget: violations.length === 0 && analysis.repoTarget ? analysis.repoTarget : mapping.repoTarget,
      area: analysis.area || mapping.area,
      feasibility,
      confidence: capAgentConfidence(analysis.confidence, mapping.confidence),
      agentConfidence: analysis.confidence,
      agentReason: describeAgentReason(analysis),
      implementationHint: [
        analysis.proposedFix?.summary,
        analysis.proposedFix?.steps?.[0],
        mapping.implementationHint
      ]
        .filter(Boolean)
        .join(" | "),
      hints,
      blockers,
      verificationPlan: analysis.verificationPlan
    };
  }

  resolveClarificationMode(ticket, decision, analysis) {
    if (!this.interactionService?.isEnabledForPhase("triage")) {
      return null;
    }

    if (ticket.interactionState?.status === "awaiting_response") {
      return null;
    }

    const blockingQuestions = (analysis?.questions ?? []).filter((question) => question?.blocking !== false);
    const advisoryQuestions = (analysis?.questions ?? []).filter((question) => question?.blocking === false);

    if (analysis?.status === "needs_human" || blockingQuestions.length > 0) {
      return "blocking";
    }

    if (decision.status_decision === "feasible_low_confidence") {
      return "blocking";
    }

    if (
      decision.status_decision === "blocked" &&
      (decision.product_target === "unknown" || decision.repo_target === "UNKNOWN")
    ) {
      return "blocking";
    }

    return advisoryQuestions.length > 0 ? "nonblocking" : null;
  }

  buildClarificationQuestion(ticket, mapping, decision, analysis) {
    const candidateTarget = [mapping.productTarget, mapping.repoTarget]
      .filter(Boolean)
      .join(" / ");
    const statusReason =
      analysis?.status === "needs_human"
        ? "the analysis agent needs more information"
        : decision.status_decision === "feasible_low_confidence"
          ? "the current mapping confidence is too low"
          : "the current mapping is blocked";
    const explicitQuestions = (analysis?.questions ?? [])
      .map((question) => question.question)
      .filter(Boolean);

    return [
      `Please clarify ${ticket.key}: ${statusReason}.`,
      candidateTarget ? `Current best guess: ${candidateTarget}.` : "",
      explicitQuestions.length > 0 ? `Questions: ${explicitQuestions.join(" ")}` : "",
      "Confirm the correct product target, repository target, and any missing functional detail needed to continue."
    ]
      .filter(Boolean)
      .join(" ");
  }

  async run(tickets) {
    const basePrompt = await loadPrompt("triage-agent.md");
    const prompt = await this.promptContextBuilder.buildPrompt(basePrompt, {
      phase: "analysis",
      agentRole: "analysis-agent"
    });
    const existingMemory = await this.ticketMemoryAdapter.listRecords();
    const memoryByTicket = new Map(existingMemory.map((record) => [record.ticket_key, record]));
    const decisions = [];

    for (const ticket of tickets) {
      if (ticket.interactionState?.status === "awaiting_response") {
        const decision = this.buildPendingDecision(ticket, ticket.interactionState);
        decisions.push(decision);
        memoryByTicket.set(ticket.key, createMemoryRecord(decision));
        continue;
      }

      const existingRecord = memoryByTicket.get(ticket.key);
      if (
        existingRecord &&
        existingRecord.last_outcome !== "runtime_error" &&
        !this.service.hasNewTicketConditions(ticket, existingRecord) &&
        (
          existingRecord.status_decision === "feasible_low_confidence" ||
          ["needs_review", "skipped_low_confidence"].includes(existingRecord.last_outcome)
        )
      ) {
        const decision = {
          ...existingRecord,
          status_decision: "skipped_already_needs_review",
          short_reason:
            existingRecord.short_reason || "ticket already skipped for low confidence or review and no new recheck conditions found",
          last_outcome: existingRecord.last_outcome || "needs_review",
          execution_eligible: false
        };
        decisions.push(decision);
        memoryByTicket.set(ticket.key, createMemoryRecord(decision));
        continue;
      }

      const diagnostics = await this.maybeRunDiagnostics(ticket);
      const baselineMapping = this.applyHumanClarifications(
        this.applyDiagnostics(
          this.ticketMapper.mapTicketToCodebase(ticket),
          diagnostics
        ),
        ticket
      );
      const recall = await this.recallMemory(ticket, baselineMapping);
      const analysis = await this.analyzeTicket(
        ticket,
        baselineMapping,
        memoryByTicket.get(ticket.key),
        prompt
      );
      if (analysis?.stoppedBy) {
        decisions.push(this.buildStoppedDecision(ticket, baselineMapping, analysis.stoppedBy));
        continue;
      }

      const { unavailable = "" } = analysis ?? {};
      const mapping = this.applyAgentAnalysis(baselineMapping, unavailable ? null : analysis);
      let decision = this.service.evaluate(ticket, {
        prompt,
        mapping,
        memoryByTicket
      });

      const clarificationMode = this.resolveClarificationMode(ticket, decision, analysis);
      if (clarificationMode) {
        const interaction = await this.interactionService.requestClarification({
          phase: "triage",
          ticket,
          question: this.buildClarificationQuestion(ticket, mapping, decision, analysis),
          reason: decision.short_reason,
          blocking: clarificationMode === "blocking",
          context: {
            productTarget: decision.product_target,
            repoTarget: decision.repo_target,
            confidence: decision.confidence,
            proposedFixSummary: analysis?.proposedFix?.summary ?? ""
          }
        });

        if (interaction && clarificationMode === "blocking") {
          const markers = buildInteractionMarkers(interaction.id);
          decision = {
            ...decision,
            status_decision: "blocked",
            short_reason: this.interactionService.buildAwaitingInputReason(
              interaction,
              decision.short_reason
            ),
            implementation_hint: interaction.question,
            last_outcome: "awaiting_input",
            recheck_conditions: [...(decision.recheck_conditions ?? []), markers.pending],
            execution_eligible: false
          };
        }
      }

      decision = this.interactionService?.enrichDecisionWithClarification(decision, ticket) ?? decision;
      decision = { ...decision, memory_used: summarizeRecall(recall) };
      if (unavailable) {
        // Nobody read the ticket: rules alone are no finished triage, also when nothing follows it.
        decision = {
          ...decision,
          runtime_failure: unavailable,
          runtime_failure_message: analysis.message,
          ...(decision.last_outcome === "triaged" ? { last_outcome: "runtime_error" } : {})
        };
      }
      if (this.interactionService?.hasPlannedQuestion?.(ticket.key)) {
        decision = { ...decision, dry_run: true };
      }
      decisions.push(decision);
      memoryByTicket.set(ticket.key, createMemoryRecord(decision));

      try {
        const insight = buildTriageInsight(ticket, mapping, decision, this.securityConfig?.redaction);
        if (insight) {
          const note = await this.semanticMemoryAdapter?.captureTriageInsight?.(insight);
          if (note?.id) {
            decision.memory_episode_ids = appendEpisode(existingRecord?.memory_episode_ids, note.id);
          }
        }
      } catch (error) {
        this.logger?.debug("Semantic memory triage capture skipped", {
          ticketKey: ticket.key,
          error: error.toolCode ?? error.message
        });
      }
    }

    // Deferred tickets were not judged: remembering them would change how the next run treats them.
    await this.ticketMemoryAdapter.upsertRecords(
      decisions.filter((decision) => !isDeferredStatus(decision.status_decision))
    );

    return decisions;
  }
}
