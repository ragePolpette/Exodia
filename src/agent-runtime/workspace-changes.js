import { runGit } from "../process/run-git.js";

const maxDiffLength = 60000;

/** Paths changed since HEAD, relative to `cwd`. Returns null when `cwd` is not a readable git worktree. */
export async function listWorkspaceChanges(cwd) {
  try {
    const [tracked, untracked] = await Promise.all([
      runGit(cwd, ["diff", "--name-only", "--no-renames", "--ignore-submodules=dirty", "--relative", "-z", "HEAD"], { raw: true }),
      runGit(cwd, ["ls-files", "--others", "--exclude-standard", "-z"], { raw: true })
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
    // --text: the worktree may declare its own files binary, which would hide their content.
    const diff = await runGit(
      cwd,
      ["diff", "--text", "--no-ext-diff", "--no-textconv", "--no-renames", "--ignore-submodules=dirty", "--relative", "HEAD"],
      { raw: true }
    );
    return { changedFiles, diff: diff.slice(0, maxDiffLength), truncated: diff.length > maxDiffLength };
  } catch {
    return { changedFiles, diff: "", truncated: true };
  }
}
