import { spawnSync } from "node:child_process";
import os from "node:os";

const clockToleranceMs = 5000;
const lookupTimeoutMs = 5000;

/** Identity written next to anything a run holds, so a later run can tell whether the holder still exists. */
export function describeCurrentProcess() {
  return { pid: process.pid, host: os.hostname(), acquiredAt: new Date().toISOString() };
}

/** Written by a process with this pid on this machine: this very process, or a dead one before a restart. */
export function isOwnRecord(holder) {
  return holder?.pid === process.pid && holder.host === os.hostname();
}

/** When the process with this pid started, in milliseconds, or NaN when that cannot be told. */
export function readProcessStartTime(pid, { platform = process.platform, run = spawnSync } = {}) {
  if (pid === process.pid) {
    return Date.now() - process.uptime() * 1000;
  }
  const [command, args] =
    platform === "win32"
      ? [
          "powershell.exe",
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            `[DateTimeOffset]::new((Get-Process -Id ${Number(pid)}).StartTime).ToUnixTimeMilliseconds()`
          ]
        ]
      : ["ps", ["-o", "lstart=", "-p", `${Number(pid)}`]];
  const { status, stdout } = run(command, args, {
    encoding: "utf8",
    timeout: lookupTimeoutMs,
    windowsHide: true,
    env: { ...process.env, LC_ALL: "C" }
  });
  const text = `${stdout ?? ""}`.trim();
  if (status !== 0 || !text) {
    return NaN;
  }
  return platform === "win32" ? Number(text) : Date.parse(text);
}

/**
 * True only when the holder is certainly gone. Records without a host, or from another host, are
 * never considered gone. When the pid is in use, it is by someone else if the machine or that
 * process started after the record was written: pids are reused, above all in containers.
 */
export function isHolderGone(
  holder,
  { host = os.hostname(), uptimeSeconds = os.uptime(), kill = process.kill, readStart = readProcessStartTime } = {}
) {
  if (!holder?.host || holder.host !== host || !Number.isInteger(holder.pid) || holder.pid <= 0) {
    return false;
  }

  const acquiredAt = Date.parse(holder.acquiredAt ?? "");
  if (Number.isFinite(acquiredAt) && acquiredAt + clockToleranceMs < Date.now() - uptimeSeconds * 1000) {
    return true;
  }

  try {
    kill(holder.pid, 0);
  } catch (error) {
    // EPERM means the process exists but belongs to someone else.
    if (error?.code !== "EPERM") {
      return error?.code === "ESRCH";
    }
  }
  return acquiredAt + clockToleranceMs < readStart(holder.pid);
}
