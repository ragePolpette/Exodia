import os from "node:os";

const clockToleranceMs = 5000;

/** Identity written next to anything a run holds, so a later run can tell whether the holder still exists. */
export function describeCurrentProcess() {
  return { pid: process.pid, host: os.hostname(), acquiredAt: new Date().toISOString() };
}

/**
 * True only when the holder is certainly gone. Records without a host, or from another host, are
 * never considered gone. A machine restart also settles it, because the pid may have been reused.
 */
export function isHolderGone(holder, { host = os.hostname(), uptimeSeconds = os.uptime(), kill = process.kill } = {}) {
  if (!holder?.host || holder.host !== host || !Number.isInteger(holder.pid) || holder.pid <= 0) {
    return false;
  }

  const acquiredAt = Date.parse(holder.acquiredAt ?? "");
  if (Number.isFinite(acquiredAt) && acquiredAt + clockToleranceMs < Date.now() - uptimeSeconds * 1000) {
    return true;
  }

  try {
    kill(holder.pid, 0);
    return false;
  } catch (error) {
    // EPERM means the process exists but belongs to someone else.
    return error?.code === "ESRCH";
  }
}
