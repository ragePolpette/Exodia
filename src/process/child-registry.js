import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describeCurrentProcess, isHolderGone } from "../scheduling/process-liveness.js";
import { terminateProcessTree, waitForTerminations } from "./process-tree.js";

const lookupTimeoutMs = 5000;

/** When a process started, as text. Together with the pid it names one process, even if the pid is reused. */
export function readProcessStart(pid, { platform = process.platform, run = spawnSync } = {}) {
  const [command, args] =
    platform === "win32"
      ? ["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `(Get-Process -Id ${Number(pid)}).StartTime.Ticks`]]
      : ["ps", ["-o", "lstart=", "-p", `${Number(pid)}`]];
  const { status, stdout } = run(command, args, { encoding: "utf8", timeout: lookupTimeoutMs, windowsHide: true });
  return status === 0 ? `${stdout ?? ""}`.trim() : "";
}

/**
 * The agent and test processes at work, kept on disk. When Exodia itself is killed they live on
 * and keep writing to the worktree, so the next run has to end them before it touches anything.
 */
export class ChildRegistry {
  constructor(file, { readStart = readProcessStart } = {}) {
    this.file = file;
    this.readStart = readStart;
    this.children = new Map();
  }

  track(child) {
    if (!child?.pid) {
      return;
    }
    this.children.set(child.pid, this.readStart(child.pid));
    this.save();
    child.once("exit", () => {
      this.children.delete(child.pid);
      this.save();
    });
  }

  save() {
    if (this.children.size === 0) {
      rmSync(this.file, { force: true });
      return;
    }
    mkdirSync(path.dirname(this.file), { recursive: true });
    const children = [...this.children].map(([pid, start]) => ({ pid, start }));
    writeFileSync(this.file, JSON.stringify({ owner: describeCurrentProcess(), children }));
  }

  /** Ends what a killed run left behind, never the processes of a run that is still alive. */
  async endLeftovers() {
    let entry;
    try {
      entry = JSON.parse(readFileSync(this.file, "utf8"));
    } catch {
      return 0;
    }
    if (!isHolderGone(entry.owner)) {
      return 0;
    }

    const leftovers = entry.children.filter(({ pid, start }) => start && this.readStart(pid) === start);
    for (const { pid } of leftovers) {
      terminateProcessTree({
        pid,
        kill() {
          try {
            // Nobody is left to use the result, so there is no reason to ask politely.
            process.kill(pid, "SIGKILL");
          } catch {
            // It ended in the meantime.
          }
        }
      });
    }
    await waitForTerminations();
    rmSync(this.file, { force: true });
    return leftovers.length;
  }
}
