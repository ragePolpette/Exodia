import { spawn } from "node:child_process";
import { terminateProcessTree } from "./runtime-process-policy.js";

const defaultKillGraceMs = 5000;

/**
 * Runs one CLI process and resolves once it has really exited, also after a timeout: the caller
 * may reset the worktree next, so no child may still be writing to it.
 */
export function runClaudeCodeProcess({
  launcher,
  args = [],
  cwd,
  env,
  input = "",
  timeoutMs = 0,
  killGraceMs = defaultKillGraceMs
}) {
  return new Promise((resolve) => {
    const child = spawn(launcher.command, [...launcher.prefixArgs, ...args], {
      cwd,
      env,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"]
    });
    const stdout = [];
    const stderr = [];
    let timedOut = false;
    let settled = false;
    let timeoutHandle = null;
    let killHandle = null;

    const settle = (outcome) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeoutHandle);
      clearTimeout(killHandle);
      resolve({
        exitCode: null,
        spawnError: null,
        ...outcome,
        timedOut,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8")
      });
    };

    child.stdout.on("data", (chunk) => stdout.push(chunk));
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    child.on("error", (error) => settle({ spawnError: error }));
    child.on("close", (exitCode) => settle({ exitCode }));
    // The process may exit before reading its input; its exit code tells the story.
    child.stdin.on("error", () => {});

    if (timeoutMs > 0) {
      timeoutHandle = setTimeout(() => {
        timedOut = true;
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
      }, timeoutMs);
    }

    child.stdin.end(input);
  });
}
