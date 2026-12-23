import test from "node:test";
import assert from "node:assert/strict";
import { rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { git } from "./helpers/fake-claude.js";
import { branch, cycles, manyTickets } from "./helpers/publications.js";
import { createUnattendedProject, writesSum } from "./helpers/unattended-project.js";

test("no new ticket is paid for while nothing can be pushed, also after a person was told", async (t) => {
  const project = await createUnattendedProject(t, { tickets: manyTickets });
  await git(project.worktree, "config", "remote.origin.pushurl", path.join(project.root, "gone", "acme", "web.git"));

  const results = await cycles(project, 6);

  assert.equal((await project.workItems.get("WEB-1")).status, "needs_human");
  assert.equal((await project.callsOf("implementation")).length, 1);
  assert.equal(results.at(-1).reasonCode, "pull_requests_not_opened");

  await git(project.worktree, "config", "--unset", "remote.origin.pushurl");
  assert.equal((await project.cycle()).pullRequestsOpened >= 1, true, "it goes on by itself");
  assert.equal((await project.workItems.get("WEB-1")).status, "pr_opened");
});

test("one refused pull request does not stop the others, a second one does", async (t) => {
  const project = await createUnattendedProject(t, { tickets: manyTickets });
  project.state.refused.createBitbucketRepoPullRequest = { status: 400 };

  const results = await cycles(project, 6, ["WEB-1", "WEB-2"]);

  assert.equal((await project.callsOf("implementation")).length, 2);
  assert.equal(results.at(-1).reasonCode, "pull_requests_not_opened");
});

test("a push the remote declines goes to a person at once and is not paid for again", async (t) => {
  const project = await createUnattendedProject(t);
  await writeFile(path.join(project.origin, "hooks", "pre-receive"), "#!/bin/sh\necho 'the message must match a pattern' >&2\nexit 1\n", { mode: 0o755 });

  await project.cycle();

  const item = await project.workItems.get("WEB-1");
  assert.equal(item.status, "needs_human");
  assert.match(item.reason, /could not be pushed.*the message must match a pattern/s);
  assert.equal(project.events.filter(({ event }) => event === "ticket.blocked").length, 1);

  await cycles(project, 2);
  assert.equal((await project.callsOf("implementation")).length, 1);
  await rm(path.join(project.origin, "hooks", "pre-receive"));
  await project.cycle();
  assert.equal((await project.workItems.get("WEB-1")).status, "pr_opened", "nothing but the rule was in the way");
});

test("a round whose push keeps failing goes to a person once, with the place of its commit", async (t) => {
  const project = await createUnattendedProject(t);
  await project.cycle();
  project.comment(1, "Please handle strings");
  await project.claude.setScenario({ phases: writesSum("Number(a) + Number(b)") });
  await git(project.worktree, "config", "remote.origin.pushurl", path.join(project.root, "gone", "acme", "web.git"));

  const results = await cycles(project, 6);

  const item = await project.workItems.get("WEB-1");
  assert.deepEqual([item.status, item.followUp.state], ["needs_human", "needs_human"]);
  const [, commit] = item.reason.match(/the last round of changes is finished on the local branch \S+ \((\w+)\), but it could not be pushed/);
  assert.equal((await git(project.worktree, "rev-parse", branch)).slice(0, commit.length), commit, "it is where it is said to be");
  assert.equal(project.events.filter(({ event }) => event === "pr.needs_human").length, 1);
  assert.equal(results.at(-1).reasonCode, "pull_requests_not_opened");
  assert.equal((await project.callsOf("implementation")).length, 2, "the ticket and one round");

  await git(project.worktree, "config", "--unset", "remote.origin.pushurl");
  await project.cycle();
  const settled = await project.workItems.get("WEB-1");
  assert.deepEqual([settled.status, settled.followUp.state], ["in_review", "open"]);
  assert.match(project.state.comments.at(-1).content, /Addressed in/);
});
