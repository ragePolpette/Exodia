import { TriageAgent } from "../agents/triage-agent.js";
import { VerificationAgent } from "../agents/verification-agent.js";
import { loadConfig } from "../config/load-config.js";
import { assertMode, isDeferredStatus } from "../contracts/harness-contracts.js";
import { WorktreePreparation } from "../execution/worktree-preparation.js";
import { renderExecutionReport } from "../execution/render-execution-report.js";
import { resolveApprovalDecision } from "../interaction/interaction-contracts.js";
import { renderFinalReport } from "../reporting/render-final-report.js";
import { redactText } from "../security/redaction.js";
import { TicketMapper } from "../targeting/ticket-mapper.js";
import { renderTriageReport } from "../triage/render-triage-report.js";
import {
  checkBitbucketAccess,
  checkConnectedServers,
  createRunContext,
  createRunServices,
  recoverInterruptedRun,
  resolveExecutionTrustLevel
} from "./run-context.js";
import { describeTicketResult } from "./describe-ticket-result.js";
import { PublicationResumer } from "./resume-publications.js";
import { WorkItemStore } from "./work-item-store.js";

function countBy(items, field) {
  return items.reduce((accumulator, item) => {
    const key = item[field];
    accumulator[key] = (accumulator[key] ?? 0) + 1;
    return accumulator;
  }, {});
}

function createAuditEntry(phase, message, details = {}) {
  return {
    phase,
    message,
    details,
    at: new Date().toISOString()
  };
}

function isCandidateDecision(decision) {
  return ["feasible", "feasible_low_confidence"].includes(decision.status_decision);
}

function approvalRequired(policy, decision) {
  if (!isCandidateDecision(decision)) {
    return false;
  }

  if (policy === "always") {
    return true;
  }

  return policy === "on_low_confidence" && decision.status_decision === "feasible_low_confidence";
}

function extractApprovalDecision(ticket) {
  for (const clarification of ticket.humanClarifications ?? []) {
    if (clarification.phase !== "candidate_approval") {
      continue;
    }

    const decision = resolveApprovalDecision(clarification.text ?? "");
    if (decision) {
      return {
        decision,
        respondedBy: clarification.authorEmail || clarification.authorId || clarification.author || "",
        respondedAt: clarification.respondedAt ?? "",
        source: clarification.source ?? "",
        interactionId: clarification.interactionId ?? ""
      };
    }
  }

  return { decision: "" };
}

async function applyCandidateApprovalGate({
  candidateItems,
  workflowStore,
  interactionService,
  humanApprovalPolicy,
  logger
}) {
  if (!workflowStore) {
    return {
      approvedItems: candidateItems,
      awaitingApproval: [],
      rejected: []
    };
  }

  const approvedItems = [];
  const awaitingApproval = [];
  const rejected = [];

  for (const item of candidateItems) {
    if (!isCandidateDecision(item.decision)) {
      approvedItems.push(item);
      continue;
    }

    const required = approvalRequired(humanApprovalPolicy, item.decision);
    if (!required) {
      await workflowStore.markApproval({
        ticket: item.ticket,
        required: false,
        status: "approved",
        reason: "human approval not required by workflow policy"
      });
      approvedItems.push(item);
      continue;
    }

    const explicitDecision = extractApprovalDecision(item.ticket);
    const responseAudit = {
      respondedBy: explicitDecision.respondedBy,
      respondedAt: explicitDecision.respondedAt,
      responseSource: explicitDecision.source,
      interaction: explicitDecision.interactionId ? { id: explicitDecision.interactionId } : null
    };
    if (explicitDecision.decision === "approved") {
      await workflowStore.markApproval({
        ticket: item.ticket,
        required: true,
        status: "approved",
        reason: "human approved candidate",
        ...responseAudit
      });
      approvedItems.push(item);
      continue;
    }

    if (explicitDecision.decision === "rejected") {
      await workflowStore.markApproval({
        ticket: item.ticket,
        required: true,
        status: "rejected",
        reason: "human rejected candidate",
        ...responseAudit
      });
      rejected.push(item);
      continue;
    }

    const interaction = await interactionService?.requestClarification?.({
      phase: "candidate_approval",
      ticket: item.ticket,
      question: [
        `Approve Exodia to analyze ${item.ticket.key}?`,
        `Candidate target: ${item.decision.product_target}/${item.decision.repo_target}.`,
        `Reason: ${item.decision.short_reason}.`,
        "Reply with /exodia approve to continue or /exodia reject to skip."
      ].join(" "),
      reason: item.decision.short_reason,
      blocking: true,
      context: {
        productTarget: item.decision.product_target,
        repoTarget: item.decision.repo_target,
        confidence: item.decision.confidence
      }
    });

    await workflowStore.markApproval({
      ticket: item.ticket,
      required: true,
      status: "awaiting_response",
      interaction,
      reason: interaction
        ? "candidate waiting for human approval"
        : "candidate requires approval but no interaction channel delivered the question"
    });
    awaitingApproval.push(item);
    logger?.info("Candidate is waiting for human approval", {
      ticketKey: item.ticket.key,
      interactionId: interaction?.id ?? ""
    });
  }

  return {
    approvedItems,
    awaitingApproval,
    rejected
  };
}

export function logDeprecations(config, logger) {
  for (const notice of config.deprecations ?? []) {
    logger.warn(notice);
  }
}

/** As the cycle does before its new tickets: finished work is published, not paid for again. */
async function publishFinishedWork(context, services) {
  const workItems = new WorkItemStore(context.config.unattended.workItemsFile);
  return (await new PublicationResumer({ context, services, workItems }).run()).results;
}

/**
 * One triage and execution run. A caller that already owns a run (the unattended cycle) passes its
 * `context` and `services`; `selectTickets` then decides which of the loaded tickets are taken on,
 * and `onTicketsRefused` hears about those whose worktree cannot be used: they are left out.
 */
export async function runHarness({
  configPath = "./config/harness.config.example.json",
  modeOverride,
  dryRunOverride,
  executionEnabledOverride,
  abortSignal = null,
  context: givenContext,
  services: givenServices,
  selectTickets,
  onTicketsRefused
} = {}) {
  const context =
    givenContext ??
    createRunContext({
      config: await loadConfig(configPath),
      modeOverride,
      dryRunOverride,
      executionEnabledOverride,
      abortSignal
    });
  const { config, mode, dryRun, executionEnabled, logger, logPaths, runLogStore } = context;
  const localRunId = context.runId;
  const runStartedAt = context.startedAt;
  const executionDryRun = dryRun;
  const auditTrail = [];
  auditTrail.push(createAuditEntry("run", "harness run started", { mode, dryRun }));
  const progress = { workflowStore: null, agentRuntime: null, ticketCount: 0 };
  let worktree = null;

  try {
    assertMode(mode);
    logger.info("Harness run started", { mode, dryRun, configPath: config.configPath });
    if (!givenServices) {
      logDeprecations(config, logger);
    }
    const services = givenServices ?? createRunServices(context);
    const {
      adapters,
      agentRuntime,
      ticketMemoryAdapter,
      kinds,
      analysisArtifactStore,
      workflowStore,
      interactionService,
      executionAgent
    } = services;
    progress.agentRuntime = agentRuntime;
    progress.workflowStore = workflowStore;
    const {
      jira: jiraAdapter,
      llmMemory: semanticMemoryAdapter,
      llmSqlDb: sqlDbAdapter,
      bitbucket: bitbucketAdapter
    } = adapters;
    auditTrail.push(createAuditEntry("bootstrap", "adapters bootstrapped", kinds));
    logger.info("Adapter modes selected", kinds);

    const ticketMapper = new TicketMapper({ targeting: config.targeting });
    const triageAgent = new TriageAgent({
      ticketMapper,
      ticketMemoryAdapter,
      semanticMemoryAdapter,
      sqlDbAdapter,
      interactionService,
      agentRuntime,
      analysisArtifactStore,
      logger,
      securityConfig: config.security,
      runtimePromptConfig: config
    });
    const verificationAgent = new VerificationAgent({
      bitbucketAdapter,
      verificationConfig: config.verification,
      interactionService,
      agentRuntime,
      analysisArtifactStore,
      logger,
      runtimePromptConfig: config
    });
    const promptContexts = await Promise.all([
      triageAgent.preparePromptContext(),
      verificationAgent.preparePromptContext(),
      executionAgent.preparePromptContext()
    ]);
    const promptContext = promptContexts[0];
    auditTrail.push(createAuditEntry("prompt-context", "agent prompt context loaded", {
      workspaceRoot: promptContext.workspaceRoot,
      files: promptContext.files.map((file) => file.filePath),
      missingGeneral: promptContext.missingGeneral,
      missingTarget: promptContext.missingTarget
    }));
    logger.info("Agent prompt context loaded", {
      workspaceRoot: promptContext.workspaceRoot,
      files: promptContext.files.map((file) => file.filePath),
      missingGeneral: promptContext.missingGeneral,
      missingTarget: promptContext.missingTarget
    });

    if (!givenServices) {
      await recoverInterruptedRun(context, services);
      await checkConnectedServers(context, services);
    }

    if (!dryRun) {
      await ticketMemoryAdapter.forgetDryRuns();
    }
    const executes = mode === "triage-and-execution";
    const published = executes && !givenServices ? await publishFinishedWork(context, services) : [];
    const memoryBefore = await ticketMemoryAdapter.listRecords();
    const loadedTickets = await jiraAdapter.listOpenTickets();
    const interactionPreparation = interactionService
      ? await interactionService.prepareTickets(loadedTickets)
      : { tickets: loadedTickets, pending: [], resolved: [] };
    let tickets = selectTickets
      ? await selectTickets({
          tickets: interactionPreparation.tickets,
          records: memoryBefore,
          workflowRecords: (await workflowStore?.list()) ?? []
        })
      : interactionPreparation.tickets.filter(({ key }) => !published.some(({ ticketKey }) => ticketKey === key));
    // A run a person started keeps every ticket, and says at the end what happened to it.
    if (!onTicketsRefused) {
      progress.ticketCount = tickets.length;
      await workflowStore?.ensureTickets(tickets);
    }
    // Before the first paid call, and first what touches nothing: the policy, the pull requests, then the worktree.
    if (tickets.length > 0 && executes) {
      await executionAgent.resolvePolicy();
      await checkBitbucketAccess(context, services, tickets[0]);
      worktree = new WorktreePreparation({ executionAgent, bitbucketAdapter, ticketMapper, logger });
      const { ready, refused } = await worktree.open(tickets);
      if (refused.length > 0 && onTicketsRefused) {
        await onTicketsRefused(refused);
        tickets = ready;
      }
    }
    if (selectTickets && tickets.length === 0) {
      logger.info("No ticket to take on", { loaded: loadedTickets.length });
      return { idle: true, runId: localRunId, mode, dryRun, ticketCount: 0, triage: [], verification: [], execution: [] };
    }
    progress.ticketCount = tickets.length;
    await workflowStore?.ensureTickets(tickets);
    auditTrail.push(createAuditEntry("input", "tickets loaded", { count: tickets.length }));
    if (interactionPreparation.pending.length > 0 || interactionPreparation.resolved.length > 0) {
      auditTrail.push(
        createAuditEntry("interaction", "interaction state synchronized", {
          pending: interactionPreparation.pending.length,
          resolved: interactionPreparation.resolved.length
        })
      );
    }
    logger.debug("Tickets loaded", { count: tickets.length });
    const triage = await triageAgent.run(tickets);
    for (const decision of triage.filter((item) => !isDeferredStatus(item.status_decision))) {
      await workflowStore?.recordCandidate(decision);
    }
    auditTrail.push(
      createAuditEntry("triage", "triage completed", {
        count: triage.length,
        feasible: triage.filter((item) => item.status_decision === "feasible").length
      })
    );
    logger.info("Triage completed", {
      count: triage.length,
      feasible: triage.filter((item) => item.status_decision === "feasible").length
    });
    const candidateItems = triage
      .filter((decision) =>
        ["feasible", "feasible_low_confidence", "blocked", "not_feasible"].includes(
          decision.status_decision
        )
      )
      .map((decision) => ({
        decision,
        ticket: tickets.find((ticket) => ticket.key === decision.ticket_key),
        memoryRecall: triageAgent.getRecall(decision.ticket_key),
        analysis: triageAgent.getAnalysis(decision.ticket_key)
      }))
      .filter((item) => item.ticket);
    const approvalGate = await applyCandidateApprovalGate({
      candidateItems,
      workflowStore,
      interactionService,
      humanApprovalPolicy: config.workflow?.humanApprovalPolicy ?? "skip",
      logger
    });
    auditTrail.push(
      createAuditEntry("approval", "candidate approval gate completed", {
        approved: approvalGate.approvedItems.length,
        awaiting: approvalGate.awaitingApproval.length,
        rejected: approvalGate.rejected.length
      })
    );
    const verification = executes ? await verificationAgent.run(approvalGate.approvedItems) : [];
    for (const result of verification.filter((item) => !isDeferredStatus(item.status))) {
      await workflowStore?.markPhase(
        result.ticketKey,
        "analysis",
        result.status === "approved"
          ? "analysis_approved"
          : result.status === "needs_review"
            ? "code_analysis_ready"
            : "blocked",
        result.analysisArtifact ? "analysis" : ""
      );
    }
    const approvedItemsByTicket = new Map(approvalGate.approvedItems.map((item) => [item.ticket.key, item]));
    const reviewMemoryRecords = verification
      .filter((result) => result.status !== "approved" && !isDeferredStatus(result.status))
      .map((result) => {
        const item = approvedItemsByTicket.get(result.ticketKey);
        const decision = result.refinedDecision ?? item?.decision ?? {};
        const ticket = item?.ticket ?? {};
        return {
          ticket_key: result.ticketKey,
          project_key: result.projectKey ?? ticket.projectKey,
          product_target: decision.product_target ?? ticket.productTarget ?? "unknown",
          repo_target: decision.repo_target ?? ticket.repoTarget ?? "UNKNOWN",
          status_decision: decision.status_decision ?? "blocked",
          confidence: decision.confidence ?? 0,
          short_reason: result.reason ?? decision.short_reason ?? "",
          implementation_hint: decision.implementation_hint ?? "",
          branch_name: "",
          pr_url: "",
          last_outcome: result.runtimeFailure ? "runtime_error" : result.status,
          ...(interactionService?.hasPlannedQuestion(result.ticketKey) ? { dry_run: true } : {}),
          recheck_conditions: decision.recheck_conditions ?? []
        };
      });
    if (reviewMemoryRecords.length > 0) {
      await ticketMemoryAdapter.upsertRecords(reviewMemoryRecords);
    }
    auditTrail.push(
      createAuditEntry("verification", "verification completed", {
        count: verification.length,
        approved: verification.filter((item) => item.status === "approved").length
      })
    );
    logger.info("Verification completed", {
      count: verification.length,
      approved: verification.filter((item) => item.status === "approved").length
    });
    const verificationByTicket = new Map(verification.map((result) => [result.ticketKey, result]));
    const executionCandidates =
      executes && config.verification.enabled !== false
        ? approvalGate.approvedItems
            .filter((item) => verificationByTicket.get(item.ticket.key)?.status === "approved")
            .map((item) => ({
              ...item,
              decision: verificationByTicket.get(item.ticket.key)?.refinedDecision ?? item.decision,
              verification: verificationByTicket.get(item.ticket.key) ?? null
            }))
        : approvalGate.approvedItems;

    const executed = executes ? await executionAgent.run(executionCandidates) : [];
    const execution = [...published, ...executed];
    for (const result of executed.filter((item) => !isDeferredStatus(item.status) && item.reasonCode !== "worktree_claimed")) {
      await workflowStore?.markPhase(
        result.ticketKey,
        result.status === "pr_opened" ? "implementationCheck" : "implementation",
        result.status === "pr_opened"
          ? "pr_opened"
          : result.status === "blocked"
            ? "blocked"
            : result.status === "failed"
              ? "failed"
              : "implementation_ready",
        result.status
      );
    }
    const runtimeUsage = agentRuntime.usageLedger.summary();
    const memoryAfter = await ticketMemoryAdapter.listRecords();
    const workflowSnapshot = workflowStore ? await workflowStore.snapshot() : null;
    auditTrail.push(
      createAuditEntry("execution", "execution completed", {
        count: execution.length
      })
    );
    logger.info("Execution completed", { count: execution.length });

    const runRecord = await sqlDbAdapter.recordRun({
      mode,
      dryRun,
      ticketCount: tickets.length,
      runId: localRunId
    });
    auditTrail.push(
      createAuditEntry("run-record", "run record handled", {
        runId: runRecord.runId ?? "",
        stored: runRecord.stored ?? false
      })
    );
    logger.debug("Run recorded in sql-db adapter", runRecord);

    const memoryUsage = semanticMemoryAdapter.getUsage();
    if (memoryUsage.failures > 0) {
      logger.warn("Semantic memory had failures during the run", memoryUsage);
    }

    const triageCounts = countBy(triage, "status_decision");
    const verificationCounts = countBy(verification, "status");
    const executionCounts = countBy(execution, "status");
    const executionTrustLevel = resolveExecutionTrustLevel(config, { dryRun, executionEnabled });
    const resumeStats = {
      memoryRecordsBefore: memoryBefore.length,
      memoryRecordsAfter: memoryAfter.length,
      skippedAlreadyRejected: triageCounts.skipped_already_rejected ?? 0,
      skippedAlreadyInProgress: triageCounts.skipped_already_in_progress ?? 0,
      skippedAlreadyNeedsReview: triageCounts.skipped_already_needs_review ?? 0,
      blockedFromMemory: triage.filter(
        (item) => item.status_decision === "blocked" && item.last_outcome === "blocked"
      ).length
    };

    if (
      resumeStats.skippedAlreadyRejected > 0 ||
      resumeStats.skippedAlreadyInProgress > 0 ||
      resumeStats.skippedAlreadyNeedsReview > 0
    ) {
      logger.warn("Resume reused existing memory decisions", resumeStats);
    }

    const summary = {
      mode,
      dryRun,
      adapterKinds: kinds,
      executionEnabled,
      executionDryRun,
      executionTrustLevel,
      agentRuntime: {
        provider: agentRuntime.provider,
        enabled: agentRuntime.isEnabled(),
        enabledPhases: agentRuntime.config.enabledPhases,
        artifactFile: config.agentRuntime.artifactFile,
        implementationArtifactFile: config.agentRuntime.implementationArtifactFile
      },
      runtimeUsage,
      interactionStats: {
        pending: interactionPreparation.pending.length,
        resolved: interactionPreparation.resolved.length
      },
      workflow: workflowSnapshot,
      runId: localRunId,
      recordedRunId: runRecord.runId ?? "",
      runStartedAt,
      logFiles: logPaths
        ? {
            jsonl: logPaths.jsonlFile,
            summaryText: logPaths.summaryTextFile,
            summaryJson: logPaths.summaryJsonFile
          }
        : null,
      ticketCount: tickets.length,
      triage,
      execution,
      triageCounts,
      verification,
      verificationCounts,
      executionCounts,
      auditTrail,
      resumeStats,
      memory: memoryUsage,
      memoryFile: config.memory.filePath,
      triageReport: renderTriageReport({
        mode,
        dryRun,
        executionTrustLevel,
        adapterKinds: kinds,
        runId: localRunId,
        ticketCount: tickets.length,
        interactionStats: {
          pending: interactionPreparation.pending.length,
          resolved: interactionPreparation.resolved.length
        },
        logFiles: logPaths
          ? {
              jsonl: logPaths.jsonlFile,
              summaryText: logPaths.summaryTextFile,
              summaryJson: logPaths.summaryJsonFile
            }
          : null,
        triageCounts,
        auditTrail,
        resumeStats,
        triage,
        memoryFile: config.memory.filePath,
        redaction: config.security?.redaction
      }),
      executionReport: renderExecutionReport({
        mode,
        dryRun,
        executionTrustLevel,
        adapterKinds: kinds,
        runId: localRunId,
        verification,
        verificationCounts,
        executionCounts,
        runtimeUsage,
        interactionStats: {
          pending: interactionPreparation.pending.length,
          resolved: interactionPreparation.resolved.length
        },
        logFiles: logPaths
          ? {
              jsonl: logPaths.jsonlFile,
              summaryText: logPaths.summaryTextFile,
              summaryJson: logPaths.summaryJsonFile
            }
          : null,
        auditTrail,
        resumeStats,
        triage,
        execution,
        memoryFile: config.memory.filePath,
        redaction: config.security?.redaction
      })
    };

    if (executes && !givenServices) {
      const waiting = (await interactionService?.listPendingInteractions()) ?? [];
      const ticketKeys = new Set([...tickets.map(({ key }) => key), ...execution.map(({ ticketKey }) => ticketKey)]);
      await services.stopNotices.report(
        [...ticketKeys].map((ticketKey) => ({
          ticketKey,
          ...describeTicketResult({ summary, ticketKey, awaiting: waiting.some((record) => record.ticketKey === ticketKey) })
        }))
      );
    }

    const finalReport = renderFinalReport(summary);
    runLogStore.writeSummary({
      text: finalReport,
      json: {
        runId: localRunId,
        recordedRunId: runRecord.runId ?? "",
        startedAt: runStartedAt,
        mode,
        dryRun,
        adapterKinds: kinds,
        ticketCount: tickets.length,
        triageCounts,
        verificationCounts,
        executionCounts,
        runtimeUsage,
        interactionStats: summary.interactionStats,
        workflow: workflowSnapshot,
        memory: memoryUsage,
        resumeStats,
        auditTrail
      }
    });

    return {
      ...summary,
      finalReport
    };
  } catch (error) {
    const message = redactText(error?.message ?? String(error), config.security?.redaction);
    auditTrail.push(createAuditEntry("run", "harness run failed", { error: message }));
    logger.error("Harness run failed", { error: message });
    const workflowSnapshot = await progress.workflowStore?.snapshot().catch(() => null);
    runLogStore.writeSummary({
      text: [
        "Exodia Final Report",
        "Status: failed",
        `Run id: ${localRunId}`,
        `Mode: ${mode}`,
        `Dry run: ${dryRun}`,
        `Error: ${message}`,
        "Audit trail:",
        ...auditTrail.map((entry) => `- ${entry.phase}: ${entry.message}`)
      ].join("\n"),
      json: {
        runId: localRunId,
        status: "failed",
        error: message,
        startedAt: runStartedAt,
        endedAt: new Date().toISOString(),
        mode,
        dryRun,
        ticketCount: progress.ticketCount,
        workflow: workflowSnapshot ?? null,
        runtimeUsage: progress.agentRuntime?.usageLedger.summary() ?? null,
        auditTrail
      }
    });
    throw error;
  } finally {
    await worktree?.close();
  }
}
