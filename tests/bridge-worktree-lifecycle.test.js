import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, mkdir, access } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

import { handleBridgeRequest, parsePorcelainZ } from "../src/mcp/bridge-core.js";
import { parseRemoteHost, parseRemoteRepository } from "../src/mcp/git-worktree.js";
import { startFakeAtlassian } from "./helpers/fake-atlassian.js";

const execFileAsync = promisify(execFile);
const exodiaRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function git(cwd, args) {
  const { stdout } = await execFileAsync("git", args, { cwd, windowsHide: true });
  return stdout.trim();
}

async function createWorktreeFixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "exodia-bridge-worktree-"));
  const origin = path.join(root, "acme", "web.git");
  const seed = path.join(root, "seed");
  const worktree = path.join(root, "worktree");
  const registryFile = path.join(root, "registry.toml");

  await git(root, ["init", "--bare", "--initial-branch=main", origin]);
  await mkdir(seed);
  await git(seed, ["init", "--initial-branch=main"]);
  await git(seed, ["config", "user.email", "exodia@example.invalid"]);
  await git(seed, ["config", "user.name", "Exodia Test"]);
  await mkdir(path.join(seed, "src"));
  await writeFile(path.join(seed, "src", "app.js"), "export const value = 1;\n");
  await writeFile(path.join(seed, "README.md"), "seed\n");
  await git(seed, ["add", "-A"]);
  await git(seed, ["commit", "-m", "seed"]);
  await git(seed, ["remote", "add", "origin", origin]);
  await git(seed, ["push", "origin", "main"]);
  await git(root, ["clone", "-c", "core.autocrlf=false", origin, worktree]);
  await git(worktree, ["config", "user.email", "exodia@example.invalid"]);
  await git(worktree, ["config", "user.name", "Exodia Test"]);
  await writeFile(registryFile, "[mcp_servers.atlassian]\ncommand = \"node\"\n");

  const request = (action, payload) =>
    handleBridgeRequest({
      registryFile,
      request: { server: "atlassian", action, payload }
    });

  return { root, seed, origin, worktree, registryFile, request };
}

test("createBranch fetches and resets the ticket branch onto origin/base", async () => {
  const { seed, worktree, request } = await createWorktreeFixture();
  await writeFile(path.join(seed, "src", "app.js"), "export const value = 2;\n");
  await git(seed, ["commit", "-am", "upstream change"]);
  await git(seed, ["push", "origin", "main"]);
  const upstreamHead = await git(seed, ["rev-parse", "HEAD"]);

  await request("createBranch", { workspaceRoot: worktree, branchName: "fix/GEN-1-demo", baseBranch: "main" });

  assert.equal(await git(worktree, ["rev-parse", "--abbrev-ref", "HEAD"]), "fix/GEN-1-demo");
  assert.equal(await git(worktree, ["rev-parse", "HEAD"]), upstreamHead);
});

test("createBranch and checkoutBranch abort when the ticket worktree is dirty", async () => {
  const { worktree, request } = await createWorktreeFixture();
  await writeFile(path.join(worktree, "src", "stray.js"), "leftover\n");

  await assert.rejects(
    request("createBranch", { workspaceRoot: worktree, branchName: "fix/GEN-2-demo", baseBranch: "main" }),
    /uncommitted changes/
  );
  await assert.rejects(
    request("checkoutBranch", { workspaceRoot: worktree, branchName: "main" }),
    /uncommitted changes/
  );
  assert.equal(await git(worktree, ["rev-parse", "--abbrev-ref", "HEAD"]), "main");
});

test("createCommit stages only allowlisted paths and leaves the rest untouched", async () => {
  const { worktree, request } = await createWorktreeFixture();
  await request("createBranch", { workspaceRoot: worktree, branchName: "fix/GEN-3-demo", baseBranch: "main" });
  await writeFile(path.join(worktree, "src", "app.js"), "export const value = 3;\n");
  await writeFile(path.join(worktree, "README.md"), "changed outside allowlist\n");
  await writeFile(path.join(worktree, ".env"), "SECRET=1\n");

  const result = await request("createCommit", {
    workspaceRoot: worktree,
    commitMessage: "fix(GEN-3): demo",
    allowedPaths: ["src"]
  });

  assert.equal(result.skipped, undefined);
  assert.deepEqual(result.committedPaths, ["src/app.js"]);
  assert.deepEqual(result.ignoredPaths.sort(), [".env", "README.md"]);
  assert.equal(await git(worktree, ["show", "--name-only", "--format=", "HEAD"]), "src/app.js");
});

test("createCommit reports skipped when no allowlisted change exists", async () => {
  const { worktree, request } = await createWorktreeFixture();
  await writeFile(path.join(worktree, "README.md"), "changed outside allowlist\n");

  const result = await request("createCommit", {
    workspaceRoot: worktree,
    commitMessage: "fix(GEN-4): nothing",
    allowedPaths: ["src"]
  });

  assert.equal(result.skipped, true);
  assert.equal(await git(worktree, ["rev-list", "--count", "HEAD"]), "1");
});

test("createCommit refuses an empty allowlist", async () => {
  const { worktree, request } = await createWorktreeFixture();
  await writeFile(path.join(worktree, "src", "app.js"), "export const value = 5;\n");

  await assert.rejects(
    request("createCommit", { workspaceRoot: worktree, commitMessage: "x", allowedPaths: [] }),
    /non-empty allowedPaths/
  );
});

test("resetWorkspace discards tracked and untracked changes in the ticket worktree", async () => {
  const { worktree, request } = await createWorktreeFixture();
  await writeFile(path.join(worktree, "src", "app.js"), "broken\n");
  await writeFile(path.join(worktree, "src", "new-file.js"), "new\n");

  await request("resetWorkspace", { workspaceRoot: worktree, branchName: "fix/GEN-6-demo" });

  assert.equal(await git(worktree, ["status", "--porcelain"]), "");
  assert.equal(await readFile(path.join(worktree, "src", "app.js"), "utf8"), "export const value = 1;\n");
  await assert.rejects(access(path.join(worktree, "src", "new-file.js")));
});

test("worktree git actions never fall back to the current directory", async () => {
  const { request } = await createWorktreeFixture();
  for (const action of ["createBranch", "checkoutBranch", "createCommit", "pushBranch", "resetWorkspace"]) {
    await assert.rejects(
      request(action, { branchName: "fix/GEN-7-demo", baseBranch: "main", allowedPaths: ["src"] }),
      /requires payload\.workspaceRoot/
    );
  }
});

test("worktree git actions refuse to operate on the Exodia repository", async () => {
  const { request } = await createWorktreeFixture();
  await assert.rejects(
    request("resetWorkspace", { workspaceRoot: exodiaRoot }),
    /Exodia repository itself/
  );
});

test("parsePorcelainZ keeps both sides of a rename", () => {
  assert.deepEqual(parsePorcelainZ("R  src/new.js\0src/old.js\0?? docs/a b.md\0"), [
    "src/new.js",
    "src/old.js",
    "docs/a b.md"
  ]);
});

test("a remote is recognised by its last two segments, however it is written", () => {
  for (const address of [
    "https://bitbucket.org/Acme/web.git",
    "https://user:secret@bitbucket.org/acme/web",
    "git@bitbucket.org:acme/web.git",
    "ssh://git@bitbucket.org:22/acme/web.git/",
    "C:\\repos\\acme\\web.git",
    "/srv/repos/acme/web.git"
  ]) {
    assert.equal(parseRemoteRepository(address), "acme/web", address);
  }
});

test("the host of a remote is read from every kind of address", () => {
  const hosts = {
    "https://user:word@bitbucket.org/acme/web.git": "bitbucket.org",
    "ssh://git@altssh.bitbucket.org:443/acme/web.git": "altssh.bitbucket.org",
    "git@Bitbucket.org:acme/web.git": "bitbucket.org",
    "work-alias:acme/web.git": "work-alias",
    "https://bitbucket.org.example.invalid/acme/web": "bitbucket.org.example.invalid",
    "https://bitbucket.org@example.invalid/acme/web": "example.invalid",
    "C:\\repos\\acme\\web.git": "local",
    "C:/repos/acme/web.git": "local",
    "/srv/acme/web.git": "local",
    "../acme/web.git": "local",
    "file:///srv/acme/web.git": "local"
  };
  for (const [address, host] of Object.entries(hosts)) {
    assert.equal(parseRemoteHost(address), host, address);
  }
});

test("pushBranch refuses a remote that is not the configured repository, and a server that cannot open the pull request", async (t) => {
  const { origin, worktree, registryFile, request } = await createWorktreeFixture();
  const payload = { workspaceRoot: worktree, branchName: "fix/GEN-9-demo", workspaceId: "acme", repoId: "web", allowedRemoteHosts: ["local"] };
  const pushed = () => git(origin, ["for-each-ref", "--format=%(refname:short)", "refs/heads"]);
  await git(worktree, ["checkout", "-b", payload.branchName]);

  await assert.rejects(request("pushBranch", { ...payload, repoId: "other" }), /remote "origin" of the worktree is acme\/web, the configured repository is acme\/other/);
  await git(worktree, ["remote", "set-url", "--push", "origin", "https://user:hidden-word@example.invalid/stranger/web.git"]);
  await assert.rejects(request("pushBranch", payload), (error) => {
    assert.match(error.message, /is stranger\/web/, "the push address counts, not the fetch address");
    assert.doesNotMatch(error.message, /hidden-word/);
    return true;
  });
  await git(worktree, ["remote", "set-url", "--push", "origin", "https://user:hidden-word@git.example.invalid/acme/web.git"]);
  await assert.rejects(request("pushBranch", payload), (error) => {
    assert.match(error.message, /is on git\.example\.invalid, not on bitbucket\.org.*allowedRemoteHosts/);
    assert.doesNotMatch(error.message, /hidden-word/);
    return true;
  });
  await git(worktree, ["remote", "set-url", "--push", "origin", origin]);
  await assert.rejects(request("pushBranch", { ...payload, allowedRemoteHosts: [] }), /is on local, not on bitbucket\.org/);

  const incomplete = await startFakeAtlassian({}, { schemas: {} });
  t.after(() => incomplete.close());
  await writeFile(registryFile, `[mcp_servers.atlassian]\nurl = "${incomplete.url}"\n`);
  await assert.rejects(request("pushBranch", payload), (error) => error.code === "MCP_CONTRACT_MISMATCH");
  assert.equal(await pushed(), "main", "nothing was pushed");

  const server = await startFakeAtlassian();
  t.after(() => server.close());
  await writeFile(registryFile, `[mcp_servers.atlassian]\nurl = "${server.url}"\n`);
  assert.deepEqual(await request("pushBranch", payload), { branchName: payload.branchName, pushed: true });
  assert.deepEqual((await pushed()).split("\n").sort(), [payload.branchName, "main"]);
});
