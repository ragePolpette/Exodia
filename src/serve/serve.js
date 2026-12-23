import { readFileSync } from "node:fs";
import { once } from "node:events";
import { InteractionStore } from "../interaction/interaction-store.js";
import { createLogger } from "../logging/logger.js";
import { CycleStore, localDay } from "../orchestration/cycle-store.js";
import { recoverInterruptedWork, runCycle } from "../orchestration/run-cycle.js";
import { resolveExecutionTrustLevel, resolveRunSettings } from "../orchestration/run-context.js";
import { logDeprecations } from "../orchestration/run-harness.js";
import { summarizeQueue, toPublicItems, WorkItemStore } from "../orchestration/work-item-store.js";
import { killRunningProcessesSync } from "../process/run-process.js";
import { releaseHeldLocksSync } from "../scheduling/run-lock.js";
import { createAdminServer } from "./admin-server.js";
import { CycleScheduler } from "./cycle-scheduler.js";
import { createEventEmitter } from "./event-stream.js";

export const adminTokenVariable = "EXODIA_ADMIN_TOKEN";
const stopSignals = ["SIGINT", "SIGTERM", "SIGBREAK", "SIGHUP"];
const connectionGraceMs = 500;
const { version } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
const emptyMemoryUsage = { recalls: 0, itemsUsed: 0, notes: 0, saves: 0, failures: 0, degraded: false };

function toPublicRun({ id, kind, startedAt, endedAt, status, ticketCount, pullRequestsOpened, costUsd, error }) {
  return { id, kind, startedAt, endedAt, status, ticketCount, pullRequestsOpened, costUsd, error };
}

/**
 * Reads the admin key and takes it out of the environment, so that no child process inherits it.
 * On Linux the kernel keeps showing the first environment of a process to other processes of the
 * same user (/proc/<pid>/environ): code that runs as Exodia's user can still find the key there.
 */
export function takeAdminToken(processEnv = process.env) {
  const token = `${processEnv[adminTokenVariable] ?? ""}`.trim();
  delete processEnv[adminTokenVariable];
  return token;
}

export class ExodiaService {
  constructor({ config, token, emit, dryRunOverride, executionEnabledOverride }) {
    this.config = config;
    this.overrides = { dryRunOverride, executionEnabledOverride };
    this.emit = emit;
    this.settings = resolveRunSettings(config, this.overrides);
    this.startedAt = new Date().toISOString();
    this.cycles = new CycleStore(config.unattended.cyclesFile);
    this.workItems = new WorkItemStore(config.unattended.workItemsFile);
    this.abortController = new AbortController();
    this.stopRequest = Promise.withResolvers();
    this.logger = createLogger({
      level: config.logging?.level ?? "info",
      includeTimestamp: config.logging?.includeTimestamp ?? false,
      redaction: config.security?.redaction
    });
    const onError = (error) => this.logger.error("Unexpected error", { error: error.message });
    // How a cycle ended is told after the state has changed: whoever hears it may ask at once.
    const endings = [];
    this.scheduler = new CycleScheduler({
      runCycle: () =>
        runCycle({
          config,
          abortSignal: this.abortController.signal,
          emit: (name, fields) => (name === "cycle.completed" ? endings.push([name, fields]) : emit(name, fields)),
          cycles: this.cycles,
          workItems: this.workItems,
          ...this.overrides
        }),
      intervalMs: config.unattended.intervalMinutes * 60000,
      pauseFile: config.unattended.pauseFile,
      emit,
      onError: (error) => {
        onError(error);
        endings.push(["cycle.failed", { level: "ERROR", status: "failed", reasonCode: error.code }]);
      },
      onIdle: () => endings.splice(0).forEach(([name, fields]) => emit(name, fields))
    });
    this.server = createAdminServer({ control: this, token, onError });
  }

  /** A stop request may come at any moment: nothing new begins after it. */
  async start() {
    const { host, port } = this.config.unattended.http;
    this.server.listen(port, host);
    await once(this.server, "listening");
    logDeprecations(this.config, this.logger);
    await recoverInterruptedWork({
      config: this.config,
      cycles: this.cycles,
      workItems: this.workItems,
      emit: this.emit,
      abortSignal: this.abortController.signal,
      ...this.overrides
    }).catch((error) => this.logger.error("Recovery failed, the next cycle tries again", { error: error.message }));
    if (this.scheduler.stopping) {
      return this.server.address();
    }
    this.emit("started", { status: this.settings.dryRun ? "dry_run" : "real" });
    await this.scheduler.start(await this.readLastStart());
    return this.server.address();
  }

  /**
   * The interval counts from the last cycle, except after an orderly stop in the middle of one: its
   * work is taken up at once. Not after a crash, which would repeat itself without a pause.
   */
  async readLastStart() {
    const [last] = (await this.cycles.read()).runs;
    return last?.status === "interrupted" && !last.error ? undefined : last?.startedAt;
  }

  health() {
    return {
      status: "ok",
      server: "exodia",
      version,
      state: this.scheduler.state,
      // True also while the running cycle ends: `state` says "running" until then.
      paused: this.scheduler.paused,
      dryRun: this.settings.dryRun
    };
  }

  async status() {
    const { runs, counters, spentByDay, spentTotalUsd, memory } = await this.cycles.read();
    const [last] = runs;
    const { interaction, agentRuntime } = this.config;
    const questions = interaction?.enabled ? await new InteractionStore(interaction.storeFile).list() : [];
    return {
      state: this.scheduler.state,
      // True also while the running cycle ends: `state` says "running" until then.
      paused: this.scheduler.paused,
      dryRun: this.settings.dryRun,
      trustLevel: resolveExecutionTrustLevel(this.config, this.settings),
      runtime: {
        provider: agentRuntime.enabled ? agentRuntime.provider : "none",
        model: agentRuntime.providers?.[agentRuntime.provider]?.model || agentRuntime.model || ""
      },
      startedAt: this.startedAt,
      lastCycle: last
        ? {
            id: last.id,
            startedAt: last.startedAt,
            endedAt: last.endedAt,
            status: last.status,
            error: last.error,
            followUps: last.followUps,
            intake: last.intake
          }
        : null,
      nextCycleAt: this.scheduler.nextCycleAt,
      queue: summarizeQueue(await this.workItems.list()),
      approvals: { pending: questions.filter((question) => question.status === "awaiting_response").length },
      budget: {
        maxUsdPerRun: agentRuntime.budget?.maxUsdPerRun ?? 0,
        spentTodayUsd: spentByDay[localDay()] ?? 0,
        spentTotalUsd
      },
      memory: memory ?? emptyMemoryUsage,
      counters
    };
  }

  async items() {
    return { items: toPublicItems(await this.workItems.list(), this.config.security?.redaction) };
  }

  async runs(limit) {
    return { runs: (await this.cycles.read()).runs.slice(0, limit).map(toPublicRun) };
  }

  async pause() {
    return this.scheduler.stopping ? false : this.scheduler.pause();
  }

  async resume() {
    return this.scheduler.stopping ? false : this.scheduler.resume();
  }

  cycle() {
    return this.scheduler.trigger();
  }

  shutdown() {
    this.requestStop("dashboard");
  }

  /** Every way of switching Exodia off ends here. Asking again changes nothing. */
  requestStop(reasonCode) {
    if (!this.scheduler.stopping) {
      this.scheduler.stopping = true;
      this.abortController.abort();
      this.stopRequest.resolve(reasonCode);
    }
  }

  /**
   * Resolves when Exodia has stopped, with false if the running cycle, or the start itself, did not
   * end in time. `started` is the promise of start(); the time counts from the request to stop.
   */
  async waitUntilStopped(started = Promise.resolve()) {
    const failedStart = new Promise((_, reject) => started.catch(reject));
    const reasonCode = await Promise.race([this.stopRequest.promise, failedStart]);
    let deadline;
    const inTime = await Promise.race([
      Promise.all([started.catch(() => {}), this.scheduler.stop()]).then(() => true),
      new Promise((resolve) => {
        deadline = setTimeout(() => resolve(false), this.config.unattended.shutdownTimeoutMs);
      })
    ]);
    clearTimeout(deadline);
    if (!inTime) {
      this.logger.error("The running work did not end in time, leaving anyway");
      killRunningProcessesSync();
      releaseHeldLocksSync();
    }

    if (this.server.listening) {
      // The answer to the shutdown request itself may still be on its way.
      const closed = once(this.server, "close");
      this.server.close();
      const cutOff = setTimeout(() => this.server.closeAllConnections(), connectionGraceMs);
      await closed;
      clearTimeout(cutOff);
    }
    this.emit("stopped", { level: inTime ? "INFO" : "WARN", status: inTime ? "clean" : "forced", reasonCode });
    return inTime;
  }
}

/** Runs until it is told to stop. Resolves with the exit code of the process. */
export async function serve({ config, token = takeAdminToken(), ...overrides }) {
  const emit = createEventEmitter((line) => process.stdout.write(line));
  const service = new ExodiaService({ config, token, emit, ...overrides });
  let signals = 0;
  for (const signal of stopSignals) {
    process.on(signal, () => {
      signals += 1;
      if (signals > 1) {
        killRunningProcessesSync();
        releaseHeldLocksSync();
        process.exit(1);
      }
      service.requestStop("signal");
    });
  }
  // The supervisor that reads the events may go away first; Exodia still has to end cleanly.
  process.stdout.on("error", () => {});

  return (await service.waitUntilStopped(service.start())) ? 0 : 1;
}
