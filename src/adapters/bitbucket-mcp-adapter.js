import { buildBranchName } from "./bitbucket-adapter.js";

function firstNonEmpty(...values) {
  for (const value of values) {
    const text = `${value ?? ""}`.trim();
    if (text) {
      return text;
    }
  }

  return "";
}

function normalizePullRequestResponse(response, { fallbackTitle = "", description = "" } = {}) {
  if (!response) {
    return null;
  }

  const pullRequest = response.pullRequest ?? response.pull_request ?? response.data ?? response;

  return {
    ...response,
    ...pullRequest,
    title: firstNonEmpty(pullRequest.title, response.title, fallbackTitle),
    link: firstNonEmpty(
      pullRequest.link,
      pullRequest.url,
      pullRequest.href,
      pullRequest.links?.html?.href,
      response.link,
      response.url,
      response.href,
      response.links?.html?.href
    ),
    sourceBranch: firstNonEmpty(
      pullRequest.sourceBranch,
      pullRequest.source_branch,
      pullRequest.source?.branch?.name,
      response.sourceBranch
    ),
    description: firstNonEmpty(pullRequest.description, response.description, description)
  };
}

/** The pull request may have been opened although no usable answer came back. */
function hasUnclearOutcome(error) {
  return error.code === "MCP_BRIDGE_TIMEOUT" || ["outcome_unknown", "unknown_response_shape"].includes(error.toolCode);
}

export class McpBitbucketAdapter {
  constructor({
    baseBranch = "",
    allowMerge = false,
    client,
    server = "atlassian",
    workspaceId = "",
    repoId = "",
    workspaceRoot = "",
    allowedRemoteHosts = [],
    ...options
  } = {}) {
    this.baseBranch = baseBranch;
    this.allowMerge = allowMerge;
    this.client = client;
    this.server = server;
    this.workspaceId = workspaceId;
    this.repoId = repoId;
    // The name execution.allowedRepositories is compared with.
    this.repository = repoId;
    this.workspaceRoot = workspaceRoot;
    this.allowedRemoteHosts = allowedRemoteHosts;
    this.options = options;
    this.kind = "mcp";
  }

  resolveOperation(name, fallbackAction, { required = true } = {}) {
    const operation = this.options.operations?.[name];
    if (operation?.enabled === false) {
      if (required) {
        throw new Error(`Bitbucket MCP operation "${name}" is disabled in config`);
      }

      return null;
    }

    const action = operation?.action ?? fallbackAction;
    if (!action && required) {
      throw new Error(`Missing Bitbucket MCP action mapping for "${name}"`);
    }

    return action || null;
  }

  planBranch(ticket) {
    return buildBranchName(ticket);
  }

  async createBranch(ticket, branchName) {
    return this.client.request({
      server: this.server,
      action: this.resolveOperation("createBranch", "createBranch"),
      payload: {
        workspaceRoot: this.workspaceRoot,
        baseBranch: this.baseBranch,
        branchName,
        ticket
      }
    });
  }

  async checkoutBranch(ticket, branchName) {
    return this.client.request({
      server: this.server,
      action: this.resolveOperation("checkoutBranch", "checkoutBranch"),
      payload: {
        workspaceRoot: this.workspaceRoot,
        branchName,
        ticket
      }
    });
  }

  async createCommit(ticket, branchName, commitMessage, { allowedPaths = [] } = {}) {
    return this.client.request({
      server: this.server,
      action: this.resolveOperation("createCommit", "createCommit"),
      payload: {
        workspaceRoot: this.workspaceRoot,
        branchName,
        commitMessage,
        allowedPaths,
        ticket
      }
    });
  }

  async resetWorkspace(ticket, branchName) {
    return this.client.request({
      server: this.server,
      action: this.resolveOperation("resetWorkspace", "resetWorkspace"),
      payload: {
        workspaceRoot: this.workspaceRoot,
        branchName,
        ticket
      }
    });
  }

  /** `hasPullRequest`: a further commit for an open pull request, so none has to be created after the push. */
  async pushBranch(ticket, branchName, { hasPullRequest = false } = {}) {
    return this.client.request({
      server: this.server,
      action: this.resolveOperation("pushBranch", "pushBranch"),
      payload: {
        workspaceId: this.workspaceId,
        repoId: this.repoId,
        workspaceRoot: this.workspaceRoot,
        allowedRemoteHosts: this.allowedRemoteHosts,
        hasPullRequest,
        branchName,
        ticket
      }
    });
  }

  async openPullRequest(ticket, branchName, commitResult, options = {}) {
    const description =
      options.description ??
      `Automated harness pull request for ${ticket.key}`;
    const request = {
      server: this.server,
      action: this.resolveOperation("openPullRequest", "openPullRequest"),
      payload: {
        workspaceId: this.workspaceId,
        repoId: this.repoId,
        sourceBranch: branchName,
        targetBranch: this.baseBranch,
        title: `[${ticket.key}] ${ticket.summary}`,
        description,
        commitSha: commitResult.commitSha,
        ticket
      }
    };
    let response;
    try {
      response = await this.client.request(request);
    } catch (error) {
      const existing = hasUnclearOutcome(error) ? await this.findOpenPullRequest(ticket, branchName).catch(() => null) : null;
      if (!existing) {
        throw error;
      }
      return existing;
    }
    return normalizePullRequestResponse(response, {
      fallbackTitle: `[${ticket.key}] ${ticket.summary}`,
      description
    });
  }

  async findOpenPullRequest(ticket, branchName) {
    const action = this.resolveOperation("findOpenPullRequest", "findOpenPullRequest", {
      required: false
    });

    if (!action) {
      return null;
    }

    const response = await this.client.request({
      server: this.server,
      action,
      payload: {
        workspaceId: this.workspaceId,
        repoId: this.repoId,
        sourceBranch: branchName,
        targetBranch: this.baseBranch,
        ticket
      }
    });

    if (!response) {
      return null;
    }

    return normalizePullRequestResponse(response, {
      fallbackTitle: `[${ticket.key}] ${ticket.summary}`
    });
  }

  requestPullRequest(operation, pullRequestId, extras = {}) {
    return this.client.request({
      server: this.server,
      action: this.resolveOperation(operation, operation),
      payload: { workspaceId: this.workspaceId, repoId: this.repoId, pullRequestId, ...extras }
    });
  }

  async getPullRequest(pullRequestId) {
    return this.requestPullRequest("getPullRequest", pullRequestId);
  }

  async listPullRequestComments(pullRequestId) {
    return (await this.requestPullRequest("listPullRequestComments", pullRequestId)).comments ?? [];
  }

  async listPullRequestStatuses(pullRequestId) {
    return (await this.requestPullRequest("listPullRequestStatuses", pullRequestId)).statuses ?? [];
  }

  async getPullRequestFailureOutput(pullRequestId) {
    return (await this.requestPullRequest("getPullRequestFailureOutput", pullRequestId)).steps ?? [];
  }

  async replyToPullRequestComment(pullRequestId, commentId, content) {
    return this.requestPullRequest("replyToPullRequestComment", pullRequestId, { commentId, content });
  }

  async checkoutPullRequestBranch(ticket, branchName) {
    return this.client.request({
      server: this.server,
      action: this.resolveOperation("checkoutPullRequestBranch", "checkoutPullRequestBranch"),
      payload: {
        workspaceRoot: this.workspaceRoot,
        baseBranch: this.baseBranch,
        branchName,
        ticket
      }
    });
  }

  async stashInterruptedWork(branchName) {
    return this.client.request({
      server: this.server,
      action: this.resolveOperation("stashInterruptedWork", "stashInterruptedWork"),
      payload: { workspaceRoot: this.workspaceRoot, branchName }
    });
  }

  async assertNoMergePolicy() {
    if (this.allowMerge) {
      throw new Error("Merge must remain disabled for the harness");
    }
  }
}
