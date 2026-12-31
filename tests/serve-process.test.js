import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { isAlive } from "./helpers/is-alive.js";
import { git } from "./helpers/fake-claude.js";
import { createUnattendedProject, writesSum } from "./helpers/unattended-project.js";

const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const token = "test-admin-key";

async function freePort() {
  const server = net.createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  server.close();
  await once(server, "close");
  return port;
}

async function createService(t, options = {}) {
  const port = await freePort();
  const project = await createUnattendedProject(t, {
    ...options,
    overrides: { unattended: { http: { port } }, ...options.overrides }
  });

  async function start({ untilStarted = true } = {}) {
    const child = spawn(process.execPath, [cli, "serve", "--config", project.configPath], {
      env: { ...process.env, EXODIA_ADMIN_TOKEN: token, ...options.env },
      stdio: ["ignore", "pipe", "pipe"]
    });
    t.after(() => child.kill("SIGKILL"));
    const service = { child, stdout: "", stderr: "" };
    child.stdout.on("data", (chunk) => (service.stdout += chunk));
    child.stderr.on("data", (chunk) => (service.stderr += chunk));
    service.exited = once(child, "exit").then(([code, signal]) => ({ code, signal }));
    service.events = () => service.stdout.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    service.eventNames = () => service.events().map((event) => event.event);
    service.until = async (condition) => {
      const deadline = Date.now() + 30000;
      while (!(await condition())) {
        assert.ok(Date.now() < deadline && child.exitCode === null, `${service.stdout}\n${service.stderr}`);
        await delay(50);
      }
    };
    if (untilStarted) {
      await service.until(() => service.stdout.includes("exodia.started"));
    }
    return service;
  }

  const call = (method, url, headers = { authorization: `Bearer ${token}` }) =>
    new Promise((resolve, reject) => {
      http
        .request({ host: "127.0.0.1", port, method, path: url, headers }, async (response) => {
          let body = "";
          for await (const chunk of response) {
            body += chunk;
          }
          resolve({ code: response.statusCode, ...JSON.parse(body) });
        })
        .on("error", reject)
        .end();
    });
  return { project, start, call };
}

function assertTidy(project) {
  assert.equal(existsSync(project.config.scheduling.lockFile), false, "lock");
  assert.equal(existsSync(project.config.unattended.activeWorkFile), false, "marker");
  assert.equal(project.state.claims.size, 0, "claim");
}

const hanging = { phases: writesSum("half done", { hangMs: 60000 }) };
const isImplementing = async (project) => (await project.claude.calls()).some(({ phase }) => phase === "implementation");

test("serve works through a ticket, publishes the contract and is switched off from the dashboard", async (t) => {
  const { project, start, call } = await createService(t);
  const service = await start();
  await service.until(() => service.stdout.includes("exodia.cycle.completed"));

  const status = await call("GET", "/admin/status");
  assert.equal(status.state, "idle", "whoever hears that the cycle has ended finds it ended");
  assert.deepEqual(Object.keys(status), [
    "code", "state", "paused", "dryRun", "trustLevel", "runtime", "startedAt", "lastCycle", "nextCycleAt", "queue", "approvals",
    "budget", "memory", "counters"
  ]);
  assert.deepEqual([status.state, status.dryRun, status.trustLevel], ["idle", false, "mcp-write"]);
  assert.deepEqual(status.queue, { openPullRequests: 1, actionable: 0, waitingReview: 1, needsHuman: 0 });
  assert.deepEqual(Object.keys(status.lastCycle), ["id", "startedAt", "endedAt", "status", "error", "followUps", "intake"]);
  assert.deepEqual([status.lastCycle.status, status.lastCycle.intake], ["completed", 1]);
  assert.ok(status.budget.spentTodayUsd > 0);
  assert.ok(Date.parse(status.nextCycleAt) > Date.now());

  const { items: [item] } = await call("GET", "/admin/items");
  assert.deepEqual([item.ticketKey, item.status, item.pullRequestUrl], [
    "WEB-1", "pr_opened", "https://bitbucket.example.invalid/acme/web/pull-requests/41"
  ]);
  const { runs: [run] } = await call("GET", "/admin/runs?limit=1");
  assert.deepEqual(Object.keys(run), [
    "id", "kind", "startedAt", "endedAt", "status", "ticketCount", "pullRequestsOpened", "costUsd", "error"
  ]);

  assert.deepEqual(await call("POST", "/admin/pause"), { code: 202, ok: true, state: "paused" });
  assert.equal((await call("POST", "/admin/cycle")).code, 409);
  assert.deepEqual(await call("POST", "/admin/resume"), { code: 202, ok: true, state: "idle" });
  assert.deepEqual(await call("POST", "/admin/cycle"), { code: 202, ok: true, state: "running" });
  assert.equal((await call("POST", "/admin/cycle")).code, 409);

  assert.deepEqual(await call("POST", "/admin/shutdown"), { code: 202, ok: true, state: "stopping" });
  assert.deepEqual(await service.exited, { code: 0, signal: null });
  assert.deepEqual([service.events().at(-1).event, service.events().at(-1).reasonCode], ["exodia.stopped", "dashboard"]);
  assert.doesNotMatch(service.stdout, /The sum is wrong/, "no ticket text on stdout");
  assertTidy(project);
});

test("a shutdown in the middle of the implementation is orderly and visible", async (t) => {
  const { project, start, call } = await createService(t, { scenario: hanging });
  const service = await start();
  await service.until(() => isImplementing(project));

  assert.equal((await call("GET", "/health", {})).state, "running");
  // A pause during a cycle is visible at once, although the state stays "running" until it ends.
  for (const [action, paused] of [["pause", true], ["resume", false]]) {
    assert.deepEqual(await call("POST", `/admin/${action}`), { code: 202, ok: true, state: "running" });
    const { state, paused: health } = await call("GET", "/health", {});
    assert.deepEqual([state, health, (await call("GET", "/admin/status")).paused], ["running", paused, paused]);
  }
  assert.equal(project.state.claims.size, 1);
  const { items: [item] } = await call("GET", "/admin/items");
  assert.deepEqual([item.status, item.phase, item.repoTarget], ["running", "implementation", "public-web"]);
  assert.equal((await call("POST", "/admin/shutdown")).state, "stopping");
  assert.equal((await call("GET", "/health", {}).catch(() => ({ state: "stopping" }))).state, "stopping");
  assert.deepEqual(await service.exited, { code: 0, signal: null });
  const cycle = service.events().find(({ event }) => event === "exodia.cycle.completed");
  assert.deepEqual([cycle.status, cycle.reasonCode], ["interrupted", "shutdown"]);
  assert.equal(await git(project.worktree, "status", "--porcelain"), "");
  assertTidy(project);

  await project.claude.setScenario({ phases: writesSum("a + b") });
  const restarted = await start();
  await restarted.until(() => restarted.stdout.includes("exodia.pr.opened"));
  await call("POST", "/admin/shutdown");
  assert.equal((await restarted.exited).code, 0);
});

test("SIGTERM takes the same way out", { skip: process.platform === "win32" && "no signals on Windows" }, async (t) => {
  const { project, start } = await createService(t, { scenario: hanging });
  const service = await start();
  await service.until(() => isImplementing(project));
  service.child.kill("SIGTERM");
  assert.deepEqual(await service.exited, { code: 0, signal: null });
  assert.equal(service.events().at(-1).reasonCode, "signal");
  assert.equal(await git(project.worktree, "status", "--porcelain"), "");
  assertTidy(project);
});

test("after a hard kill the next start recovers the lock, the claim and the worktree", async (t) => {
  const { project, start, call } = await createService(t, { scenario: hanging });
  const killed = await start();
  await killed.until(() => isImplementing(project));
  // The pull request work of the fake CLI is on disk before it starts to hang.
  await killed.until(async () => (await git(project.worktree, "status", "--porcelain")) !== "");
  const { children: [{ pid: agentPid }] } = JSON.parse(await readFile(project.config.unattended.activeProcessesFile, "utf8"));
  killed.child.kill("SIGKILL");
  await killed.exited;
  if (process.platform !== "win32") {
    assert.equal(isAlive(agentPid), true, "the agent outlives Exodia");
  } // Windows ends the agent together with Exodia.
  assert.equal(existsSync(project.config.scheduling.lockFile), true);
  assert.equal(project.state.claims.size, 1);

  await project.claude.setScenario({ phases: writesSum("a + b") });
  const service = await start();
  assert.equal(await git(project.worktree, "status", "--porcelain"), "", "recovered before the first cycle");
  assertTidy(project);
  assert.equal(isAlive(agentPid), false, "and is ended before the worktree is used again");
  const { runs } = await call("GET", "/admin/runs");
  assert.equal(runs[0].status, "interrupted");

  assert.equal((await call("POST", "/admin/cycle")).code, 202);
  await service.until(() => service.stdout.includes("exodia.pr.opened"));
  await service.until(() => service.stdout.includes("exodia.cycle.completed"));
  await call("POST", "/admin/shutdown");
  assert.equal((await service.exited).code, 0);
});

test("a shutdown while Exodia is still starting ends in time and starts nothing", async (t) => {
  // An llm-memory that accepts the connection and never answers holds up the recovery.
  const silent = net.createServer((socket) => socket.on("error", () => {})).listen(0, "127.0.0.1");
  await once(silent, "listening");
  t.after(() => silent.close());
  const { project, start, call } = await createService(t);
  const configured = JSON.parse(await readFile(project.configPath, "utf8"));
  configured.unattended.shutdownTimeoutMs = 2000;
  await writeFile(project.configPath, JSON.stringify(configured));
  const registry = path.join(project.root, "registry.toml");
  const silentUrl = `$1http://127.0.0.1:${silent.address().port}/mcp`;
  await writeFile(registry, (await readFile(registry, "utf8")).replace(/(llm-memory\]\nurl = ")[^"]+/, silentUrl));
  const journal = { host: os.hostname(), pid: 2 ** 30, worktree: "w", agentId: "exodia:dead", branchName: "feat/x", ticketKey: "WEB-1" };
  await mkdir(path.dirname(project.config.unattended.activeWorkFile), { recursive: true });
  await writeFile(project.config.unattended.activeWorkFile, JSON.stringify(journal));

  const service = await start({ untilStarted: false });
  await service.until(() => call("GET", "/health", {}).then(() => true, () => false));
  const askedAt = Date.now();
  assert.equal((await call("POST", "/admin/shutdown")).code, 202);
  await service.exited;

  assert.ok(Date.now() - askedAt < 10000, "within the time for a shutdown");
  assert.deepEqual(service.eventNames(), ["exodia.stopped"]);
  assert.equal(existsSync(project.config.unattended.activeWorkFile), true, "the next start tries again");
});
