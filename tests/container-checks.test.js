import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createChecksServer } from "../deploy/container/checks-server.js";

const client = path.resolve(import.meta.dirname, "..", "deploy", "container", "check.js");
// The two run in Linux containers; the socket is a file.
const options = { skip: process.platform === "win32", timeout: 60000 };

async function start(t, { timeoutMs = 20000 } = {}) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "exodia-checks-")));
  const [source, work, temporary, names] = ["source", "work", "temporary", "names"].map((name) => path.join(root, name));
  for (const directory of [path.join(source, "src"), path.join(source, ".git"), work, temporary, names]) {
    await mkdir(directory, { recursive: true });
  }
  await writeFile(path.join(source, "src", "index.js"), "original\n");
  await writeFile(path.join(source, ".git", "config"), "password\n");
  const entries = [];
  const socketPath = path.join(root, "s.sock");
  const server = createChecksServer({ source, work, temporary: [temporary], timeoutMs, log: (entry) => entries.push(entry) });
  server.listen(socketPath);
  await once(server, "listening");
  t.after(async () => {
    server.close();
    await rm(root, { recursive: true, force: true });
  });

  const launch = (args, { as = client, cwd = work, env = {} } = {}) => {
    const child = spawn(process.execPath, [as, ...args], {
      cwd,
      env: { PATH: process.env.PATH, EXODIA_CHECKS_SOCKET: socketPath, EXODIA_CHECKS_WAIT_MS: "300", ...env }
    });
    const output = { stdout: "", stderr: "" };
    child.stdout.on("data", (chunk) => (output.stdout += chunk));
    child.stderr.on("data", (chunk) => (output.stderr += chunk));
    return { child, output, done: once(child, "close").then(([exitCode]) => ({ ...output, exitCode })) };
  };
  const run = (args, settings) => launch(args, settings).done;
  const node = (script, settings) => run([process.execPath, "-e", script], settings);
  return { root, source, work, temporary, names, server, entries, launch, run, node };
}

async function waitFor(condition, message) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await condition()) {
      return;
    }
    await delay(100);
  }
  assert.fail(message);
}

const isAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("output, error output and exit code of a check come back unchanged", options, async (t) => {
  const { node, work, entries } = await start(t);
  const result = await node("console.log(process.cwd()); console.error('àé'); process.exit(7)", { cwd: work });
  assert.deepEqual(result, { stdout: `${work}\n`, stderr: "àé\n", exitCode: 7 });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].exitCode, 7);
});

test("a large output arrives complete", options, async (t) => {
  const { node } = await start(t);
  const { stdout } = await node("process.stdout.write('x'.repeat(5_000_000))");
  assert.equal(stdout.length, 5_000_000);
});

test("the name it is called by is the program that runs", options, async (t) => {
  const { run, names } = await start(t);
  const alias = path.join(names, "node");
  await symlink(client, alias);
  assert.equal((await run(["-p", "'one two'"], { as: alias })).stdout, "one two\n");
});

test("a check works on a copy: the worktree does not change, and the next check starts clean", options, async (t) => {
  const { node, source, temporary } = await start(t);
  const change = `const fs = require("fs");
    fs.writeFileSync("src/index.js", "changed"); fs.writeFileSync("new.txt", ""); fs.writeFileSync(${JSON.stringify(temporary)} + "/left", "");`;
  assert.equal((await node(change)).exitCode, 0);
  assert.equal(await readFile(path.join(source, "src", "index.js"), "utf8"), "original\n");
  assert.equal(existsSync(path.join(source, "new.txt")), false);

  const look = `const fs = require("fs"); console.log(fs.readFileSync("src/index.js", "utf8").trim(), fs.existsSync("new.txt"), fs.readdirSync(${JSON.stringify(temporary)}).length)`;
  assert.equal((await node(look)).stdout, "original false 0\n");
});

test("git's own folder is not copied", options, async (t) => {
  const { node } = await start(t);
  assert.equal((await node("console.log(require('fs').existsSync('.git'))")).stdout, "false\n");
});

test("no variable of the caller reaches the check", options, async (t) => {
  const { node } = await start(t);
  const { stdout } = await node("console.log(JSON.stringify(process.env))", { env: { ATLASSIAN_API_TOKEN: "do-not-forward" } });
  assert.doesNotMatch(stdout, /ATLASSIAN_API_TOKEN|do-not-forward/);
});

test("a check outside the worktree is refused", options, async (t) => {
  const { node, root } = await start(t);
  const result = await node("console.log('ran')", { cwd: root });
  assert.equal(result.exitCode, 126);
  assert.equal(result.stdout, "");
});

test("a program that does not exist is an error, not a passed check", options, async (t) => {
  const { run } = await start(t);
  const result = await run(["no-such-program"]);
  assert.equal(result.exitCode, 126);
  assert.match(result.stderr, /no-such-program cannot be started/);
});

test("a check that takes too long is ended", options, async (t) => {
  const { node } = await start(t, { timeoutMs: 500 });
  const result = await node("console.log(process.pid); setInterval(() => {}, 1000)");
  assert.equal(result.exitCode, 124);
  assert.match(result.stderr, /stopped after 0\.5 seconds/);
  await waitFor(() => !isAlive(Number(result.stdout)), "the check is still running");
});

test("when Exodia ends its call, the check ends too, and the next one runs", options, async (t) => {
  const { launch, node } = await start(t);
  const { child, output, done } = launch([process.execPath, "-e", "console.log(process.pid); setInterval(() => {}, 1000)"]);
  await waitFor(() => output.stdout.endsWith("\n"), "the check did not start");
  child.kill("SIGKILL");
  await done;
  await waitFor(() => !isAlive(Number(output.stdout)), "the check is still running");
  assert.equal((await node("console.log('next')")).stdout, "next\n");
});

test("what a check leaves running ends with it and does not hold the call open", options, async (t) => {
  const { node } = await start(t);
  const { stdout, exitCode } = await node(
    `const child = require("child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" });
     console.log(child.pid); child.unref(); process.exit(0)`
  );
  assert.equal(exitCode, 0);
  await waitFor(() => !isAlive(Number(stdout)), "the left process is still running");
});

test("without the container for checks a check fails", options, async (t) => {
  const { node, root } = await start(t);
  const result = await node("console.log('ran')", { env: { EXODIA_CHECKS_SOCKET: path.join(root, "nobody.sock") } });
  assert.equal(result.exitCode, 125);
  assert.match(result.stderr, /cannot be reached/);
});

test("a client that disappears at once does not stop the server", options, async (t) => {
  const { node, root } = await start(t);
  for (let count = 0; count < 5; count += 1) {
    const socket = net.connect(path.join(root, "s.sock"));
    await once(socket, "connect");
    socket.write('{"command":["node","-e","0"]}\n');
    socket.destroy();
  }
  assert.equal((await node("console.log('alive')")).stdout, "alive\n");
});

test("a check that starts before the container for checks waits for it", options, async (t) => {
  const { launch, server, root } = await start(t);
  server.close();
  await once(server, "close");
  const { done } = launch([process.execPath, "-p", "1"], { env: { EXODIA_CHECKS_WAIT_MS: "10000" } });
  await delay(700);
  server.listen(path.join(root, "s.sock"));
  assert.equal((await done).stdout, "1\n");
});
