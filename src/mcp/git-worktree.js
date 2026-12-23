import { existsSync } from "node:fs";
import { realpath, rm } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { describeCommittedLinks } from "../process/read-change.js";
import { isInsidePaths, listChangedPaths, runGit } from "../process/run-git.js";
import { McpToolError } from "./tool-call.js";

const exodiaRepositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const worktreeActions = new Set([
  "inspectWorktree",
  "listRemoteRefs",
  "prepareWorktree",
  "createBranch",
  "checkoutPullRequestBranch",
  "checkoutBranch",
  "createCommit",
  "pushBranch",
  "resetWorkspace",
  "stashInterruptedWork"
]);
const maxBranchSuffix = 50;
const lockPollMs = 200;
const defaultStaleLockWaitMs = 5000;

function gitError(code, message, cause) {
  const error = new Error(message, cause ? { cause } : undefined);
  error.code = code;
  return error;
}

/** Runs a command that talks to the remote, so that the caller can tell an outage from a problem of the ticket. */
async function runRemoteGit(workspaceRoot, args, options) {
  try {
    return await runGit(workspaceRoot, args, options);
  } catch (error) {
    // "rejected": the branch holds other commits. "remote rejected": a hook or a rule of the server said no.
    const refusal = args[0] === "push" ? /\[(remote )?rejected\]/.exec(`${error.stderr ?? ""}`) : null;
    const refusalCode = refusal?.[1] ? "GIT_PUSH_DECLINED" : "GIT_PUSH_REJECTED";
    throw gitError(refusal ? refusalCode : "GIT_REMOTE_FAILED", error.message, error);
  }
}

export function requireWorkspaceRoot(payload, action) {
  const workspaceRoot = `${payload.workspaceRoot ?? ""}`.trim();
  if (!workspaceRoot) {
    throw new Error(
      `Bitbucket bridge action ${action} requires payload.workspaceRoot; refusing to fall back to the current directory`
    );
  }

  return path.resolve(workspaceRoot);
}

function requireRefName(value, label) {
  const ref = `${value ?? ""}`.trim();
  if (!ref || ref.startsWith("-") || /\s|\.\.|[~^:?*[\\]/.test(ref)) {
    throw new Error(`Bitbucket bridge received an invalid ${label}: "${ref}"`);
  }

  return ref;
}

async function canonicalPath(value) {
  const resolved = await realpath(value).catch(() => path.resolve(value));
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

async function assertTicketWorktree(workspaceRoot) {
  const topLevel = await runGit(workspaceRoot, ["rev-parse", "--show-toplevel"]);
  if ((await canonicalPath(topLevel)) === (await canonicalPath(exodiaRepositoryRoot))) {
    throw new Error("Refusing to run worktree git operations on the Exodia repository itself");
  }

  return topLevel;
}

async function assertCleanWorktree(workspaceRoot) {
  const status = await runGit(workspaceRoot, ["status", "--porcelain", "--untracked-files=all", "--ignore-submodules=dirty"]);
  if (status) {
    throw gitError(
      "GIT_WORKTREE_DIRTY",
      `Ticket worktree ${workspaceRoot} has uncommitted changes; aborting before touching it`
    );
  }
}

/** The last two segments of a remote: <workspace>/<repository> in https, ssh and local addresses alike. */
export function parseRemoteRepository(address) {
  const segments = `${address ?? ""}`.trim().replace(/[?#].*$/, "").split(/[\\/:]+/).filter(Boolean);
  return segments.slice(-2).join("/").replace(/\.git$/i, "").toLowerCase();
}

const bitbucketHosts = ["bitbucket.org", "altssh.bitbucket.org"];

/** The host of a remote, or "local" for a folder of this computer. */
export function parseRemoteHost(address) {
  const text = `${address ?? ""}`.trim();
  if (/^file:/i.test(text)) {
    return "local";
  }
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(text)) {
    return URL.canParse(text) ? new URL(text).hostname.toLowerCase() : "";
  }
  // git@host:path. A single letter before the colon is a Windows drive.
  const host = /^(?:[^@/\\]+@)?([^:/\\]{2,}):/.exec(text)?.[1];
  return host ? host.toLowerCase() : "local";
}

/** The pull request is opened in the configured repository: the branch must not be pushed to another one. */
export async function assertRemoteRepository(workspaceRoot, { workspaceId, repoId, allowedHosts = [] }) {
  const configured = `${workspaceId}/${repoId}`;
  const addresses = (await runGit(workspaceRoot, ["remote", "get-url", "--push", "--all", "origin"])).split(/\r?\n/);
  // Only the parts are named: the address itself may carry credentials.
  const other = addresses.map(parseRemoteRepository).find((name) => name !== configured.toLowerCase());
  if (other !== undefined) {
    throw new McpToolError(
      "remote_mismatch",
      `refusing to push: the remote "origin" of the worktree is ${other || "not readable"}, the configured repository is ${configured} (adapters.bitbucket.mcp.workspaceId and repoId)`
    );
  }
  const hosts = [...bitbucketHosts, ...allowedHosts.map((host) => `${host}`.toLowerCase())];
  const strange = addresses.map(parseRemoteHost).find((host) => !hosts.includes(host));
  if (strange !== undefined) {
    throw new McpToolError(
      "remote_mismatch",
      `refusing to push: the remote "origin" of the worktree is on ${strange || "an unreadable host"}, not on bitbucket.org; if that is right, for example an alias of ~/.ssh/config, add "${strange}" to adapters.bitbucket.mcp.allowedRemoteHosts`
    );
  }
}

function normalizeAllowedPaths(values) {
  return (Array.isArray(values) ? values : [])
    .map((value) => `${value ?? ""}`.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, ""))
    .filter((value) => value && !value.startsWith("/") && !value.split("/").includes(".."));
}

function requireCommit(value, label) {
  const commit = `${value ?? ""}`.trim();
  if (commit && !/^[0-9a-f]{7,64}$/i.test(commit)) {
    throw new Error(`Bitbucket bridge received an invalid ${label}: "${commit}"`);
  }
  return commit;
}

async function resolveCommit(workspaceRoot, revision) {
  return runGit(workspaceRoot, ["rev-parse", "--verify", "--quiet", `${revision}^{commit}`]).catch(() => "");
}

async function readCurrentBranch(workspaceRoot) {
  return runGit(workspaceRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
}

/** Commits Exodia did not make were not seen by any check: they are neither built upon nor pushed. */
async function assertHead(workspaceRoot, { branchName, expectedHead }) {
  const [head, currentBranch] = await Promise.all([
    resolveCommit(workspaceRoot, "HEAD"),
    readCurrentBranch(workspaceRoot)
  ]);
  if (head !== expectedHead || currentBranch !== branchName) {
    throw gitError(
      "GIT_UNEXPECTED_COMMITS",
      `the branch moved during the work: expected ${branchName} at ${expectedHead.slice(0, 12)}, found ${currentBranch} at ${head.slice(0, 12)}`
    );
  }
}

async function fetchBranch(workspaceRoot, branchName) {
  await runRemoteGit(workspaceRoot, [
    "fetch",
    "origin",
    `+refs/heads/${branchName}:refs/remotes/origin/${branchName}`
  ]);
}

/** Commits of `revision` that `knownRefs` do not contain stay reachable through a ref of Exodia. */
async function backUpCommits(workspaceRoot, revision, name, knownRefs) {
  if (!(await resolveCommit(workspaceRoot, revision))) {
    return "";
  }
  const unknown = await runGit(workspaceRoot, ["rev-list", "--max-count=1", revision, "--not", ...knownRefs]);
  if (!unknown) {
    return "";
  }

  const backupRef = `refs/exodia/backup/${name}-${new Date().toISOString().replace(/[^0-9]/g, "")}`;
  await runGit(workspaceRoot, ["update-ref", backupRef, unknown]);
  return backupRef;
}

/** Exodia leaves the worktree without a branch, and a commit somebody makes there belongs to none. */
async function backUpDetachedCommits(workspaceRoot) {
  return (await readCurrentBranch(workspaceRoot)) === "HEAD"
    ? backUpCommits(workspaceRoot, "HEAD", "detached", ["--branches", "--tags", "--remotes", "--glob=refs/exodia/backup/*"])
    : "";
}

async function checkOutFrom(workspaceRoot, branchName, startPoint) {
  const detachedRef = await backUpDetachedCommits(workspaceRoot);
  // checkout -B moves a branch of that name, whatever is on it.
  const branchRef = await backUpCommits(workspaceRoot, `refs/heads/${branchName}`, branchName, ["--remotes=origin"]);
  const backupRef = [detachedRef, branchRef].filter(Boolean).join(", ");
  await runGit(workspaceRoot, ["checkout", "--no-track", "-B", branchName, startPoint]);
  return {
    branchName,
    commitSha: await resolveCommit(workspaceRoot, "HEAD"),
    ...(backupRef ? { backupRef } : {})
  };
}

/** Every branch and tag of the remote with its object. Fetches nothing. */
async function listRemoteRefs(workspaceRoot) {
  const listed = await runRemoteGit(workspaceRoot, ["ls-remote", "--heads", "--tags", "--refs", "origin"]);
  const entries = listed.split(/\r?\n/).filter(Boolean).map((line) => line.split("\t"));
  return Object.fromEntries(entries.map(([objectName, ref]) => [ref, objectName]));
}

/** The branch of an earlier pull request may still be there: its name is not reused. */
async function findFreeBranchName(workspaceRoot, branchName) {
  const listed = await runRemoteGit(workspaceRoot, ["ls-remote", "--heads", "origin", `refs/heads/${branchName}*`]);
  const taken = new Set(listed.split(/\r?\n/).map((line) => line.split("\t")[1]));
  for (let suffix = 1; suffix <= maxBranchSuffix; suffix += 1) {
    const candidate = suffix === 1 ? branchName : `${branchName}-${suffix}`;
    if (!taken.has(`refs/heads/${candidate}`)) {
      return candidate;
    }
  }
  throw new Error(`Too many branches named ${branchName} on the remote`);
}

async function commitAllowedChanges(workspaceRoot, payload) {
  const allowedPaths = normalizeAllowedPaths(payload.allowedPaths);
  if (allowedPaths.length === 0) {
    throw new Error("createCommit requires a non-empty allowedPaths list; refusing to stage the whole worktree");
  }

  const expectedHead = requireCommit(payload.expectedHead, "expected commit");
  if (expectedHead) {
    await assertHead(workspaceRoot, { branchName: payload.branchName, expectedHead });
  }
  // Whatever tests or tools staged on their own is taken out first: only the paths below are committed.
  await runGit(workspaceRoot, ["reset", "--quiet"]);
  const changedPaths = await listChangedPaths(workspaceRoot);
  const ignoredPaths = changedPaths.filter((entry) => !isInsidePaths(entry, allowedPaths));
  const pathsToStage = changedPaths.filter((entry) => isInsidePaths(entry, allowedPaths));

  if (pathsToStage.length > 0) {
    await runGit(workspaceRoot, ["--literal-pathspecs", "add", "-A", "--", ...pathsToStage]);
  }

  const committedPaths = (
    await runGit(workspaceRoot, ["diff", "--cached", "--name-only", "--no-renames", "-z"], { raw: true })
  )
    .split("\0")
    .filter(Boolean);
  if (committedPaths.length === 0) {
    return {
      commitSha: await resolveCommit(workspaceRoot, "HEAD"),
      skipped: true,
      committedPaths: [],
      ignoredPaths
    };
  }
  assertInsideAllowlist(committedPaths, allowedPaths);
  await assertNoLinks(workspaceRoot, ["--cached"]);

  await runGit(workspaceRoot, ["commit", "-m", `${payload.commitMessage ?? ""}`], { hooks: payload.runGitHooks === true });
  return {
    commitSha: await resolveCommit(workspaceRoot, "HEAD"),
    committedPaths,
    ignoredPaths
  };
}

function assertInsideAllowlist(paths, allowedPaths) {
  const outside = paths.filter((entry) => !isInsidePaths(entry, allowedPaths));
  if (outside.length > 0) {
    throw gitError("GIT_PATHS_OUTSIDE_ALLOWLIST", `changed paths outside allowlist: ${outside.join(", ")}`);
  }
}

async function assertNoLinks(workspaceRoot, range) {
  const problem = await describeCommittedLinks(workspaceRoot, range);
  if (problem) {
    throw gitError("GIT_LINKS_NOT_ALLOWED", problem);
  }
}

/** The last guard: whatever happened before, only one commit inside the allowed paths leaves the machine. */
async function assertPushable(workspaceRoot, { commitSha, startSha, allowedPaths }) {
  const parent = await resolveCommit(workspaceRoot, `${commitSha}^`);
  if (parent !== startSha) {
    throw gitError("GIT_UNEXPECTED_COMMITS", `commit ${commitSha.slice(0, 12)} does not follow ${startSha.slice(0, 12)}`);
  }
  const changed = await runGit(
    workspaceRoot,
    ["diff", "--name-only", "--no-renames", "-z", `${startSha}..${commitSha}`],
    { raw: true }
  );
  assertInsideAllowlist(changed.split("\0").filter(Boolean), normalizeAllowedPaths(allowedPaths));
  await assertNoLinks(workspaceRoot, [`${startSha}..${commitSha}`]);
}

async function pushBranch(workspaceRoot, payload) {
  const branchName = requireRefName(payload.branchName, "branch name");
  const commitSha = requireCommit(payload.commitSha, "commit");
  const startSha = requireCommit(payload.startSha, "start commit");
  const hooks = payload.runGitHooks === true;
  if (!commitSha) {
    await runRemoteGit(workspaceRoot, ["push", "-u", "origin", branchName], { hooks });
    return { branchName, pushed: true };
  }

  if (startSha) {
    await assertPushable(workspaceRoot, { commitSha, startSha, allowedPaths: payload.allowedPaths });
  }
  if (payload.resume === true && (await isOnRemote(workspaceRoot, branchName, commitSha))) {
    return { branchName, pushed: true, commitSha, alreadyPushed: true };
  }
  await runRemoteGit(workspaceRoot, ["push", "origin", `${commitSha}:refs/heads/${branchName}`], { hooks });
  return { branchName, pushed: true, commitSha };
}

/** An earlier push may have arrived although nobody was left to hear about it. */
async function isOnRemote(workspaceRoot, branchName, commitSha) {
  const listed = await runRemoteGit(workspaceRoot, ["ls-remote", "--heads", "origin", `refs/heads/${branchName}`]);
  if (!listed) {
    return false;
  }
  await fetchBranch(workspaceRoot, branchName);
  return runGit(workspaceRoot, ["merge-base", "--is-ancestor", commitSha, `refs/remotes/origin/${branchName}`]).then(
    () => true,
    () => false
  );
}

/** Only for the run that recovers a dead one: a git process that was killed leaves its lock behind. */
async function removeStaleIndexLock(workspaceRoot, waitMs) {
  const lockFile = path.resolve(workspaceRoot, await runGit(workspaceRoot, ["rev-parse", "--git-path", "index.lock"]));
  const deadline = Date.now() + waitMs;
  // A git command of the dead run may still be at work: it gets the time to finish.
  while (existsSync(lockFile)) {
    if (Date.now() >= deadline) {
      await rm(lockFile, { force: true });
      return true;
    }
    await delay(lockPollMs);
  }
  return false;
}

async function stashInterruptedWork(workspaceRoot, payload) {
  // A run that died while it prepared the worktree had no branch of its own yet.
  const branchName = payload.checkedOut && !payload.branchName ? "" : requireRefName(payload.branchName, "branch name");
  const removedLock = await removeStaleIndexLock(workspaceRoot, Number(payload.staleLockWaitMs ?? defaultStaleLockWaitMs));
  const currentBranch = await readCurrentBranch(workspaceRoot);
  // Before the first checkout only the ticket branch is surely Exodia's; after it, also where it came from.
  const ownBranches = [branchName, ...(payload.checkedOut ? ["HEAD", payload.previousBranch] : [])];
  const dirty = (await listChangedPaths(workspaceRoot)).length > 0;
  if (!dirty || !ownBranches.filter(Boolean).includes(currentBranch)) {
    return { stashed: false, currentBranch, dirty, removedLock };
  }

  // Kept in the stash instead of deleted: someone may have edited the files after the interruption.
  await runGit(workspaceRoot, ["stash", "push", "--include-untracked", "-m", `exodia: interrupted work on ${branchName || currentBranch}`]);
  return { stashed: true, currentBranch, dirty: false, removedLock };
}

export async function handleGitWorktreeAction(action, payload) {
  if (!worktreeActions.has(action)) {
    return undefined;
  }

  const workspaceRoot = requireWorkspaceRoot(payload, action);
  await assertTicketWorktree(workspaceRoot);

  if (action === "inspectWorktree") {
    await assertCleanWorktree(workspaceRoot);
    return { currentBranch: await readCurrentBranch(workspaceRoot) };
  }

  if (action === "listRemoteRefs") {
    return { refs: await listRemoteRefs(workspaceRoot) };
  }

  if (action === "prepareWorktree") {
    const baseBranch = requireRefName(payload.baseBranch, "base branch");
    await assertCleanWorktree(workspaceRoot);
    await fetchBranch(workspaceRoot, baseBranch);
    const backupRef = await backUpDetachedCommits(workspaceRoot);
    // Detached, so that no local branch of a person is moved.
    await runGit(workspaceRoot, ["checkout", "--detach", `refs/remotes/origin/${baseBranch}`]);
    return { baseBranch, commitSha: await resolveCommit(workspaceRoot, "HEAD"), ...(backupRef ? { backupRef } : {}) };
  }

  if (action === "createBranch") {
    const requestedName = requireRefName(payload.branchName, "branch name");
    const baseBranch = requireRefName(payload.baseBranch, "base branch");
    await assertCleanWorktree(workspaceRoot);
    await fetchBranch(workspaceRoot, baseBranch);
    const branchName = payload.avoidExisting ? await findFreeBranchName(workspaceRoot, requestedName) : requestedName;
    return { baseBranch, ...(await checkOutFrom(workspaceRoot, branchName, `refs/remotes/origin/${baseBranch}`)) };
  }

  if (action === "checkoutPullRequestBranch") {
    const branchName = requireRefName(payload.branchName, "branch name");
    const baseBranch = requireRefName(payload.baseBranch, "base branch");
    if (branchName === baseBranch) {
      throw new Error(`Refusing to work on the base branch ${baseBranch} as a pull request branch`);
    }
    await assertCleanWorktree(workspaceRoot);
    // The remote branch is the truth: a reviewer may have pushed to it since the last round.
    await fetchBranch(workspaceRoot, branchName);
    return checkOutFrom(workspaceRoot, branchName, `refs/remotes/origin/${branchName}`);
  }

  if (action === "stashInterruptedWork") {
    return stashInterruptedWork(workspaceRoot, payload);
  }

  if (action === "checkoutBranch") {
    const branchName = requireRefName(payload.branchName, "branch name");
    await assertCleanWorktree(workspaceRoot);
    await runGit(workspaceRoot, ["checkout", branchName]);
    return { branchName, workspaceRoot };
  }

  if (action === "createCommit") {
    return commitAllowedChanges(workspaceRoot, payload);
  }

  if (action === "resetWorkspace") {
    const commitSha = requireCommit(payload.commitSha, "commit");
    // Only the ticket branch goes back to where it started: a branch of a person is never moved.
    const movesBranch = commitSha && (await readCurrentBranch(workspaceRoot)) === payload.branchName;
    await runGit(workspaceRoot, ["reset", "--hard", ...(movesBranch ? [commitSha] : [])]);
    // Twice -f: a repository created by a test run would otherwise stay and keep the worktree dirty.
    await runGit(workspaceRoot, ["clean", "-ffd"]);
    if (payload.baseBranch) {
      const baseBranch = requireRefName(payload.baseBranch, "base branch");
      await runGit(workspaceRoot, ["checkout", "--detach", `refs/remotes/origin/${baseBranch}`]);
    }
    return { workspaceRoot, reset: true };
  }

  return pushBranch(workspaceRoot, payload);
}
