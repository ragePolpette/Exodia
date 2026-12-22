import { spawn, spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";

const forceAfterMs = 1000;
const pollIntervalMs = 50;
const windowsLookupTimeoutMs = 15000;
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

// The processes whose parents lead back to a program that has ended already. Windows keeps the pid
// of a dead parent, and the start time tells them from children of an earlier owner of that pid.
function buildWindowsLeftoverScript(pid, startedAt) {
  return [
    `$since = [DateTimeOffset]::FromUnixTimeMilliseconds(${Number(startedAt)}).LocalDateTime`,
    "$all = Get-CimInstance Win32_Process | Where-Object { $_.CreationDate -ge $since }",
    `$queue = @(${Number(pid)}); $found = @()`,
    "while ($queue.Count) { $next = @($all | Where-Object { $queue -contains $_.ParentProcessId -and $found -notcontains $_.ProcessId } | ForEach-Object { $_.ProcessId }); $found += $next; $queue = $next }",
    "$found | ForEach-Object { Stop-Process -Id $_ -Force -ErrorAction SilentlyContinue }"
  ].join("; ");
}

function signalGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    return false;
  }
}

/**
 * On Linux, the processes that inherited `marker` ("NAME=value") in their environment. It also
 * finds those that moved to a session of their own, as the shells of an agent do.
 */
function listMarkedProcesses(marker) {
  return readdirSync("/proc")
    .map(Number)
    .filter((pid) => {
      try {
        return pid > 0 && pid !== process.pid && readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes(marker);
      } catch {
        // Ended in the meantime, or a process of somebody else.
        return false;
      }
    });
}

/**
 * Ends what a finished program left running: a development server, a watcher. The program was
 * started `detached`, so on POSIX its process group is the program and what it started, except
 * for what left the group on purpose: that is found by `marker`, which works on Linux only.
 */
export async function endProcessGroup(
  pid,
  startedAt,
  { platform = process.platform, run = spawn, marker = "" } = {}
) {
  if (platform === "win32") {
    const killer = run(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", buildWindowsLeftoverScript(pid, startedAt)],
      { windowsHide: true, stdio: "ignore", timeout: windowsLookupTimeoutMs }
    );
    await new Promise((resolve) => {
      killer.on("error", resolve);
      killer.on("close", resolve);
    });
    return;
  }

  if (platform === "linux" && marker) {
    await endDescendants(listMarkedProcesses(marker));
  }
  let alive = signalGroup(pid, "SIGTERM");
  const deadline = Date.now() + forceAfterMs;
  while (alive && Date.now() < deadline) {
    await new Promise((resolve) => {
      setTimeout(resolve, pollIntervalMs);
    });
    alive = signalGroup(pid, 0);
  }
  if (alive) {
    signalGroup(pid, "SIGKILL");
  }
}

/** Resolves when every process ended by terminateProcessTree() is gone. */
export async function waitForTerminations() {
  await Promise.all(pendingTerminations);
}
