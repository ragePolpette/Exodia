#!/usr/bin/env node
// In the container of Exodia this file is called `npm`, `npx` or `dotnet`. It runs nothing itself: it
// asks the container for checks, which has no network and no credentials, to run the command there,
// and hands back its output and its exit code. Only the arguments and the folder are sent.
// Under its own name the first argument is the program: check.js node --version
import net from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";

const socketPath = process.env.EXODIA_CHECKS_SOCKET || "/run/checks/checks.sock";
const waitMs = Number(process.env.EXODIA_CHECKS_WAIT_MS || 20000);
const unavailable = 125;

const invokedAs = path.basename(process.argv[1]);
const command = invokedAs === "check.js" ? process.argv.slice(2) : [invokedAs, ...process.argv.slice(2)];
const deadline = Date.now() + waitMs;

function fail(message) {
  console.error(`exodia check: ${message}`);
  process.exitCode = unavailable;
}

function start() {
  const socket = net.connect(socketPath);
  let exitCode = null;
  socket.on("connect", () => socket.write(`${JSON.stringify({ command, cwd: process.cwd() })}\n`));
  const lines = createInterface({ input: socket });
  // It repeats the errors of the socket, which are handled below.
  lines.on("error", () => {});
  lines.on("line", (line) => {
    const frame = JSON.parse(line);
    if (frame.stdout) {
      process.stdout.write(Buffer.from(frame.stdout, "base64"));
    }
    if (frame.stderr) {
      process.stderr.write(Buffer.from(frame.stderr, "base64"));
    }
    exitCode = frame.exitCode ?? exitCode;
  });
  lines.on("close", () => {
    if (exitCode !== null) {
      process.exitCode = exitCode;
    } else if (!process.exitCode) {
      fail("the container for checks ended before the command did");
    }
  });
  socket.on("error", (error) => {
    // It may still be starting, or starting again.
    if (["ENOENT", "ECONNREFUSED"].includes(error.code) && Date.now() < deadline) {
      lines.removeAllListeners("close");
      setTimeout(start, 250);
      return;
    }
    fail(`the container for checks cannot be reached (${error.code ?? error.message})`);
  });
}

if (command.length === 0) {
  fail("no command given");
} else {
  start();
}
