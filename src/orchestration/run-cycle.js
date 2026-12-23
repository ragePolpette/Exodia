import { existsSync } from "node:fs";
import { runBudgetExhaustedCode } from "../agent-runtime/runtime-usage-ledger.js";
import { PullRequestFollowUpService, trackPullRequests } from "../followup/follow-up-service.js";
import { isPublishingBlocked } from "../mcp/service-outage.js";
import { runLockHeldCode, withRunLock } from "../scheduling/run-lock.js";
import { redactText } from "../security/redaction.js";
import { createCycleId, CycleStore } from "./cycle-store.js";
import { closeInterruptedTickets, TicketIntake } from "./intake.js";
import { PublicationResumer } from "./resume-publications.js";
import { checkConnectedServers, createRunContext, createRunServices, recoverInterruptedRun } from "./run-context.js";
import { summarizeQueue, WorkItemStore } from "./work-item-store.js";

const counterByEvent = {
  "ticket.triaged": "ticketsTriaged",
  "pr.opened": "pullRequestsOpened",
  "pr.merged": "merged",
  "pr.declined": "declined",
  "ticket.blocked": "blocked",
  "ticket.failed": "failed"
};

function roundUsd(value) {
  return Number(value.toFixed(6));
}

/** Why new tickets have to wait, or an empty string when the review queue leaves room for them. */
function findIntakeBlocker({ publications, followUps, queue, ledger, unattended, abortSignal }) {
  if (abortSignal?.aborted) {
    return "stopping";
  }
  if (isPublishingBlocked([...followUps.unpublished, ...publications.errors])) {
    return "pull_requests_not_opened";
  }
  if (followUps.unreadable > 0) {
    return "pull_requests_unreadable";
  }
  if (queue.actionable > 0) {
    return "review_queue_not_clear";
  }
  if (queue.openPullRequests + publications.waiting >= unattended.maxOpenPullRequests) {
    return "max_open_pull_requests";
  }
  return ledger.isExhausted() ? "budget_exhausted" : "";
}

function writeRunSummary(context, { ledger, memory, intake, ...details }) {
  // With intake the run already has the full report of the harness.
  if (intake > 0) {
    return;
  }
  const text = [
    "Exodia Cycle Report",
    `Run id: ${context.runId}`,
    `Dry run: ${context.dryRun}`,
    `Pull requests followed: ${details.followUps}`,
    `New tickets: none${details.reasonCode ? ` (${details.reasonCode})` : ""}`
  ].join("\n");
  context.runLogStore.writeSummary({
    text,
    json: {
      runId: context.runId,
      startedAt: context.startedAt,
      mode: context.mode,
      dryRun: context.dryRun,
      ticketCount: details.ticketCount,
      runtimeUsage: ledger.summary(),
      memory
    }
  });
}

/** After every paid call, not at the end: what a killed cycle has spent is spent all the same. */
async function recordSpending({ cycles, workItems, runId, ticketKey, costUsd, totalUsd }) {
  await cycles.recordCost(runId, totalUsd);
  const item = ticketKey ? await workItems.get(ticketKey) : null;
  if (item && costUsd > 0) {
    await workItems.update(ticketKey, { costUsd: roundUsd(item.costUsd + costUsd) });
  }
}

async function closeInterruptedWork({ config, cycles, workItems, emit }) {
  await cycles.closeInterrupted();
  await closeInterruptedTickets({ workItems, emit, maxAttempts: config.unattended.maxAttemptsPerTicket });
}

async function runLockedCycle({ context, cycles, workItems, emit }) {
  const { config, runId, abortSignal, dryRun, logger } = context;
  const startedAt = Date.now();
  const counters = {};
  const track = (event, fields) => {
    const counter = counterByEvent[event];
    if (counter && !(dryRun && event.startsWith("pr."))) {
      counters[counter] = (counters[counter] ?? 0) + 1;
    }
    emit(event, { runId, ...fields });
  };

  await closeInterruptedWork({ config, cycles, workItems, emit: track });
  await cycles.start(runId, context.startedAt);
  track("cycle.started", {});

  const result = { status: "completed", error: null, followUps: 0, intake: 0, ticketCount: 0, pullRequestsOpened: 0, costUsd: 0 };
  let services = null;
  let reasonCode = "";
  let failure = null;
  const worked = new Set();
  try {
    services = createRunServices(context);
    services.agentRuntime.onUsage = ({ ticketKey, costUsd, totalUsd }) =>
      recordSpending({ cycles, workItems, runId, ticketKey, costUsd, totalUsd });
    await recoverInterruptedRun(context, services);
    await checkConnectedServers(context, services);

    const followUps = await new PullRequestFollowUpService({
      config,
      services,
      workItems,
      logger,
      emit: track,
      dryRun,
      abortSignal
    }).run();
    result.followUps = followUps.handled;
    followUps.worked.forEach((ticketKey) => worked.add(ticketKey));

    const publications = await new PublicationResumer({ context, services, workItems, emit: track }).run();
    publications.results.forEach(({ ticketKey }) => worked.add(ticketKey));
    await trackPullRequests({ records: await services.ticketMemoryAdapter.listRecords(), workItems });

    reasonCode = findIntakeBlocker({
      publications,
      followUps,
      queue: summarizeQueue(await workItems.list()),
      ledger: services.agentRuntime.usageLedger,
      unattended: config.unattended,
      abortSignal
    });
    if (reasonCode) {
      logger.info("New tickets have to wait", { reasonCode });
    } else {
      const intake = new TicketIntake({ context, services, workItems, emit: track });
      try {
        await intake.run();
      } finally {
        result.intake = intake.worked.length;
        intake.worked.forEach((ticketKey) => worked.add(ticketKey));
      }
    }
  } catch (error) {
    failure = error;
  }

  // Whatever stopped a ticket in this cycle, also before the work began: a kill, or an earlier run.
  const changed = (await workItems.list()).filter((item) => item.updatedAt >= context.startedAt);
  await services?.stopNotices.report(changed, { post: !abortSignal?.aborted });

  const ledger = services?.agentRuntime.usageLedger;
  const usage = ledger?.summary();

  const memory = services?.adapters.llmMemory.getUsage() ?? null;
  result.costUsd = usage?.costUsd ?? 0;
  result.ticketCount = worked.size;
  result.pullRequestsOpened = counters.pullRequestsOpened ?? 0;
  if (abortSignal?.aborted) {
    result.status = "interrupted";
    reasonCode = "shutdown";
  } else if (failure) {
    result.status = "failed";
    result.error = redactText(failure.message, config.security?.redaction).slice(0, 500);
  }

  for (const { ticketKey, code } of ledger?.errors ?? []) {
    track("runtime.error", { level: "ERROR", ticketKey, reasonCode: code });
  }
  if (usage?.budget.exhausted) {
    track("budget.exhausted", { level: "WARN", costUsd: usage.costUsd, reasonCode: runBudgetExhaustedCode });
  }
  if (memory?.degraded && !abortSignal?.aborted) {
    track("memory.degraded", { level: "WARN" });
  }

  await cycles.finish(runId, result, { counters, memory });
  if (services) {
    writeRunSummary(context, { ledger, memory, reasonCode, ...result });
  }
  track(result.status === "failed" ? "cycle.failed" : "cycle.completed", {
    level: { failed: "ERROR", interrupted: "WARN" }[result.status] ?? "INFO",
    status: result.status,
    durationMs: Date.now() - startedAt,
    costUsd: result.costUsd,
    reasonCode: reasonCode || failure?.code
  });
  if (result.error) {
    logger.error("Cycle failed", { error: result.error });
  }
  return { id: runId, ...result, reasonCode };
}

function warnAboutStaleLock(logger) {
  return (holder) => logger.warn("Recovered the lock of a run that no longer exists", { pid: holder?.pid });
}

/** Tidies up after a run that was killed. Leaves everything alone while another run is alive. */
export async function recoverInterruptedWork({ config, cycles, workItems, emit = () => {}, ...overrides }) {
  const context = createRunContext({ config, runId: "recovery", unattended: true, ...overrides });
  try {
    await withRunLock(
      config.scheduling.lockFile,
      async () => {
        await closeInterruptedWork({ config, cycles, workItems, emit });
        const { activeWorkFile, activeProcessesFile } = config.unattended;
        if (existsSync(activeWorkFile) || existsSync(activeProcessesFile)) {
          await recoverInterruptedRun(context, createRunServices(context));
        }
      },
      { onStaleLock: warnAboutStaleLock(context.logger) }
    );
  } catch (error) {
    if (error?.code !== runLockHeldCode) {
      throw error;
    }
  }
}

/**
 * One unattended cycle: first the open pull requests, then new tickets, but only when no review
 * work is left and few enough pull requests are waiting. Never throws for what happens inside the
 * cycle; a lock held by another run yields the status "skipped".
 */
export async function runCycle({
  config,
  abortSignal = null,
  emit = () => {},
  cycles = new CycleStore(config.unattended.cyclesFile),
  workItems = new WorkItemStore(config.unattended.workItemsFile),
  dryRunOverride,
  executionEnabledOverride
}) {
  const context = createRunContext({ config, runId: createCycleId(), abortSignal, unattended: true, dryRunOverride, executionEnabledOverride });
  try {
    return await withRunLock(
      config.scheduling.lockFile,
      () => runLockedCycle({ context, cycles, workItems, emit }),
      { onStaleLock: warnAboutStaleLock(context.logger) }
    );
  } catch (error) {
    if (error?.code !== runLockHeldCode) {
      throw error;
    }
    context.logger.warn("Cycle skipped: another run is in progress");
    emit("cycle.completed", { level: "WARN", runId: context.runId, status: "skipped", reasonCode: "run_lock_held" });
    return { id: context.runId, status: "skipped", reasonCode: "run_lock_held", error: null };
  }
}
