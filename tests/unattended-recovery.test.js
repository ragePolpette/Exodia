import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { PublicationStore } from "../src/execution/publication-store.js";
import { CycleStore } from "../src/orchestration/cycle-store.js";
import { git, phaseOutputs } from "./helpers/fake-claude.js";
import { isAlive } from "./helpers/is-alive.js";
import { createUnattendedProject, writesSum } from "./helpers/unattended-project.js";

const deadProcess = { host: os.hostname(), pid: 2 ** 30, acquiredAt: "2020-01-01T00:00:00.000Z" };
const ticketBranch = "feat/WEB-1-the-sum-is-wrong";

async function writeJournal(project, entry) {
  const file = project.config.unattended.activeWorkFile;
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ ...deadProcess, ticketKey: "WEB-1", branchName: "", ...entry }));
}

function isJournalLeft(project) {
  return existsSync(project.config.unattended.activeWorkFile);
}

const twoTickets = ["WEB-1", "WEB-2"].map((key) => ({ key, projectKey: "WEB", summary: `Fix ${key}`, description: "x" }));

test("work that was pushed but has no pull request gets one, without paying again", async (t) => {
  const project = await createUnattendedProject(t);
  project.state.pullRequestsDown = true;

  assert.equal((await project.cycle()).pullRequestsOpened, 0);
  const item = await project.workItems.get("WEB-1");
  assert.deepEqual([item.status, item.attempts.count], ["failed", 0], "an outage is not the fault of the ticket");
  assert.equal((await project.cycle()).pullRequestsOpened, 0, "still down");

  project.state.pullRequestsDown = false;
  const result = await project.cycle();

  assert.deepEqual([result.pullRequestsOpened, result.costUsd], [1, 0]);
  assert.equal(project.state.pullRequests[0].source_branch, ticketBranch);
  assert.equal((await project.callsOf("implementation")).length, 1);
  assert.equal((await project.ticketRecord()).last_outcome, "pr_opened");
  assert.equal((await project.workItems.get("WEB-1")).status, "pr_opened");
  assert.equal((await project.cycle()).pullRequestsOpened, 0, "only once");
});

test("a commit that never reached the remote is pushed by the next cycle", async (t) => {
  const project = await createUnattendedProject(t);
  project.state.pullRequestsDown = true;
  await project.cycle();
  // As if the network had gone away before the push.
  await git(project.origin, "update-ref", "-d", `refs/heads/${ticketBranch}`);
  project.state.pullRequestsDown = false;

  assert.equal((await project.cycle()).pullRequestsOpened, 1);

  assert.equal(await git(project.origin, "show", `${ticketBranch}:src/sum.js`), "export const sum = (a, b) => a + b;");
});

test("finished work that can never be published goes to a person", async (t) => {
  const project = await createUnattendedProject(t);
  project.state.pullRequestsDown = true;
  await project.cycle();
  const file = project.config.unattended.publicationsFile;
  const publications = (await readFile(file, "utf8")).replace(/"startSha": ?"[0-9a-f]+"/g, `"startSha": "${"0".repeat(40)}"`);
  await writeFile(file, publications);
  project.state.pullRequestsDown = false;

  await project.cycle();

  const item = await project.workItems.get("WEB-1");
  assert.equal(item.status, "needs_human");
  const [, branch, commit] = item.reason.match(/finished on the local branch (\S+) \((\w+)\)/);
  assert.equal((await git(project.worktree, "rev-parse", branch)).slice(0, commit.length), commit, "it is where it is said to be");
  assert.equal((await project.cycle()).intake, 0, "and is not paid for again");
});

test("a renamed ticket does not get a second pull request", async (t) => {
  const project = await createUnattendedProject(t);
  await project.cycle();
  // The state on disk when the process dies between the pull request and the ticket memory.
  const records = JSON.parse(await readFile(project.config.memory.filePath, "utf8"));
  Object.assign(records[0], { last_outcome: "triaged", pr_url: "", branch_name: "", pr_id: undefined });
  await writeFile(project.config.memory.filePath, JSON.stringify(records));
  await rm(project.config.unattended.workItemsFile);
  project.config.mockTickets[0].summary = "The sum of two numbers is wrong";

  await project.cycle();

  assert.equal(project.state.pullRequests.length, 1);
});

test("a remote that is down costs nothing and uses up no attempt", async (t) => {
  const project = await createUnattendedProject(t);
  const origin = await git(project.worktree, "remote", "get-url", "origin");
  await git(project.worktree, "remote", "set-url", "origin", `${origin}-down`);

  for (let round = 0; round < 4; round += 1) {
    await project.cycle();
    await project.elapse();
  }
  const item = await project.workItems.get("WEB-1");
  assert.deepEqual([item.status, item.attempts.count, item.costUsd], ["failed", 0, 0]);
  assert.equal((await project.claude.calls()).length, 0);

  await git(project.worktree, "remote", "set-url", "origin", origin);
  assert.equal((await project.cycle()).pullRequestsOpened, 1);
});

test("the marker survives a reset that failed, and the next cycle tidies up", async (t) => {
  const project = await createUnattendedProject(t, { tickets: twoTickets });
  const lock = path.join(project.worktree, ".git", "index.lock");
  const blocked = { ...phaseOutputs.implementation, status: "blocked", summary: "cannot" };
  await project.claude.setScenario({
    phases: { implementation: { output: blocked, writeFiles: { "src/sum.js": "half", [lock]: "" } } }
  });

  await project.cycle();
  assert.equal(isJournalLeft(project), true);

  await project.claude.setScenario({ phases: writesSum("a + b") });
  assert.equal((await project.cycle()).pullRequestsOpened, 1);
  assert.equal(isJournalLeft(project), false);
  assert.match(await git(project.worktree, "stash", "list"), /interrupted work/);
});

test("a kill in the middle of a git command is recovered from, wherever it happened", async (t) => {
  const project = await createUnattendedProject(t);
  await writeFile(path.join(project.worktree, "src", "sum.js"), "partly checked out");
  await writeFile(path.join(project.worktree, ".git", "index.lock"), "");
  // The worktree was being prepared: there is no ticket branch yet.
  await writeJournal(project, { checkedOut: true, previousBranch: "main", claims: [] });

  const result = await project.cycle();

  assert.equal(result.pullRequestsOpened, 1);
  assert.match(await git(project.worktree, "stash", "list"), /interrupted work/);
  assert.equal(isJournalLeft(project), false);
});

test("a claim that could not be freed is not forgotten", async (t) => {
  const project = await createUnattendedProject(t);
  const [worktree, agentId] = ["worktree/public-web", "exodia:dead"];
  project.state.claims.set(worktree, agentId);
  await writeJournal(project, { worktree, agentId, branchName: ticketBranch });
  project.state.memoryDown = true;
  await project.cycle({ executionEnabledOverride: true, config: { ...project.config, mockTickets: [] } });
  assert.equal(project.state.claims.get(worktree), agentId);
  assert.equal(isJournalLeft(project), true);

  project.state.memoryDown = false;
  assert.equal((await project.cycle()).pullRequestsOpened, 1);
  assert.equal(project.state.claims.size, 0);
  assert.equal(isJournalLeft(project), false);
});

test("a round that was pushed when Exodia was killed is settled, not repeated", async (t) => {
  const project = await createUnattendedProject(t);
  await project.cycle();
  project.comment(1, "Please handle strings");
  const before = (await project.workItems.get("WEB-1")).followUp;
  await project.claude.setScenario({ phases: writesSum("Number(a) + Number(b)") });
  const save = t.mock.method(PublicationStore.prototype, "save");
  await project.cycle();
  const [committed] = save.mock.calls.map((call) => call.arguments[0]).filter((entry) => entry.state === "committed");
  assert.equal(committed.kind, "round");
  // Back to what was on disk right after the push.
  await new PublicationStore(project.config.unattended.publicationsFile).save(JSON.parse(JSON.stringify(committed)));
  project.state.comments.length = 1;
  await project.workItems.update("WEB-1", { status: "running", followUp: { ...before, rounds: 1, actionable: true } });
  const callsBefore = (await project.claude.calls()).length;

  await project.cycle();

  const item = await project.workItems.get("WEB-1");
  assert.equal((await project.claude.calls()).length, callsBefore);
  assert.deepEqual([item.status, item.followUp.state, item.followUp.actionable], ["in_review", "open", false]);
  assert.match(project.state.comments.at(-1).content, /Addressed in/);
});

test("a killed cycle leaves its cost in the totals", async (t) => {
  const project = await createUnattendedProject(t);
  const finish = t.mock.method(CycleStore.prototype, "finish", () => {
    throw new Error("killed before the end");
  });
  await assert.rejects(project.cycle());
  finish.mock.restore();

  // One call for each phase: analysis, audit, implementation, verification.
  const running = (await project.cycles.read()).runs[0];
  assert.deepEqual([running.status, running.costUsd], ["running", 0.04]);
  assert.equal((await project.workItems.get("WEB-1")).costUsd, 0.04);
  await project.cycle();

  const { runs, spentTotalUsd, spentByDay } = await project.cycles.read();
  assert.equal(runs[1].status, "interrupted");
  assert.equal(spentTotalUsd, 0.04);
  assert.deepEqual(Object.values(spentByDay), [0.04]);
});

test("what the agent left running ends with its call, also in a session of its own", { skip: process.platform !== "linux" }, async (t) => {
  const project = await createUnattendedProject(t);
  const pidFile = path.join(project.root, "pid");
  await project.claude.setScenario({ phases: writesSum("a + b", { grandchildPidFile: pidFile }) });

  await project.cycle();

  assert.equal(isAlive(Number(await readFile(pidFile, "utf8"))), false);
});
