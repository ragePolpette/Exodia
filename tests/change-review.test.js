import test from "node:test";
import assert from "node:assert/strict";
import { rm, symlink } from "node:fs/promises";
import path from "node:path";

import { handleGitWorktreeAction } from "../src/mcp/git-worktree.js";
import { listChangedPaths } from "../src/process/run-git.js";
import { createTargetWorktree, git } from "./helpers/fake-claude.js";
import { createUnattendedProject } from "./helpers/unattended-project.js";
import { agentDoes, testDoes } from "./helpers/untrusted-work.js";

const branches = (project) => git(project.origin, "branch", "--format=%(refname:short)");

async function assertStopped(project, reason, status) {
  await project.cycle();
  const item = await project.workItems.get("WEB-1");
  assert.match(item.reason, reason);
  assert.equal(item.status, status);
  assert.equal(await branches(project), "main");
  assert.equal(project.state.pullRequests.length, 0);
}

const makesSymlink = [
  'import { symlinkSync } from "node:fs";',
  // Windows allows a junction to everybody, a symbolic link to a file only to some.
  'symlinkSync(process.cwd().replace(/worktree$/, "data"), "src/local", "junction");'
];
const makesSubmodule = [
  'import { spawnSync } from "node:child_process";',
  'import { mkdirSync, writeFileSync } from "node:fs";',
  'mkdirSync("src/vendor");',
  'writeFileSync("src/vendor/code.js", "");',
  'const git = (...args) => spawnSync("git", ["-c", "user.name=a", "-c", "user.email=a@example.invalid", ...args], { cwd: "src/vendor" });',
  'git("init", "-q"); git("add", "-A"); git("commit", "-qm", "vendor");'
];

for (const [who, does] of [["the agent", agentDoes], ["a test", testDoes]]) {
  test(`a symbolic link that ${who} adds is not published`, async (t) => {
    await assertStopped(await createUnattendedProject(t, does(makesSymlink)), /symbolic links.*src\/local/, "blocked");
  });

  test(`a submodule that ${who} adds is not published`, async (t) => {
    await assertStopped(await createUnattendedProject(t, does(makesSubmodule)), /submodules.*src\/vendor/, "blocked");
  });
}

test("the commit and the push refuse links and submodules too", async () => {
  const directory = await createTargetWorktree();
  const startSha = await git(directory, "rev-parse", "HEAD");
  const commit = (payload) =>
    handleGitWorktreeAction("createCommit", { workspaceRoot: directory, commitMessage: "links", allowedPaths: ["src"], ...payload });
  await symlink("../outside", path.join(directory, "src", "link"), "junction");
  await assert.rejects(commit(), (error) => error.code === "GIT_LINKS_NOT_ALLOWED" && /src\/link/.test(error.message));

  // Made with plumbing, as on a system without symbolic links.
  const blob = await git(directory, "hash-object", "-w", "src/sum.js");
  await git(directory, "update-index", "--add", "--cacheinfo", `120000,${blob},src/link`);
  await git(directory, "update-index", "--add", "--cacheinfo", `160000,${startSha},src/module`);
  await git(directory, "commit", "-qm", "made elsewhere");
  const commitSha = await git(directory, "rev-parse", "HEAD");
  await assert.rejects(
    handleGitWorktreeAction("pushBranch", { workspaceRoot: directory, branchName: "fix/x", commitSha, startSha, allowedPaths: ["src"] }),
    (error) => error.code === "GIT_LINKS_NOT_ALLOWED" && /src\/link, src\/module/.test(error.message)
  );
});

test("a link that is there already may stay and may be removed, but not changed", async (t) => {
  if (process.platform === "win32") {
    t.skip("git for Windows checks links out as plain files");
    return;
  }
  const directory = await createTargetWorktree();
  const link = path.join(directory, "src", "link");
  await symlink("sum.js", link);
  await git(directory, "add", "-A");
  await git(directory, "commit", "-qm", "a link of the project");
  const commit = () => handleGitWorktreeAction("createCommit", { workspaceRoot: directory, commitMessage: "x", allowedPaths: ["src"] });

  await rm(link);
  await symlink("other.js", link);
  await assert.rejects(commit(), (error) => error.code === "GIT_LINKS_NOT_ALLOWED");

  await rm(link);
  assert.deepEqual((await commit()).committedPaths, ["src/link"]);
  assert.deepEqual(await listChangedPaths(directory), []);
});
