import { describeMissingChecks } from "../execution/execution-service.js";
import { runGit } from "../process/run-git.js";
import { runLockHeldCode, withRunLock } from "../scheduling/run-lock.js";
import { VerificationService } from "../verification/verification-service.js";
import { fail, pass, warn } from "./check-result.js";
import { requestsRealExecution, resolveTargetRoot } from "./workspace-checks.js";

/** A commit needs a name and an address, and without them it fails after the work was paid for. */
export async function checkGitIdentity(config) {
  const report = requestsRealExecution(config) ? fail : warn;
  const root = resolveTargetRoot(config);
  const advice = "set user.name and user.email in the git configuration of the worktree or of this user";
  if (!root || !(await runGit(root, ["rev-parse", "--git-dir"]).catch(() => ""))) {
    return [];
  }
  try {
    for (const name of ["GIT_AUTHOR_IDENT", "GIT_COMMITTER_IDENT"]) {
      await runGit(root, ["var", name]);
    }
  } catch {
    return [report("git:identity", `git does not know who commits: ${advice}`)];
  }
  const isConfigured =
    process.env.GIT_COMMITTER_EMAIL || process.env.EMAIL || (await runGit(root, ["config", "user.email"]).catch(() => ""));
  return [
    isConfigured
      ? pass("git:identity", "git knows who commits")
      : warn("git:identity", `git makes up the address of the commits from the name of this computer: ${advice}`)
  ];
}

/** Puts away what the checks left in a worktree that was clean before them. */
async function putAwayLeftovers(root) {
  const left = await runGit(root, ["status", "--porcelain", "--untracked-files=all"]);
  if (!left) {
    return [];
  }
  const count = left.split("\n").length;
  const kept = await runGit(root, ["stash", "push", "--include-untracked", "-m", "exodia doctor: left by the checks"]).then(
    () => "they are in the git stash",
    () => "remove them, a dirty worktree is refused"
  );
  return [warn("checks", `the checks leave ${count} changed or new file(s) behind, ${kept}; let git ignore what they write`)];
}

async function runChecks(config, root) {
  const service = new VerificationService(config.verification, { runGitHooks: config.adapters?.bitbucket?.mcp?.runGitHooks === true });
  const where = `${await runGit(root, ["rev-parse", "--abbrev-ref", "HEAD"])} at ${await runGit(root, ["rev-parse", "--short", "HEAD"])}`;
  let problem;
  try {
    const item = { ticket: { key: "doctor" }, decision: {} };
    problem = (await service.runPreflightCommands({ item, workspaceRoot: root, payload: {}, executionMode: "real" }))?.reason;
  } catch (error) {
    problem = error.message;
  }
  return [
    problem
      ? warn("checks", `they do not pass without any change (${where}), so no ticket would get through: ${problem.replace(/\s+/g, " ")}`)
      : pass("checks", `they pass without any change (${where})`),
    ...(await putAwayLeftovers(root))
  ];
}

/** Runs the configured checks on the worktree as it is. `workspace` is the outcome of checkWorkspace. */
export async function checkTargetChecks(config, workspace) {
  const active = (config.verification?.preflightCommands ?? []).filter((command) => command?.enabled !== false);
  if (active.length === 0) {
    const missing = describeMissingChecks(config.verification);
    const report = missing && requestsRealExecution(config) ? fail : warn;
    return [report("checks", missing || "verification.allowNoChecks: Exodia opens pull requests without running any check")];
  }
  if (workspace.status !== "pass") {
    return [warn("checks", "not tried: they need a clean worktree")];
  }
  try {
    return await withRunLock(config.scheduling.lockFile, () => runChecks(config, resolveTargetRoot(config)));
  } catch (error) {
    return [warn("checks", error.code === runLockHeldCode ? "not tried: Exodia is at work in the worktree" : `not tried: ${error.message}`)];
  }
}
