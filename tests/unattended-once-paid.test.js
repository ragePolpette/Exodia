import test from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import path from "node:path";

import { runHarness } from "../src/orchestration/run-harness.js";
import { git } from "./helpers/fake-claude.js";
import { branch, cycles } from "./helpers/publications.js";
import { createUnattendedProject } from "./helpers/unattended-project.js";

test("a ticket whose work item was deleted keeps its finished work and goes to a person", async (t) => {
  const project = await createUnattendedProject(t);
  project.state.refused.createBitbucketRepoPullRequest = { status: 403 };
  await project.cycle();
  await rm(project.config.unattended.workItemsFile);

  await cycles(project, 3);

  const item = await project.workItems.get("WEB-1");
  assert.deepEqual([item.status, item.summary, item.branchName], ["needs_human", "Add instead of subtracting", branch], "with the title of the pull request");
  assert.equal((await project.callsOf("implementation")).length, 1);
});

test("a round is not paid for when the worktree has the remote of another repository", async (t) => {
  const project = await createUnattendedProject(t);
  await project.cycle();
  project.comment(1, "Please handle strings");
  const other = path.join(project.root, "acme", "other.git");
  await git(project.root, "clone", "-q", "--bare", project.origin, other);
  await git(project.worktree, "remote", "set-url", "origin", other);
  const callsBefore = (await project.claude.calls()).length;

  await project.cycle();

  assert.equal((await project.claude.calls()).length, callsBefore);
});

test("a ticket that kills the process each time is given up", async (t) => {
  const project = await createUnattendedProject(t);
  const noTickets = { ...project.config, mockTickets: [] };
  await project.cycle({ config: { ...project.config, mode: "triage-only" } });
  const dies = async (phase) => {
    await project.workItems.update("WEB-1", { status: "running", phase });
    await project.cycle({ config: noTickets });
    return project.workItems.get("WEB-1");
  };

  assert.equal((await dies("triage")).attempts.count, 0, "nothing was paid for yet");
  assert.deepEqual([(await dies("implementation")).status, (await dies("implementation")).attempts.count], ["interrupted", 2]);
  const item = await dies("implementation");
  assert.equal(item.status, "needs_human");
  assert.match(item.reason, /given up after 3 paid attempts/);
  assert.equal(project.events.filter(({ event }) => event === "ticket.blocked").length, 1);
});

test("a run by hand publishes finished work instead of paying for it again", async (t) => {
  const project = await createUnattendedProject(t);
  project.state.refused.createBitbucketRepoPullRequest = { status: 403 };
  await project.cycle();
  const paid = (await project.claude.calls()).length;

  const refused = await runHarness({ configPath: project.configPath });
  assert.equal((await project.claude.calls()).length, paid);
  assert.match(refused.execution[0].reason, /its pull request could not be opened/);

  project.state.refused = {};
  const opened = await runHarness({ configPath: project.configPath });
  assert.deepEqual(opened.execution.map(({ status }) => status), ["pr_opened"]);
  assert.equal((await project.claude.calls()).length, paid);
  assert.equal(project.state.pullRequests.length, 1);
});

test("a mistake in the policy touches no ticket", async (t) => {
  const project = await createUnattendedProject(t);
  const wrong = { ...project.config, execution: { ...project.config.execution, allowedRepositories: ["acme/web"] } };

  for (let index = 0; index < 4; index += 1) {
    const { status, error } = await project.cycle({ config: wrong });
    assert.equal(status, "failed");
    assert.match(error, /allowedRepositories does not contain "web".*it contains: acme\/web/);
  }
  assert.deepEqual((await project.workItems.get("WEB-1"))?.attempts.count ?? 0, 0);
  assert.equal((await project.claude.calls()).length, 0);
  assert.equal((await project.cycle()).pullRequestsOpened, 1, "the corrected configuration is enough");
});

test("an action missing from the allowlist is found before anything is paid for", async (t) => {
  const project = await createUnattendedProject(t);
  const mcpBridge = { ...project.config.mcpBridge, allowedActionsByServer: { atlassian: ["findOpenPullRequest", "prepareWorktree"] } };

  const { status, error } = await project.cycle({ config: { ...project.config, mcpBridge } });

  assert.equal(status, "failed");
  assert.match(error, /mcpBridge\.allowedActionsByServer\.atlassian does not contain .*openPullRequest/);
  assert.equal((await project.claude.calls()).length, 0);
  assert.equal(await project.workItems.get("WEB-1"), null);
});

test("the reason of an earlier attempt does not stay with the pull request", async (t) => {
  const project = await createUnattendedProject(t);
  await project.cycle();
  await project.workItems.update("WEB-1", {
    status: "needs_human",
    reason: "given up earlier",
    attempts: { count: 3, retryAt: "" },
    pullRequestUrl: "",
    pullRequestId: "",
    followUp: null
  });

  await project.cycle({ config: { ...project.config, mockTickets: [] } });

  const item = await project.workItems.get("WEB-1");
  assert.equal(item.followUp.state, "open");
  assert.doesNotMatch(item.reason, /given up earlier/);
  assert.equal(item.attempts.count, 0);
});
