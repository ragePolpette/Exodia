#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { parseArguments, renderHelp, UsageError } from "./cli/parse-arguments.js";
import { runCycle } from "./orchestration/run-cycle.js";
import { runHarness } from "./orchestration/run-harness.js";
import { renderDoctorReport, runDoctor } from "./doctor/doctor-service.js";
import { loadConfig as readConfig } from "./config/load-config.js";
import { InteractionStore } from "./interaction/interaction-store.js";
import { collectMonitoringSnapshot } from "./monitoring/monitoring-service.js";
import { renderMonitoringSnapshot } from "./monitoring/render-monitor-report.js";
import { renderPublishReadinessReport, runPublishReadinessReview } from "./review/publish-readiness.js";
import { resolveWorkspaceRootForChecks } from "./review/resolve-check-workspace.js";
import { resolveScheduleProfile, withRunLock } from "./scheduling/scheduling-service.js";
import { hideBridgeCredentials, takeBridgeCredentials } from "./security/bridge-credentials.js";
import { takeRegistryCredentials } from "./security/registry-credentials.js";
import { renderScanReport, scanWorkspace } from "./security/public-hygiene.js";
import { releaseHeldLocksSync } from "./scheduling/run-lock.js";
import { killRunningProcessesSync } from "./process/run-process.js";
import { serve, takeAdminToken } from "./serve/serve.js";

/** Every command starts here, so nothing is started before the credentials are out of the environment. */
async function loadConfig(configPath) {
  const config = await readConfig(configPath);
  await takeRegistryCredentials(config);
  return config;
}

function renderSummary(summary) {
  if (summary.mode === "triage-and-execution" && summary.report === "execution") {
    return summary.executionReport;
  }

  if (summary.report === "final") {
    return summary.finalReport;
  }

  if (summary.mode === "triage-only") {
    return summary.triageReport;
  }
  return summary.finalReport;
}

function renderCycle(result) {
  return [
    "Exodia Cycle",
    `Status: ${result.status}${result.reasonCode ? ` (${result.reasonCode})` : ""}`,
    `Run id: ${result.id}`,
    `Pull requests followed: ${result.followUps ?? 0}`,
    `Tickets taken on: ${result.intake ?? 0}`,
    `Pull requests opened: ${result.pullRequestsOpened ?? 0}`,
    `Cost: $${(result.costUsd ?? 0).toFixed(4)}`,
    ...(result.error ? [`Error: ${result.error}`] : [])
  ].join("\n");
}

/** Ctrl+C and SIGTERM end the work in an orderly way; a second one does not wait any longer. */
async function runUntilStopped(callback) {
  const controller = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(signal, () => {
      if (controller.signal.aborted) {
        killRunningProcessesSync();
        releaseHeldLocksSync();
        process.exit(130);
      }
      controller.abort();
    });
  }

  try {
    return await callback(controller.signal);
  } finally {
    if (controller.signal.aborted) {
      process.exitCode = 130;
    }
  }
}

async function runCycleCommand(options) {
  const config = await loadConfig(options.configPath);
  if (existsSync(config.unattended.pauseFile)) {
    console.log(options.json ? JSON.stringify({ status: "paused" }) : "Exodia is paused, no cycle was run.");
    return;
  }

  const result = await runUntilStopped((abortSignal) =>
    runCycle({
      config,
      abortSignal,
      dryRunOverride: options.dryRun,
      executionEnabledOverride: options.executionEnabled
    })
  );
  console.log(options.json ? JSON.stringify(result, null, 2) : renderCycle(result));
  if (result.status === "failed" || result.status === "skipped") {
    process.exitCode = 1;
  }
}

async function runServeCommand(options, token) {
  const exitCode = await serve({
    token,
    config: await loadConfig(options.configPath),
    dryRunOverride: options.dryRun,
    executionEnabledOverride: options.executionEnabled
  });
  // Nothing may keep a stopped service alive; on Windows a pipe is written asynchronously.
  await new Promise((resolve) => {
    process.stdout.write("", resolve);
  });
  process.exit(exitCode);
}

async function main() {
  // Before anything else is started: what it starts has no use for the admin key, and only the
  // bridge has one for the credentials.
  const token = takeAdminToken();
  takeBridgeCredentials();
  const options = parseArguments(process.argv.slice(2));
  if (options.help) {
    console.log(renderHelp());
    return;
  }
  if (options.version) {
    console.log(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version);
    return;
  }

  if (options.command === "audit") {
    const config = await loadConfig(options.configPath);
    const workspaceRoot = await resolveWorkspaceRootForChecks(config, process.cwd());
    const result = await scanWorkspace(workspaceRoot, {
      ...config.verification?.sensitiveScan,
      enabled: true
    });
    console.log(renderScanReport(result));
    if (result.issues.length > 0) {
      process.exitCode = 1;
    }
    return;
  }

  if (options.command === "review") {
    const config = await loadConfig(options.configPath);
    const workspaceRoot = await resolveWorkspaceRootForChecks(config, process.cwd());
    const result = await runPublishReadinessReview(workspaceRoot, config.verification?.sensitiveScan);
    console.log(renderPublishReadinessReport(result));
    if (result.status !== "passed") {
      process.exitCode = 1;
    }
    return;
  }

  if (options.command === "doctor") {
    const result = await runDoctor(await loadConfig(options.configPath), { probe: options.probe });
    console.log(hideBridgeCredentials(options.json ? JSON.stringify(result, null, 2) : renderDoctorReport(result)));
    if (result.status !== "passed") {
      process.exitCode = 1;
    }
    return;
  }

  if (options.command === "questions") {
    const config = await loadConfig(options.configPath);
    if (!config.interaction?.enabled) {
      console.log("Interaction loop disabled by configuration.");
      return;
    }

    const store = new InteractionStore(config.interaction.storeFile);
    const pending = (await store.list()).filter((record) => record.status === "awaiting_response");
    if (pending.length === 0) {
      console.log("No pending interaction questions.");
      return;
    }

    const lines = [
      "Pending Interaction Questions",
      `Count: ${pending.length}`
    ];

    for (const record of pending) {
      lines.push(`- ${record.ticketKey} [${record.phase}] ${record.id}`);
      lines.push(`  destinations: ${record.destinations.join(", ") || "n/a"}`);
      lines.push(`  question: ${record.question}`);
    }

    console.log(lines.join("\n"));
    return;
  }

  if (options.command === "monitor") {
    const config = await loadConfig(options.configPath);
    const snapshot = await collectMonitoringSnapshot(config.logging?.file?.rootDir, {
      limit: options.limit
    });
    console.log(renderMonitoringSnapshot(snapshot));
    if (snapshot.aggregates.errorRuns > 0) {
      process.exitCode = 1;
    }
    return;
  }

  if (options.command === "cycle") {
    await runCycleCommand(options);
    return;
  }

  if (options.command === "serve") {
    await runServeCommand(options, token);
    return;
  }

  if (options.command === "schedule-run") {
    const config = await loadConfig(options.configPath);
    if (!config.scheduling?.enabled) {
      throw new Error("Scheduling profiles are disabled by configuration");
    }

    const profile = resolveScheduleProfile(config.scheduling, options.profile);
    const runScheduledProfile = async (abortSignal) => {
      const modeOverride =
        profile.command === "triage"
          ? "triage-only"
          : profile.command === "execute"
            ? "triage-and-execution"
            : undefined;
      const summary = await runHarness({
        configPath: options.configPath,
        modeOverride,
        dryRunOverride: profile.dryRun,
        executionEnabledOverride: profile.executionEnabled,
        abortSignal
      });
      console.log(
        renderSummary({
          ...summary,
          report:
            profile.report ?? (profile.command === "execute" ? "execution" : "default")
        })
      );
    };

    if (options.ignoreLock) {
      await runUntilStopped(runScheduledProfile);
      return;
    }

    await withRunLock(config.scheduling.lockFile, () => runUntilStopped(runScheduledProfile));
    return;
  }

  const modeOverride =
    options.command === "triage"
      ? "triage-only"
      : options.command === "execute"
        ? "triage-and-execution"
        : undefined;
  const runDirect = async (abortSignal) => {
    const summary = await runHarness({
      configPath: options.configPath,
      modeOverride,
      dryRunOverride: options.dryRun,
      executionEnabledOverride: options.executionEnabled,
      abortSignal
    });

    const effectiveReport =
      options.report ?? (options.command === "execute" ? "execution" : "default");

    console.log(renderSummary({ ...summary, report: effectiveReport }));
  };

  const config = await loadConfig(options.configPath);
  if (options.ignoreLock) {
    await runUntilStopped(runDirect);
    return;
  }

  await withRunLock(config.scheduling.lockFile, () => runUntilStopped(runDirect));
}

/** One line for what a person can put right; the stack only for a defect of Exodia. */
function describeFailure(error) {
  const isDefect = [TypeError, ReferenceError, RangeError, SyntaxError].some((type) => error instanceof type);
  return isDefect ? error.stack : `${error?.message || error}`.replace(/\s*\r?\n\s*/g, " ");
}

main().catch((error) => {
  console.error(hideBridgeCredentials(describeFailure(error)));
  process.exitCode = error instanceof UsageError ? 2 : 1;
});
