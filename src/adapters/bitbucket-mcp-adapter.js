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

  /** The worktree actions: git commands of the bridge, no call to the Bitbucket server. */
  requestWorktree(operation, payload) {
    return this.client.request({
      server: this.server,
      action: this.resolveOperation(operation, operation),
      payload: {
        workspaceRoot: this.workspaceRoot,
        ...(this.options.runGitHooks === true ? { runGitHooks: true } : {}),
        ...payload
      }
    });
  }

  /** What the push address of the worktree is compared with. */
  describeRemote() {
    return { workspaceId: this.workspaceId, repoId: this.repoId, allowedRemoteHosts: this.allowedRemoteHosts };
  }

  /** Refuses a worktree with changes in it. Otherwise returns { currentBranch }. */
  async inspectWorktree() {
    return this.requestWorktree("inspectWorktree", {});
  }

  /** The branches and tags of the remote: { "refs/heads/main": <object>, ... }. */
  async listRemoteRefs() {
    return (await this.requestWorktree("listRemoteRefs", {})).refs;
  }

  /** Puts the worktree on the current state of the base branch, before anyone reads the code. */
  async prepareWorktree() {
    return this.requestWorktree("prepareWorktree", { ...this.describeRemote(), baseBranch: this.baseBranch });
  }

  /** Returns the branch really created: `avoidExisting` picks another name when the remote has this one. */
  async createBranch(ticket, branchName, { avoidExisting = false } = {}) {
    return this.requestWorktree("createBranch", {
      baseBranch: this.baseBranch,
      branchName,
      avoidExisting,
      ticket
    });
  }

  async checkoutBranch(ticket, branchName) {
    return this.requestWorktree("checkoutBranch", { branchName, ticket });
  }

  async createCommit(ticket, branchName, commitMessage, { allowedPaths = [], expectedHead = "" } = {}) {
    return this.requestWorktree("createCommit", { branchName, commitMessage, allowedPaths, expectedHead, ticket });
  }

  /** Drops what is left of the work and leaves the branch: back to `commitSha`, then to the base branch. */
  async resetWorkspace(ticket, branchName, { commitSha = "" } = {}) {
    return this.requestWorktree("resetWorkspace", { branchName, commitSha, baseBranch: this.baseBranch, ticket });
  }

  /**
   * `resume` accepts that the commit may be on the remote already. `hasPullRequest`: a further
   * commit for an open pull request, so none has to be created after the push.
   */
  async pushBranch(
    ticket,
    branchName,
    { commitSha = "", startSha = "", allowedPaths = [], resume = false, hasPullRequest = false } = {}
  ) {
    return this.requestWorktree("pushBranch", {
      ...this.describeRemote(),
      branchName,
      commitSha,
      startSha,
      allowedPaths,
      resume,
      hasPullRequest,
      ticket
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

  requestBranchPullRequests(operation, ticket, branchName, options) {
    const action = this.resolveOperation(operation, operation, options);
    return action
      ? this.client.request({
          server: this.server,
          action,
          payload: {
            workspaceId: this.workspaceId,
            repoId: this.repoId,
            sourceBranch: branchName,
            targetBranch: this.baseBranch,
            ticket
          }
        })
      : null;
  }

  /** The merged and declined ones, each with `headCommit` and `createdAt`. */
  async findClosedPullRequests(ticket, branchName) {
    return (await this.requestBranchPullRequests("findClosedPullRequests", ticket, branchName)).pullRequests ?? [];
  }

  async findOpenPullRequest(ticket, branchName) {
    const response = await this.requestBranchPullRequests("findOpenPullRequest", ticket, branchName, { required: false });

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
    return this.requestWorktree("checkoutPullRequestBranch", {
      ...this.describeRemote(),
      baseBranch: this.baseBranch,
      branchName,
      ticket
    });
  }

  async stashInterruptedWork(branchName, { checkedOut = false, previousBranch = "" } = {}) {
    return this.requestWorktree("stashInterruptedWork", { branchName, checkedOut, previousBranch });
  }

  async assertNoMergePolicy() {
    if (this.allowMerge) {
      throw new Error("Merge must remain disabled for the harness");
    }
  }
}
