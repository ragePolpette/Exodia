export function toKebabCase(value, maxLength = 48) {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLength)
    .replace(/-+$/g, "");
}

export function inferChangeType(ticket = {}) {
  const issueType = `${ticket.issueType ?? ticket.issue_type ?? ticket.type ?? ""}`.toLowerCase();
  const text = `${ticket.summary ?? ""} ${ticket.description ?? ""}`.toLowerCase();

  if (/\b(bug|defect|errore|malfunzionamento|fix|regression|regressione)\b/.test(`${issueType} ${text}`)) {
    return "fix";
  }

  return "feat";
}

export function buildBranchName(ticket) {
  const type = inferChangeType(ticket);
  const ticketKey = `${ticket.key ?? "ticket"}`.trim().toUpperCase();
  const slug = toKebabCase(ticket.branchSummary ?? ticket.summary ?? "ticket-fix");
  return `${type}/${ticketKey}-${slug}`;
}

export class BitbucketAdapter {
  constructor({ baseBranch = "", allowMerge = false, repository = "", existingPullRequests = [] } = {}) {
    this.baseBranch = baseBranch;
    this.allowMerge = allowMerge;
    this.repository = repository;
    this.existingPullRequests = existingPullRequests;
    this.operations = [];
    this.kind = "mock";
  }

  planBranch(ticket) {
    return buildBranchName(ticket);
  }

  async createBranch(ticket, branchName) {
    const operation = {
      kind: "create_branch",
      ticketKey: ticket.key,
      baseBranch: this.baseBranch,
      branchName
    };
    this.operations.push(operation);
    return operation;
  }

  async checkoutBranch(ticket, branchName) {
    const operation = {
      kind: "checkout_branch",
      ticketKey: ticket.key,
      branchName
    };
    this.operations.push(operation);
    return operation;
  }

  async createCommit(ticket, branchName, commitMessage, { allowedPaths = [] } = {}) {
    const operation = {
      kind: "commit",
      ticketKey: ticket.key,
      branchName,
      commitMessage,
      allowedPaths,
      commitSha: `mock-${ticket.key.toLowerCase()}-${Date.now()}`
    };
    this.operations.push(operation);
    return operation;
  }

  async pushBranch(ticket, branchName) {
    const operation = {
      kind: "push_branch",
      ticketKey: ticket.key,
      branchName
    };
    this.operations.push(operation);
    return operation;
  }

  async resetWorkspace(ticket, branchName) {
    const operation = {
      kind: "reset_workspace",
      ticketKey: ticket.key,
      branchName
    };
    this.operations.push(operation);
    return operation;
  }

  async findOpenPullRequest(ticket, branchName) {
    const pullRequest = this.existingPullRequests.find(
      (item) =>
        item.sourceBranch === branchName &&
        (!item.targetBranch || item.targetBranch === this.baseBranch)
    );

    const operation = {
      kind: "find_open_pr",
      ticketKey: ticket.key,
      sourceBranch: branchName,
      targetBranch: this.baseBranch,
      found: Boolean(pullRequest)
    };
    this.operations.push(operation);

    return pullRequest ?? null;
  }

  async openPullRequest(ticket, branchName, commitResult, options = {}) {
    return {
      kind: "open_pr",
      title: `[${ticket.key}] ${ticket.summary}`,
      description:
        options.description ??
        `Automated harness pull request for ${ticket.key}`,
      sourceBranch: branchName,
      targetBranch: this.baseBranch,
      commitSha: commitResult.commitSha,
      link: `mock://pull-request/${ticket.key.toLowerCase()}`
    };
  }

  // Mock pull requests stay open and nobody reviews them.
  async getPullRequest(pullRequestId) {
    return { id: pullRequestId, title: "", description: "", state: "OPEN", link: "", sourceBranch: "" };
  }

  async listPullRequestComments(_pullRequestId) {
    return [];
  }

  async listPullRequestStatuses(_pullRequestId) {
    return [];
  }

  async assertNoMergePolicy() {
    if (this.allowMerge) {
      throw new Error("Merge must remain disabled for the harness");
    }

    const operation = {
      kind: "guardrail_no_merge",
      allowed: false
    };
    this.operations.push(operation);
    return operation;
  }
}
