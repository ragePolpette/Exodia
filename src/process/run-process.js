import { spawn } from "node:child_process";
import { terminateProcessTree, waitForTerminations } from "./process-tree.js";

const defaultKillGraceMs = 5000;

/**
 * Runs one process and resolves once it has really exited, also after a timeout, an abort or too
 * much output: the caller may then reset the worktree without racing against a process that is
 * still writing to it.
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
    const child = spawn(command, args, { cwd, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    childRegistry?.track(child);
    const stdout = [];
    const stderr = [];
    let outputBytes = 0;
    let outputLimitExceeded = false;
    let timedOut = false;
    let settled = false;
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
