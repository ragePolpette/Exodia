import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const maxDiffLength = 60000;
const maxBuffer = 10 * 1024 * 1024;

async function git(cwd, args) {
  const { stdout } = await execFileAsync("git", args, { cwd, windowsHide: true, maxBuffer });
  return stdout;
}

/** Paths changed since HEAD, relative to `cwd`. Returns null when `cwd` is not a readable git worktree. */
export async function listWorkspaceChanges(cwd) {
  try {
    const [tracked, untracked] = await Promise.all([
      git(cwd, ["diff", "--name-only", "--no-renames", "--relative", "-z", "HEAD"]),
      git(cwd, ["ls-files", "--others", "--exclude-standard", "-z"])
    ]);
    return [...new Set(`${tracked}${untracked}`.split("\0").filter(Boolean))];
  } catch {
    return null;
  }
}

/** Real diff for the reviewer, which has no command access. */
export async function readWorkspaceDiff(cwd) {
  const changedFiles = await listWorkspaceChanges(cwd);
  if (!changedFiles) {
    return null;
  }

  try {
    const diff = await git(cwd, ["diff", "--no-ext-diff", "--no-textconv", "--relative", "HEAD"]);
    return { changedFiles, diff: diff.slice(0, maxDiffLength), truncated: diff.length > maxDiffLength };
  } catch {
    return { changedFiles, diff: "", truncated: true };
  }
}
