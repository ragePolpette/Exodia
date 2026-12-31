import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { buildWorktreeKey } from "../src/memory/worktree-claim.js";
import { isAlive } from "./helpers/is-alive.js";
import { git } from "./helpers/fake-claude.js";
import { createUnattendedProject, writesSum } from "./helpers/unattended-project.js";

const deadHolder = { host: os.hostname(), pid: 2 ** 30, acquiredAt: new Date().toISOString() };

async function waitFor(condition, message) {
  const deadline = Date.now() + 20000;
  while (!(await condition())) {
    assert.ok(Date.now() < deadline, message);
    await delay(50);
  }
}

test("stopping during the implementation kills the whole tree and leaves the ticket for later", async (t) => {
  const project = await createUnattendedProject(t);
  const pidFile = path.join(project.root, "grandchild.pid");
  await project.claude.setScenario({ phases: writesSum("half done", { hangMs: 60000, grandchildPidFile: pidFile }) });
  const controller = new AbortController();

  const running = project.cycle({ abortSignal: controller.signal });
  await waitFor(() => existsSync(pidFile), "the implementation never started");
  await delay(100);
  assert.equal(project.state.claims.size, 1);
  const startedAt = Date.now();
  controller.abort();
  const result = await running;

  assert.ok(Date.now() - startedAt < 10000, "the stop is quick");
  assert.deepEqual([result.status, result.error, result.reasonCode], ["interrupted", null, "shutdown"]);
  assert.equal(isAlive(Number(await readFile(pidFile, "utf8"))), false, "no test command survives");
  assert.equal(await git(project.worktree, "status", "--porcelain"), "", "half-done changes are gone");
  assert.equal(project.state.claims.size, 0);
  assert.equal(existsSync(project.config.scheduling.lockFile), false);
  assert.equal(existsSync(project.config.unattended.activeWorkFile), false);
  assert.equal(project.state.pullRequests.length, 0);
  assert.equal((await project.workItems.get("WEB-1")).status, "interrupted");
  assert.equal((await project.ticketRecord()).last_outcome, "triaged", "not remembered as failed or rejected");
  assert.equal(project.eventNames().some((name) => /failed|budget|runtime/.test(name)), false);

  await project.claude.setScenario({ phases: writesSum("a + b") });
  assert.equal((await project.cycle()).pullRequestsOpened, 1, "the next cycle takes the ticket up again");
});

test("a killed run is tidied up: its lock, its claim and its half-done changes", async (t) => {
  const project = await createUnattendedProject(t);
  const { lockFile } = project.config.scheduling;
  const { activeWorkFile } = project.config.unattended;
  await git(project.worktree, "checkout", "-q", "-b", "fix/WEB-1-the-sum-is-wrong");
  await writeFile(path.join(project.worktree, "src", "half.js"), "half");
  const worktree = buildWorktreeKey({ workspaceRoot: project.worktree, repoTarget: "public-web" });
  project.state.claims.set(worktree, "exodia-dead");
  await mkdir(path.dirname(activeWorkFile), { recursive: true });
  await writeFile(lockFile, JSON.stringify(deadHolder));
  await writeFile(
    activeWorkFile,
    JSON.stringify({ ...deadHolder, worktree, agentId: "exodia-dead", branchName: "fix/WEB-1-the-sum-is-wrong", ticketKey: "WEB-1" })
  );

  const result = await project.cycle();

  assert.deepEqual([result.status, result.pullRequestsOpened], ["completed", 1], result.error);
  assert.equal(project.state.claims.size, 0);
  assert.match(await git(project.worktree, "stash", "list"), /exodia: interrupted work on fix\/WEB-1/);
});

test("changes in a worktree without Exodia's marker are never touched", async (t) => {
  const project = await createUnattendedProject(t);
  const stray = path.join(project.worktree, "src", "mine.js");
  await writeFile(stray, "my work");

  const result = await project.cycle();

  assert.equal(result.pullRequestsOpened, 0);
  assert.equal(await readFile(stray, "utf8"), "my work");
  const item = await project.workItems.get("WEB-1");
  // Found out before anything was paid, and no fault of the ticket: the attempt does not count.
  assert.deepEqual([item.status, item.attempts.count, item.costUsd], ["failed", 0, 0]);
  assert.ok(Date.parse(item.attempts.retryAt) > Date.now());
  assert.match(item.reason, /uncommitted changes/);

  // Same for the branch of an open pull request.
  await unlink(stray);
  await project.workItems.update("WEB-1", { attempts: { count: 0, retryAt: "" } });
  assert.equal((await project.cycle()).pullRequestsOpened, 1);
  await writeFile(stray, "my work again");
  project.comment(1, "Please rename the function");
  assert.equal((await project.cycle()).reasonCode, "review_queue_not_clear");
  assert.equal(await readFile(stray, "utf8"), "my work again");
  assert.equal((await project.workItems.get("WEB-1")).followUp.rounds, 0);
});
