import { realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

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

function requireWorkspaceRoot(payload, action) {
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
