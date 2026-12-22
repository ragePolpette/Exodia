import { existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { looksLikeAccount } from "../interaction/interaction-contracts.js";
import { runGit } from "../process/run-git.js";
import { fail, pass, warn } from "./check-result.js";

const exodiaRepositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

async function canonicalPath(value) {
  const resolved = await realpath(value).catch(() => path.resolve(value));
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function requestsRealExecution(config = {}) {
  return config.execution?.enabled !== false && (config.execution?.dryRun ?? config.dryRun) === false;
}

export async function checkGit() {
  try {
    return pass("git", await runGit(process.cwd(), ["--version"]));
  } catch (error) {
    return fail("git", `git is not available: ${error.message}`);
  }
}

export async function checkWorkspace(config, { repositoryRoot = exodiaRepositoryRoot } = {}) {
  const real = requestsRealExecution(config);
  const executionRoot = config.execution?.workspaceRoot || config.adapters?.bitbucket?.mcp?.workspaceRoot || "";
  const runtimeRoot = config.agentRuntime?.workspaceRoot || "";
  const workspaceRoot = executionRoot || runtimeRoot;
  const usesWorktree = real || (config.agentRuntime?.enabled && config.agentRuntime.provider === "claude-code");

  if (!workspaceRoot) {
    return usesWorktree
      ? fail("workspace", "set execution.workspaceRoot and agentRuntime.workspaceRoot to the target worktree")
      : warn("workspace", "no target worktree configured");
  }
  if (executionRoot && runtimeRoot && (await canonicalPath(executionRoot)) !== (await canonicalPath(runtimeRoot))) {
    return fail("workspace", "execution.workspaceRoot and agentRuntime.workspaceRoot point to different directories");
  }

  const report = usesWorktree ? fail : warn;
  if (!existsSync(workspaceRoot)) {
    return report("workspace", `${workspaceRoot} does not exist`);
  }

  let topLevel;
  let changes;
  try {
    topLevel = await runGit(workspaceRoot, ["rev-parse", "--show-toplevel"]);
    changes = await runGit(workspaceRoot, ["status", "--porcelain", "--untracked-files=all"]);
  } catch (error) {
    return report("workspace", `${workspaceRoot} is not a readable git worktree: ${error.message.split("\n")[0]}`);
  }

  if ((await canonicalPath(topLevel)) === (await canonicalPath(repositoryRoot))) {
    return fail("workspace", "the target worktree is the Exodia repository itself");
  }
  if (changes) {
    const detail = `${workspaceRoot} has ${changes.split("\n").length} uncommitted change(s)`;
    return real ? fail("workspace", `${detail}; real execution refuses a dirty worktree`) : warn("workspace", detail);
  }
  return pass("workspace", `${workspaceRoot} is a clean git worktree`);
}

export function checkExecutionPolicies(config = {}) {
  if (!requestsRealExecution(config)) {
    return [pass("policies", "dry run: nothing is written, pushed or opened")];
  }

  const { execution = {}, verification = {}, adapters = {}, workflow = {}, interaction = {}, agentRuntime = {}, followUp = {} } = config;
  const isEmpty = (value) => !Array.isArray(value) || value.length === 0;
  const pathPrefixes = Object.values(verification.allowedPathPrefixesByRepo ?? {});
  const needsResponders = interaction.enabled || (workflow.humanApprovalPolicy ?? "skip") !== "skip";
  const hasNames = (value) => !isEmpty(value) && !value.every(looksLikeAccount);
  const problems = [
    adapters.bitbucket?.kind !== "mcp" && 'adapters.bitbucket.kind must be "mcp"',
    execution.trustLevel !== "mcp-write" && 'execution.trustLevel must be "mcp-write"',
    !execution.allowRealPrs && "execution.allowRealPrs must be true",
    execution.allowMerge && "execution.allowMerge must stay false",
    (pathPrefixes.length === 0 || pathPrefixes.every(isEmpty)) && "verification.allowedPathPrefixesByRepo is empty",
    isEmpty(verification.allowedCommandPrefixes) && "verification.allowedCommandPrefixes is empty",
    verification.enabled === false && "verification.enabled is false"
  ].filter(Boolean);
  const suggestions = [
    isEmpty(execution.allowedRepositories) && "execution.allowedRepositories is empty, any repository is accepted",
    isEmpty(execution.allowedBaseBranches) && "execution.allowedBaseBranches is empty, any base branch is accepted",
    needsResponders && isEmpty(interaction.allowedResponders) && "interaction.allowedResponders is empty, no human answer will be accepted",
    followUp.enabled && isEmpty(followUp.allowedReviewers) &&
      "followUp.allowedReviewers is empty, review comments will be ignored (use account ids; display names only if the Bitbucket server sends nothing else)",
    needsResponders && hasNames(interaction.allowedResponders) &&
      "interaction.allowedResponders holds a display name (neither an email address nor an account id): where the source sends no account, anybody can take that name and approve work",
    followUp.enabled && hasNames(followUp.allowedReviewers) &&
      "followUp.allowedReviewers holds a display name: while the Bitbucket server sends no account ids, anybody who can comment on a pull request can take that name and give Exodia work",
    !agentRuntime.budget?.maxUsdPerRun && "agentRuntime.budget.maxUsdPerRun is 0, spending is not limited"
  ].filter(Boolean);

  return [
    ...problems.map((detail) => fail("policies", detail)),
    ...suggestions.map((detail) => warn("policies", detail)),
    ...(problems.length === 0 ? [pass("policies", "real execution policies are present")] : [])
  ];
}
