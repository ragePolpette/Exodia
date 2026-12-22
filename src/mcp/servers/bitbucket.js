import { handleGitWorktreeAction } from "../git-worktree.js";
import { McpToolError, unwrapToolResult } from "../tool-call.js";

// Limits enforced by llm-bitbucket-mcp (src/lib/tool-policy.js).
const maxTitleLength = 200;
const maxDescriptionLength = 10000;
const maxCommentLength = 10000;
const maxFailureLogLength = 6000;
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

function requirePositiveInteger(value, name) {
  const numeric = Number(value);
  if (!Number.isInteger(numeric) || numeric < 1) {
    throw new Error(`Bitbucket bridge received an invalid ${name}: "${value ?? ""}"`);
  }
  return numeric;
}

export function buildPullRequestArguments(payload = {}) {
  return { ...repositorySelector(payload), pr_id: requirePositiveInteger(payload.pullRequestId, "pull request id") };
}

export function buildReplyArguments(payload = {}) {
  return {
    ...buildPullRequestArguments(payload),
    parent_id: requirePositiveInteger(payload.commentId, "comment id"),
    content: clampText(payload.content, maxCommentLength)
  };
}

function toComment(comment) {
  return {
    id: comment.id,
    author: comment.author ?? "",
    // Sent by servers that know the account behind the display name.
    authorId: comment.author_account_id ?? comment.author_id ?? comment.account_id ?? comment.author_uuid ?? "",
    text: comment.content ?? "",
    createdAt: comment.created_on ?? "",
    parentId: comment.parent_id ?? null,
    filePath: comment.inline?.path ?? "",
    line: comment.inline?.to ?? comment.inline?.from ?? null
  };
}

function toStatus(status) {
  return {
    key: status.key ?? "",
    name: status.name ?? "",
    state: `${status.state ?? ""}`.toUpperCase(),
    description: status.description ?? "",
    url: status.url ?? "",
    createdAt: status.created_on ?? "",
    updatedAt: status.updated_on ?? ""
  };
}

// The end of a build log carries the error; the server may return hundreds of kilobytes.
function toFailedSteps(data) {
  return (data?.failures ?? []).flatMap((entry) =>
    (entry.failures ?? []).map((failure) => ({
      pipeline: entry.pipeline?.build_number ?? null,
      commitSha: entry.pipeline?.commit_hash ?? "",
      step: failure.step?.name ?? "",
      log: `${failure.log ?? ""}`.slice(-maxFailureLogLength)
    }))
  );
}

// Reads and one reply: approving, merging and declining stay out of Exodia's reach on purpose.
const pullRequestActions = {
  async getPullRequest(payload, call) {
    const data = await call("get_pull_request", buildPullRequestArguments(payload));
    return {
      ...toPullRequest(data, payload),
      state: `${data?.state ?? ""}`.toUpperCase(),
      description: data?.description ?? ""
    };
  },
  async listPullRequestComments(payload, call) {
    const data = await call("get_pull_request_comments", buildPullRequestArguments(payload));
    return { comments: (data?.comments ?? []).map(toComment), truncated: Boolean(data?.truncated) };
  },
  async listPullRequestStatuses(payload, call) {
    const data = await call("get_pull_request_statuses", buildPullRequestArguments(payload));
    return { statuses: (data?.statuses ?? []).map(toStatus) };
  },
  async getPullRequestFailureOutput(payload, call) {
    const data = await call("get_pull_request_pipeline_failure_output", buildPullRequestArguments(payload));
    return { steps: toFailedSteps(data) };
  },
  async replyToPullRequestComment(payload, call) {
    const data = await call("reply_to_pull_request_comment", buildReplyArguments(payload));
    return { commentId: data?.comment_id ?? null };
  }
};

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

  if (Object.hasOwn(pullRequestActions, action)) {
    return pullRequestActions[action](payload, (toolName, toolArguments) =>
      callRepositoryTool(callTool, toolName, toolArguments)
    );
  }

  const result = await handleGitWorktreeAction(action, payload);
  if (result === undefined) {
    throw new Error(`Unsupported Bitbucket MCP action: ${action}`);
  }

  return result;
}
