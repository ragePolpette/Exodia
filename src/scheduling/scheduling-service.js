import { describeSuggestion } from "../config/suggest-name.js";

export { withRunLock } from "./run-lock.js";

const supportedScheduledCommands = new Set(["run", "triage", "execute"]);

function ensureObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

export function normalizeSchedulingConfig(config = {}) {
  const profiles = ensureObject(config.profiles);
  return {
    enabled: config.enabled ?? true,
    lockFile: config.lockFile ?? "./data/run.lock",
    profiles
  };
}

export function resolveScheduleProfile(schedulingConfig = {}, profileName = "") {
  const normalizedName = `${profileName ?? ""}`.trim();
  if (!normalizedName) {
    throw new Error("Scheduled run requires a profile name");
  }

  const profile = schedulingConfig.profiles?.[normalizedName];
  if (!profile) {
    throw new Error(
      `Unknown scheduling profile: ${normalizedName}${describeSuggestion(normalizedName, Object.keys(schedulingConfig.profiles ?? {}))}`
    );
  }

  const command = `${profile.command ?? "run"}`.trim();
  if (!supportedScheduledCommands.has(command)) {
    throw new Error(`Unsupported scheduling command: ${command}`);
  }

  return {
    name: normalizedName,
    command,
    dryRun: profile.dryRun,
    executionEnabled: profile.executionEnabled,
    report: profile.report
  };
}
