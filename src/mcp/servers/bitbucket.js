import { handleGitWorktreeAction } from "../git-worktree.js";
import { McpToolError, unwrapToolResult } from "../tool-call.js";

// Limits enforced by llm-bitbucket-mcp (src/lib/tool-policy.js).
const maxTitleLength = 200;
const maxDescriptionLength = 10000;
const truncationNote = "\n\n[description truncated by Exodia]";

function clampText(value, maxLength, suffix = "...") {
  const text = `${value ?? ""}`;
  return text.length > maxLength ? `${text.slice(0, maxLength - suffix.length).trimEnd()}${suffix}` : text;
}

// The server falls back to its default repository when repository_id is missing. Exodia always
// names the configured repository, so a pull request can never land in another one.
function repositorySelector(payload) {
  const repositoryId = `${payload.repositoryId || payload.repository || ""}`.trim();
  return repositoryId ? { repository_id: repositoryId } : {};
}

export function buildFindOpenPullRequestArguments(payload = {}) {
  const destinationBranch = `${payload.targetBranch ?? ""}`.trim();
  return {
    ...repositorySelector(payload),
    source_branch: payload.sourceBranch,
    ...(destinationBranch ? { destination_branch: destinationBranch } : {})
  };
}

export function buildCreatePullRequestArguments(payload = {}) {
  const destinationBranch = `${payload.targetBranch ?? ""}`.trim();
  return {
    ...repositorySelector(payload),
    title: clampText(payload.title, maxTitleLength),
    source_branch: payload.sourceBranch,
    ...(destinationBranch ? { destination_branch: destinationBranch } : {}),
    description: clampText(
      payload.description ?? `Automated harness pull request for ${payload.ticket?.key ?? payload.title}`,
      maxDescriptionLength,
      truncationNote
    )
  };
}

function toPullRequest(data, payload) {
  return {
    id: data?.id ?? "",
    title: data?.title ?? payload.title ?? "",
    link: data?.link ?? "",
    state: data?.state ?? "OPEN",
    sourceBranch: data?.source_branch ?? payload.sourceBranch,
    targetBranch: data?.destination_branch ?? payload.targetBranch ?? ""
  };
}

async function callRepositoryTool(callTool, toolName, toolArguments) {
  try {
    return unwrapToolResult(await callTool(toolName, toolArguments)).data;
  } catch (error) {
    if (error instanceof McpToolError && /^Repository not configured or disabled/i.test(error.message)) {
      throw new McpToolError(
        "repository_not_configured",
        `${error.message}. Set adapters.bitbucket.mcp.repositoryId to a repository id listed by bitbucket_info ("default" on a single-repository server)`,
        { toolName }
      );
    }

    throw error;
  }
}

export async function handleBitbucketRequest({ action, payload, callTool }) {
  if (action === "findOpenPullRequest") {
    const data = await callRepositoryTool(
      callTool,
      "find_open_pull_request",
      buildFindOpenPullRequestArguments(payload)
    );
    if (data?.pull_request) {
      return { pullRequest: toPullRequest(data.pull_request, payload) };
    }

    if (data?.truncated) {
      throw new McpToolError(
        "scan_truncated",
        `too many open pull requests to rule out an existing one for ${payload.sourceBranch}`,
        { toolName: "find_open_pull_request" }
      );
    }

    return null;
  }

  if (action === "openPullRequest") {
    const data = await callRepositoryTool(
      callTool,
      "create_pull_request",
      buildCreatePullRequestArguments(payload)
    );
    return toPullRequest(data, payload);
  }

  const result = await handleGitWorktreeAction(action, payload);
  if (result === undefined) {
    throw new Error(`Unsupported Bitbucket MCP action: ${action}`);
  }

  return result;
}
