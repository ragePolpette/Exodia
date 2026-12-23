import test from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";

import { PublicationStore } from "../src/execution/publication-store.js";
import { git } from "./helpers/fake-claude.js";
import { branch, cycles, forgetPullRequest, openByHand, publicationsOf } from "./helpers/publications.js";
import { createUnattendedProject } from "./helpers/unattended-project.js";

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
