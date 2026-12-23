#!/usr/bin/env node
// Runs in the container for checks: no network, no credentials, nothing of Exodia. For every command
// it takes a fresh copy of the worktree, which is mounted read-only, runs the command in the copy and
// sends back output and exit code. It does not judge the command: the container is the limit.
import { spawn } from "node:child_process";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { cp, rm } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const timedOutCode = 124;
const notStartedCode = 126;

/** Ends the command and what it started; what left the process group is only found by the other one. */
export function endGroup(pid) {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // It has ended already.
  }
}

/** Ends every other process of this user in the container. Outside a container that would be yours. */
function endEverythingElse() {
  try {
    process.kill(-1, "SIGKILL");
  } catch {
    // There was nothing left.
  }
}

async function empty(directory) {
  await Promise.all(readdirSync(directory).map((name) => rm(path.join(directory, name), { recursive: true, force: true })));
}

// The history is not needed to test the code, and .git/config sometimes contains a password.
const copied = (source) => path.basename(source) !== ".git";

export function createChecksServer({ source, work, temporary = [], timeoutMs, end = endGroup, onBroken = () => {}, log = () => {} }) {
  let last = Promise.resolve();

  async function run({ command, cwd }, socket) {
    const send = (frame) => socket.writable && socket.write(`${JSON.stringify(frame)}\n`);
    const refuse = (message, exitCode = notStartedCode) => {
      log({ command, exitCode, message });
      send({ stderr: Buffer.from(`exodia check: ${message}\n`).toString("base64") });
      socket.end(`${JSON.stringify({ exitCode })}\n`);
    };

    const relative = path.relative(work, path.resolve(work, `${cwd ?? ""}`));
    if (!Array.isArray(command) || !command[0] || relative.startsWith("..") || path.isAbsolute(relative)) {
      refuse(`not a command in ${work}`);
      return;
    }
    try {
      for (const directory of [work, ...temporary]) {
        await empty(directory);
      }
    } catch (error) {
      // An earlier command left something behind that cannot be removed. A new container has none of it.
      refuse(`the last command left something that cannot be removed (${error.code})`);
      onBroken(error);
      return;
    }
    try {
      await cp(source, work, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true, filter: copied });
    } catch (error) {
      refuse(`the worktree cannot be copied (${error.code}); is there enough room in ${work}?`);
      return;
    }
    if (socket.destroyed) {
      return;
    }

    await new Promise((resolve) => {
      const child = spawn(`${command[0]}`, command.slice(1).map(String), {
        cwd: path.join(work, relative),
        detached: true,
        stdio: ["ignore", "pipe", "pipe"]
      });
      let timedOut = false;
      const stop = () => child.pid && end(child.pid);
      const timer = setTimeout(() => {
        timedOut = true;
        stop();
      }, timeoutMs);
      for (const name of ["stdout", "stderr"]) {
        child[name].on("data", (chunk) => {
          if (send({ [name]: chunk.toString("base64") }) === false) {
            child[name].pause();
            socket.once("drain", () => child[name].resume());
          }
        });
      }
      // Exodia gave up, or its own time limit has passed.
      socket.once("close", stop);
      // What the command leaves running may hold its output open: it ends with the command.
      child.on("exit", stop);
      let startError = null;
      child.on("error", (error) => {
        startError = error;
      });
      // Also comes after a failed start.
      child.on("close", (code) => {
        clearTimeout(timer);
        if (startError) {
          refuse(`${command[0]} cannot be started here (${startError.code})`);
        } else if (timedOut) {
          refuse(`stopped after ${timeoutMs / 1000} seconds`, timedOutCode);
        } else {
          log({ command, exitCode: code ?? 1 });
          socket.end(`${JSON.stringify({ exitCode: code ?? 1 })}\n`);
        }
        resolve();
      });
    });
  }

  return net.createServer((socket) => {
    socket.on("error", () => socket.destroy());
    const lines = createInterface({ input: socket });
    lines.on("error", () => {});
    lines.once("line", (line) => {
      // One at a time: at the end of a command every other process is ended.
      last = last
        .then(() => run(JSON.parse(line), socket))
        .catch((error) => {
          console.error(error.message);
          socket.destroy();
        });
    });
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!["/.dockerenv", "/run/.containerenv"].some((file) => existsSync(file))) {
    throw new Error("checks-server.js ends every process of its user: start it only in its own container");
  }
  const socketPath = "/run/checks/checks.sock";
  rmSync(socketPath, { force: true });
  createChecksServer({
    source: "/source",
    work: "/work",
    temporary: ["/tmp"],
    timeoutMs: Number(process.env.CHECK_TIMEOUT_SECONDS || 900) * 1000,
    end: endEverythingElse,
    onBroken: () => process.exit(1),
    log: (entry) => console.log(JSON.stringify({ ts: new Date().toISOString(), ...entry }))
  }).listen(socketPath, () => console.log("ready"));
}
