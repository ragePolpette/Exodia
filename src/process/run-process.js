import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { endProcessGroup, terminateProcessTree, waitForTerminations } from "./process-tree.js";

const defaultKillGraceMs = 5000;
const outputGraceMs = 1000;
const killGroupTimeoutMs = 5000;
const callVariable = "EXODIA_CALL_ID";
const running = new Set();

/**
 * Runs one process and resolves once it has really exited, also after a timeout, an abort or too
 * much output: the caller may then reset the worktree without racing against a process that is
 * still writing to it. For the same reason nothing the process started outlives the call.
 */
export function runProcess({
  command,
  args = [],
  cwd,
  env,
  input = "",
  timeoutMs = 0,
  maxOutputBytes = Infinity,
  signal = null,
  childRegistry = null,
  killGraceMs = defaultKillGraceMs
}) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const callId = randomUUID();
    const child = spawn(command, args, {
      cwd,
      env: { ...(env ?? process.env), [callVariable]: callId },
      windowsHide: true,
      // Its own process group, so that everything it starts can be found again at the end.
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"]
    });
    childRegistry?.track(child);
    running.add(child);
    const stdout = [];
    const stderr = [];
    let outputBytes = 0;
    let outputLimitExceeded = false;
    let timedOut = false;
    let settled = false;
    let groupEnded = null;
    let timeoutHandle = null;
    let killHandle = null;

    const settle = async (outcome) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeoutHandle);
      clearTimeout(killHandle);
      signal?.removeEventListener("abort", stop);
      if (killHandle) {
        await waitForTerminations();
      }
      await endGroup();
      running.delete(child);
      resolve({
        exitCode: null,
        spawnError: null,
        ...outcome,
        timedOut,
        outputLimitExceeded,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8")
      });
    };

    function endGroup() {
      groupEnded ??= child.pid ? endProcessGroup(child.pid, startedAt, { marker: `${callVariable}=${callId}` }) : Promise.resolve();
      return groupEnded;
    }

    function stop() {
      if (killHandle || settled) {
        return;
      }
      terminateProcessTree(child);
      killHandle = setTimeout(() => {
        // Grandchildren may keep the pipes open, so "close" is no longer a reliable signal here.
        if (child.exitCode !== null || child.signalCode !== null) {
          settle({});
          return;
        }
        child.once("exit", () => settle({}));
        child.kill("SIGKILL");
      }, killGraceMs);
    }

    const collect = (chunks) => (chunk) => {
      outputBytes += chunk.length;
      if (outputBytes > maxOutputBytes) {
        outputLimitExceeded = true;
        stop();
        return;
      }
      chunks.push(chunk);
    };

    child.stdout.on("data", collect(stdout));
    child.stderr.on("data", collect(stderr));
    child.on("error", (error) => settle({ spawnError: error }));
    // A process left in the background may hold the output open, and "close" would never come.
    child.on("exit", () => setTimeout(endGroup, outputGraceMs).unref());
    child.on("close", (exitCode) => settle({ exitCode }));
    // The process may exit before reading its input; its exit code tells the story.
    child.stdin.on("error", () => {});

    if (timeoutMs > 0) {
      timeoutHandle = setTimeout(() => {
        timedOut = true;
        stop();
      }, timeoutMs);
    }
    if (signal?.aborted) {
      stop();
    } else {
      signal?.addEventListener("abort", stop, { once: true });
    }

    child.stdin.end(input);
  });
}

/** Last resort for a forced exit, which does not wait for anything: no agent goes on without Exodia. */
export function killRunningProcessesSync() {
  for (const { pid } of [...running].filter((child) => child.pid)) {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/pid", `${pid}`, "/t", "/f"], { windowsHide: true, stdio: "ignore", timeout: killGroupTimeoutMs });
      continue;
    }
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // It ended in the meantime.
    }
  }
}
