import { existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findTargetPolicyProblems } from "../execution/execution-service.js";
import { looksLikeAccount, looksLikeAccountId } from "../interaction/interaction-contracts.js";
import { assertRemoteRepository } from "../mcp/git-worktree.js";
import { assertGitVersion, runGit } from "../process/run-git.js";
import { fail, pass, warn } from "./check-result.js";

const exodiaRepositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

async function canonicalPath(value) {
  const resolved = await realpath(value).catch(() => path.resolve(value));
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function requestsRealExecution(config = {}) {
  return config.execution?.enabled !== false && (config.execution?.dryRun ?? config.dryRun) === false;
}

export function resolveTargetRoot({ execution, agentRuntime, adapters }) {
  return execution?.workspaceRoot || adapters?.bitbucket?.mcp?.workspaceRoot || agentRuntime?.workspaceRoot || "";
}

export async function checkGit() {
  try {
    const version = await runGit(process.cwd(), ["--version"]);
    assertGitVersion(version);
    return pass("git", version);
  } catch (error) {
    return fail("git", error.message);
  }
}

export async function checkWorkspace(config, { repositoryRoot = exodiaRepositoryRoot } = {}) {
  const real = requestsRealExecution(config);
  const executionRoot = config.execution?.workspaceRoot || config.adapters?.bitbucket?.mcp?.workspaceRoot || "";
  const runtimeRoot = config.agentRuntime?.workspaceRoot || "";
  const workspaceRoot = resolveTargetRoot(config);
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
  const remoteProblem = await findRemoteProblem(config, workspaceRoot);
  return remoteProblem ? report("workspace", remoteProblem) : pass("workspace", `${workspaceRoot} is a clean git worktree`);
}

/** The same check as before every push, but before anything was paid for. */
async function findRemoteProblem({ adapters = {} }, workspaceRoot) {
  const { workspaceId, repoId, allowedRemoteHosts } = adapters.bitbucket?.mcp ?? {};
  if (adapters.bitbucket?.kind !== "mcp" || !workspaceId || !repoId) {
    return "";
  }
  try {
    await assertRemoteRepository(workspaceRoot, { workspaceId, repoId, allowedHosts: allowedRemoteHosts });
    return "";
  } catch (error) {
    return error.message.split("\n")[0];
  }
}

const slackIdPattern = /^[UW][A-Z0-9]{6,}$/;

export function checkExecutionPolicies(config = {}) {
  const { execution = {}, verification = {}, adapters = {}, workflow = {}, interaction = {}, agentRuntime = {}, followUp = {} } = config;
  // Also in a dry run, which these lists stop as well.
  const targetProblems = execution.enabled
    ? findTargetPolicyProblems(execution, {
        repository: (adapters.bitbucket?.kind === "mock" && adapters.bitbucket.mock?.repository) || adapters.bitbucket?.mcp?.repoId,
        baseBranch: execution.baseBranch
      })
    : [];
  if (!requestsRealExecution(config)) {
    return targetProblems.length > 0
      ? targetProblems.map((detail) => fail("policies", detail))
      : [pass("policies", "dry run: nothing is written, pushed or opened")];
  }

  const isEmpty = (value) => !Array.isArray(value) || value.length === 0;
  const pathPrefixes = Object.values(verification.allowedPathPrefixesByRepo ?? {});
  const needsResponders = interaction.enabled || (workflow.humanApprovalPolicy ?? "skip") !== "skip";
  const namesInsteadOfIds = (followUp.allowedReviewers ?? []).filter((entry) => !looksLikeAccountId(entry));
  const namedResponders = (interaction.allowedResponders ?? []).filter(
    (entry) => !looksLikeAccount(entry) && !slackIdPattern.test(entry)
  );
  const problems = [
    ...targetProblems,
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
    needsResponders && namedResponders.length > 0 &&
      `interaction.allowedResponders contains ${namedResponders.length} value(s) that are no account id or email address: in a ticket nobody is recognized by name`,
    followUp.enabled && isEmpty(followUp.allowedReviewers) &&
      "followUp.allowedReviewers is empty, review comments will be ignored (list the Atlassian account ids of the reviewers)",
    followUp.enabled && namesInsteadOfIds.length > 0 &&
      `followUp.allowedReviewers contains ${namesInsteadOfIds.length} value(s) that are no account id or uuid: names and email addresses are never accepted there`,
    !agentRuntime.budget?.maxUsdPerRun && "agentRuntime.budget.maxUsdPerRun is 0, spending is not limited"
  ].filter(Boolean);

  return [
    ...problems.map((detail) => fail("policies", detail)),
    ...suggestions.map((detail) => warn("policies", detail)),
    ...(problems.length === 0 ? [pass("policies", "real execution policies are present")] : [])
  ];
}
