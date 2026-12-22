import { realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { McpToolError } from "./tool-call.js";

const execFileAsync = promisify(execFile);
const exodiaRepositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

async function runGit(workspaceRoot, args, { raw = false } = {}) {
  const { stdout } = await execFileAsync("git", args, {
    cwd: workspaceRoot,
    windowsHide: true,
    maxBuffer: 10 * 1024 * 1024
  });
  return raw ? stdout : stdout.trim();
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
  const status = await runGit(workspaceRoot, ["status", "--porcelain", "--untracked-files=all"]);
  if (status) {
    throw new Error(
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

export function parsePorcelainZ(output) {
  const tokens = `${output ?? ""}`.split("\0").filter(Boolean);
  const paths = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const entry = tokens[index];
    const status = entry.slice(0, 2);
    paths.push(entry.slice(3));
    if (status[0] === "R" || status[0] === "C") {
      index += 1;
      if (tokens[index]) {
        paths.push(tokens[index]);
      }
    }
  }

  return [...new Set(paths.map((entry) => entry.replace(/\\/g, "/")))];
}

function normalizeAllowedPaths(values) {
  return (Array.isArray(values) ? values : [])
    .map((value) => `${value ?? ""}`.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, ""))
    .filter((value) => value && !value.startsWith("/") && !value.split("/").includes(".."));
}

function isAllowedPath(entry, allowedPaths) {
  return allowedPaths.some((prefix) => entry === prefix || entry.startsWith(`${prefix}/`));
}

async function commitAllowedChanges(workspaceRoot, payload) {
  const allowedPaths = normalizeAllowedPaths(payload.allowedPaths);
  if (allowedPaths.length === 0) {
    throw new Error("createCommit requires a non-empty allowedPaths list; refusing to stage the whole worktree");
  }

  const changedPaths = parsePorcelainZ(
    await runGit(workspaceRoot, ["status", "--porcelain", "-z", "--untracked-files=all"], { raw: true })
  );
  const committedPaths = changedPaths.filter((entry) => isAllowedPath(entry, allowedPaths));
  const ignoredPaths = changedPaths.filter((entry) => !isAllowedPath(entry, allowedPaths));

  if (committedPaths.length > 0) {
    await runGit(workspaceRoot, ["add", "-A", "--", ...committedPaths]);
  }

  const staged = await runGit(workspaceRoot, ["diff", "--cached", "--name-only"]);
  if (!staged) {
    return {
      commitSha: await runGit(workspaceRoot, ["rev-parse", "HEAD"]),
      skipped: true,
      committedPaths: [],
      ignoredPaths
    };
  }

  await runGit(workspaceRoot, ["commit", "-m", `${payload.commitMessage ?? ""}`]);
  return {
    commitSha: await runGit(workspaceRoot, ["rev-parse", "HEAD"]),
    committedPaths,
    ignoredPaths
  };
}

export async function handleGitWorktreeAction(action, payload) {
  if (action === "createBranch") {
    const workspaceRoot = requireWorkspaceRoot(payload, action);
    const branchName = requireRefName(payload.branchName, "branch name");
    const baseBranch = requireRefName(payload.baseBranch, "base branch");
    await assertTicketWorktree(workspaceRoot);
    await assertCleanWorktree(workspaceRoot);
    await runGit(workspaceRoot, ["fetch", "origin", baseBranch]);
    await runGit(workspaceRoot, ["checkout", "-B", branchName, `origin/${baseBranch}`]);
    return {
      branchName,
      baseBranch
    };
  }

  if (action === "checkoutPullRequestBranch") {
    const workspaceRoot = requireWorkspaceRoot(payload, action);
    const branchName = requireRefName(payload.branchName, "branch name");
    const baseBranch = requireRefName(payload.baseBranch, "base branch");
    if (branchName === baseBranch) {
      throw new Error(`Refusing to work on the base branch ${baseBranch} as a pull request branch`);
    }
    await assertTicketWorktree(workspaceRoot);
    await assertCleanWorktree(workspaceRoot);
    // The remote branch is the truth: a reviewer may have pushed to it since the last round.
    await runGit(workspaceRoot, ["fetch", "origin", `+refs/heads/${branchName}:refs/remotes/origin/${branchName}`]);
    await runGit(workspaceRoot, ["checkout", "-B", branchName, `origin/${branchName}`]);
    return {
      branchName,
      commitSha: await runGit(workspaceRoot, ["rev-parse", "HEAD"])
    };
  }

  if (action === "stashInterruptedWork") {
    const workspaceRoot = requireWorkspaceRoot(payload, action);
    const branchName = requireRefName(payload.branchName, "branch name");
    await assertTicketWorktree(workspaceRoot);
    const currentBranch = await runGit(workspaceRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
    const status = await runGit(workspaceRoot, ["status", "--porcelain", "--untracked-files=all"]);
    if (currentBranch !== branchName || !status) {
      return { stashed: false, currentBranch };
    }

    // Kept in the stash instead of deleted: someone may have edited the files after the interruption.
    await runGit(workspaceRoot, ["stash", "push", "--include-untracked", "-m", `exodia: interrupted work on ${branchName}`]);
    return { stashed: true, currentBranch };
  }

  if (action === "checkoutBranch") {
    const workspaceRoot = requireWorkspaceRoot(payload, action);
    const branchName = requireRefName(payload.branchName, "branch name");
    await assertTicketWorktree(workspaceRoot);
    await assertCleanWorktree(workspaceRoot);
    await runGit(workspaceRoot, ["checkout", branchName]);
    return {
      branchName,
      workspaceRoot
    };
  }

  if (action === "createCommit") {
    const workspaceRoot = requireWorkspaceRoot(payload, action);
    await assertTicketWorktree(workspaceRoot);
    return commitAllowedChanges(workspaceRoot, payload);
  }

  if (action === "resetWorkspace") {
    const workspaceRoot = requireWorkspaceRoot(payload, action);
    await assertTicketWorktree(workspaceRoot);
    await runGit(workspaceRoot, ["reset", "--hard"]);
    await runGit(workspaceRoot, ["clean", "-fd"]);
    return {
      workspaceRoot,
      reset: true
    };
  }

  if (action === "pushBranch") {
    const workspaceRoot = requireWorkspaceRoot(payload, action);
    const branchName = requireRefName(payload.branchName, "branch name");
    await assertTicketWorktree(workspaceRoot);
    await runGit(workspaceRoot, ["push", "-u", "origin", branchName]);
    return {
      branchName,
      pushed: true
    };
  }

  return undefined;
}
