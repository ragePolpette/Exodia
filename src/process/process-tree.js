import { spawn, spawnSync } from "node:child_process";

const forceAfterMs = 1000;
const pollIntervalMs = 50;
const pendingTerminations = new Set();

function readProcessTable() {
  const { stdout } = spawnSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8", timeout: 5000 });
  return `${stdout ?? ""}`
    .split("\n")
    .map((line) => line.trim().split(/\s+/).map(Number))
    .filter(([pid, parentPid]) => pid > 0 && parentPid >= 0);
}

function listDescendants(rootPid, processTable) {
  const descendants = [];
  const queue = [rootPid];
  while (queue.length > 0) {
    const parent = queue.shift();
    for (const [pid, parentPid] of processTable) {
      if (parentPid === parent && pid !== rootPid && !descendants.includes(pid)) {
        descendants.push(pid);
        queue.push(pid);
      }
    }
  }
  return descendants;
}

// Returns the processes that were still there to receive the signal.
function signalAll(pids, signal) {
  return pids.filter((pid) => {
    try {
      process.kill(pid, signal);
      return true;
    } catch {
      return false;
    }
  });
}

async function endDescendants(pids) {
  let alive = signalAll(pids, "SIGTERM");
  const deadline = Date.now() + forceAfterMs;
  while (alive.length > 0 && Date.now() < deadline) {
    await new Promise((resolve) => {
      setTimeout(resolve, pollIntervalMs);
    });
    alive = signalAll(alive, 0);
  }
  signalAll(alive, "SIGKILL");
}

function track(termination) {
  const tracked = termination.finally(() => pendingTerminations.delete(tracked));
  pendingTerminations.add(tracked);
}

/** Ends a child and everything it started, so that a stopped agent leaves no test run or shell behind. */
export function terminateProcessTree(child, { platform = process.platform, spawnProcess = spawn } = {}) {
  if (platform === "win32" && child?.pid) {
    const killer = spawnProcess("taskkill", ["/pid", `${child.pid}`, "/t", "/f"], {
      windowsHide: true,
      stdio: "ignore"
    });
    track(
      new Promise((resolve) => {
        killer.on("error", () => resolve());
        killer.on("close", () => resolve());
      })
    );
    return;
  }

  // Read before the child ends: its children are then adopted by init and can no longer be found.
  const descendants = child?.pid ? listDescendants(child.pid, readProcessTable()) : [];
  child?.kill();
  if (descendants.length > 0) {
    track(endDescendants(descendants));
  }
}

/**
 * Closes a local server and everything it started. `close` asks it to end; what is still there after
 * `graceMs` is ended. A launcher such as npx may leave the real server running behind it.
 */
export async function closeProcessTree(pid, close, { graceMs = 1000, platform = process.platform } = {}) {
  if (platform === "win32") {
    // Only while the launcher lives does Windows know what it started.
    terminateProcessTree({ pid });
    await waitForTerminations();
    await close();
    return;
  }

  // Read before the launcher ends, for the same reason as above.
  const pids = [pid, ...listDescendants(pid, readProcessTable())];
  const closing = close();
  const deadline = Date.now() + graceMs;
  let alive = pids;
  while (alive.length > 0 && Date.now() < deadline) {
    await new Promise((resolve) => {
      setTimeout(resolve, pollIntervalMs);
    });
    alive = signalAll(alive, 0);
  }
  await endDescendants(alive);
  await closing;
}

/** Resolves when every process ended by terminateProcessTree() is gone. */
export async function waitForTerminations() {
  await Promise.all(pendingTerminations);
}
