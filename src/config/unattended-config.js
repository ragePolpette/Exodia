import path from "node:path";
import { normalizeAllowedResponders } from "../interaction/interaction-contracts.js";

const loopbackHosts = new Map([
  ["127.0.0.1", "127.0.0.1"],
  ["localhost", "127.0.0.1"],
  ["::1", "::1"],
  ["[::1]", "::1"]
]);

function wholeNumber(value, name, { fallback, min, max = Number.MAX_SAFE_INTEGER }) {
  if (value === undefined || value === null || value === "") {
    return fallback;
  }

  const numeric = Number(value);
  if (!Number.isInteger(numeric) || numeric < min || numeric > max) {
    throw new Error(`${name} must be a whole number between ${min} and ${max}`);
  }
  return numeric;
}

/** Returns the address to bind. Anything that is not this machine is refused: there is no TLS and one shared key. */
export function resolveLoopbackHost(host) {
  const address = loopbackHosts.get(`${host ?? ""}`.trim().toLowerCase());
  if (!address) {
    throw new Error(`unattended.http.host must be a loopback address (127.0.0.1, ::1 or localhost), not "${host}"`);
  }
  return address;
}

export function normalizeFollowUpConfig(config = {}, { allowedResponders = [] } = {}) {
  return {
    enabled: config.enabled !== false,
    allowedReviewers: normalizeAllowedResponders(config.allowedReviewers ?? allowedResponders),
    maxRoundsPerPullRequest: wholeNumber(config.maxRoundsPerPullRequest, "followUp.maxRoundsPerPullRequest", {
      fallback: 3,
      min: 1,
      max: 20
    })
  };
}

export function normalizeUnattendedConfig(config = {}, { configDirectory = process.cwd() } = {}) {
  const stateDirectory = path.resolve(configDirectory, `${config.stateDirectory ?? ""}`.trim() || "./data/unattended");

  return {
    intervalMinutes: wholeNumber(config.intervalMinutes, "unattended.intervalMinutes", {
      fallback: 15,
      min: 1,
      max: 1440
    }),
    maxOpenPullRequests: wholeNumber(config.maxOpenPullRequests, "unattended.maxOpenPullRequests", {
      fallback: 3,
      min: 1
    }),
    maxTicketsPerCycle: wholeNumber(config.maxTicketsPerCycle, "unattended.maxTicketsPerCycle", { fallback: 1, min: 1 }),
    maxAttemptsPerTicket: wholeNumber(config.maxAttemptsPerTicket, "unattended.maxAttemptsPerTicket", {
      fallback: 3,
      min: 1
    }),
    shutdownTimeoutMs: wholeNumber(config.shutdownTimeoutMs, "unattended.shutdownTimeoutMs", {
      fallback: 20000,
      min: 1000,
      max: 600000
    }),
    stateDirectory,
    workItemsFile: path.join(stateDirectory, "work-items.json"),
    cyclesFile: path.join(stateDirectory, "cycles.json"),
    publicationsFile: path.join(stateDirectory, "publications.json"),
    stopNoticesFile: path.join(stateDirectory, "stop-notices.json"),
    activeWorkFile: path.join(stateDirectory, "active-work.json"),
    activeProcessesFile: path.join(stateDirectory, "active-processes.json"),
    pauseFile: path.join(stateDirectory, "paused"),
    http: {
      host: resolveLoopbackHost(config.http?.host ?? "127.0.0.1"),
      port: wholeNumber(config.http?.port, "unattended.http.port", { fallback: 8786, min: 0, max: 65535 })
    }
  };
}
