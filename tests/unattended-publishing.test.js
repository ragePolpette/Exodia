import test from "node:test";
import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { PublicationStore } from "../src/execution/publication-store.js";
import { runHarness } from "../src/orchestration/run-harness.js";
import { git } from "./helpers/fake-claude.js";
import { createUnattendedProject, writesSum } from "./helpers/unattended-project.js";

const branch = "feat/WEB-1-the-sum-is-wrong";
const manyTickets = [1, 2, 3, 4].map((n) => ({ key: `WEB-${n}`, projectKey: "WEB", summary: `Fix ${n}`, description: "x" }));

function publicationsOf(project) {
  return new PublicationStore(project.config.unattended.publicationsFile);
}

/** The state on disk when the process dies before it has noted the pull request. */
async function forgetPullRequest(project, publication) {
  await publicationsOf(project).save(publication);
  const file = project.config.memory.filePath;
  const records = JSON.parse(await readFile(file, "utf8"));
  Object.assign(records.find((record) => record.ticket_key === publication.ticketKey), {
    last_outcome: "triaged",
    pr_url: "",
    branch_name: "",
    pr_id: undefined,
    updated_at: "2020-01-01T00:00:00.000Z"
  });
  await writeFile(file, JSON.stringify(records));
  await project.workItems.update(publication.ticketKey, { status: "running", pullRequestUrl: "", followUp: null });
}

function openByHand(project, state) {
  project.state.pullRequests.push({
    id: 41,
    title: "By hand",
    description: "",
    state,
    source_branch: branch,
    destination_branch: "main",
    link: "https://bitbucket.example.invalid/acme/web/pull-requests/41"
  });
}

async function cycles(project, count, keys = ["WEB-1"]) {
  const results = [];
  for (let index = 0; index < count; index += 1) {
    results.push(await project.cycle());
    for (const key of keys) {
      if (await project.workItems.get(key)) {
        await project.elapse(key);
      }
    }
  }
  return results;
}

test("the pull request of another branch with the same name is not taken over", async (t) => {
  const project = await createUnattendedProject(t);
  project.state.refused.createBitbucketRepoPullRequest = { status: 403 };
  await project.cycle();
  const [publication] = await publicationsOf(project).listUnfinished("ticket");
  await publicationsOf(project).save({ ...publication, pushed: false });
  // Somebody else uses the name before the commit of Exodia has reached the remote.
  const other = path.join(project.root, "other");
  await git(project.root, "clone", "-q", project.origin, other);
  await git(other, "config", "user.name", "Someone");
  await git(other, "config", "user.email", "someone@example.invalid");
  await git(other, "checkout", "-q", "-b", "theirs", "origin/main");
  await writeFile(path.join(other, "theirs.js"), "theirs");
  await git(other, "add", "-A");
  await git(other, "commit", "-qm", "theirs");
  await git(other, "push", "-qf", "origin", `theirs:refs/heads/${branch}`);
  const theirs = await git(other, "rev-parse", "HEAD");
  openByHand(project, "OPEN");

  await project.cycle();

  const item = await project.workItems.get("WEB-1");
  assert.equal(item.status, "needs_human");
  assert.match(item.reason, /finished on the local branch/);
  assert.notEqual((await project.ticketRecord()).last_outcome, "pr_opened");
  assert.equal(await git(project.origin, "rev-parse", branch), theirs);
});

for (const [state, status] of [["MERGED", "merged"], ["DECLINED", "declined"]]) {
  test(`a pull request opened by hand and ${status} between two cycles ends the work`, async (t) => {
    const project = await createUnattendedProject(t);
    project.state.refused.createBitbucketRepoPullRequest = { status: 403 };
    await project.cycle();
    openByHand(project, state);

    await cycles(project, 2);

    const item = await project.workItems.get("WEB-1");
    assert.deepEqual([item.status, item.followUp.state], [status, status]);
    assert.deepEqual(await publicationsOf(project).listUnfinished("ticket"), []);
    assert.equal((await project.cycle()).reasonCode, "", "new tickets are taken on again");
    assert.equal((await project.callsOf("implementation")).length, 1);
  });

  test(`a pull request that was ${status} after Exodia was killed is not opened again`, async (t) => {
    const project = await createUnattendedProject(t);
    const save = t.mock.method(PublicationStore.prototype, "save");
    await project.cycle();
    const committed = save.mock.calls.map((call) => call.arguments[0]).filter((entry) => entry.state === "committed").at(-1);
    save.mock.restore();
    await forgetPullRequest(project, committed);
    await git(project.origin, "branch", "-f", "kept", branch);
    project.state.pullRequests[0].state = state;

    await cycles(project, 2);

    assert.deepEqual(project.state.pullRequests.map((entry) => entry.state), [state]);
    assert.equal((await project.workItems.get("WEB-1")).status, status);
    assert.equal((await project.callsOf("implementation")).length, 1);
  });
}

test("a kill between the note of the pull request and the end of the publication repeats nothing", async (t) => {
  const project = await createUnattendedProject(t);
  const save = t.mock.method(PublicationStore.prototype, "save");
  await project.cycle();
  const committed = save.mock.calls.map((call) => call.arguments[0]).filter((entry) => entry.state === "committed").at(-1);
  save.mock.restore();
  await publicationsOf(project).save(committed);
  project.state.pullRequests[0].state = "MERGED";

  await cycles(project, 2);

  assert.equal(project.state.pullRequests.length, 1);
  assert.equal((await project.workItems.get("WEB-1")).status, "merged");
});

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
