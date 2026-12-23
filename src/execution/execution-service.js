function describeMismatch(setting, allowed, value, source) {
  return !Array.isArray(allowed) || allowed.length === 0 || (value && allowed.includes(value))
    ? ""
    : `execution.${setting} does not contain "${value ?? ""}", the value of ${source} (it contains: ${allowed.join(", ")})`;
}

/** What the lists of allowed targets say about the configured one. Also for the doctor, before anything runs. */
export function findTargetPolicyProblems({ allowedRepositories, allowedBaseBranches }, { repository, baseBranch }) {
  const repositoryProblem = describeMismatch("allowedRepositories", allowedRepositories, repository, "adapters.bitbucket.mcp.repoId");
  const branchProblem = describeMismatch("allowedBaseBranches", allowedBaseBranches, baseBranch, "execution.baseBranch");
  return [
    repositoryProblem && `the repository is not allowed by execution policy: ${repositoryProblem}`,
    branchProblem && `the base branch is not allowed by execution policy: ${branchProblem}`
  ].filter(Boolean);
}

/** Empty when checks are configured, or when the configuration says that none are wanted. */
export function describeMissingChecks({ preflightCommands, allowNoChecks } = {}) {
  const active = (preflightCommands ?? []).filter((command) => command?.enabled !== false);
  return active.length > 0 || allowNoChecks === true
    ? ""
    : "verification.preflightCommands is empty: real execution needs at least one check, or verification.allowNoChecks = true";
}

export class ExecutionService {
  resolveTrustLevel({ executionConfig, bitbucketKind }) {
    const trustLevel =
      executionConfig.trustLevel ||
      (bitbucketKind === "mock"
        ? "mock"
        : executionConfig.dryRun
          ? "mcp-readonly"
          : "mcp-write");

    if (!["mock", "mcp-readonly", "mcp-write"].includes(trustLevel)) {
      throw new Error(`Unsupported execution trust level: ${trustLevel}`);
    }

    if (bitbucketKind === "mock" && trustLevel !== "mock") {
      throw new Error('Mock execution requires execution.trustLevel = "mock"');
    }

    if (bitbucketKind === "mcp" && executionConfig.dryRun && trustLevel === "mock") {
      throw new Error('MCP dry-run requires execution.trustLevel = "mcp-readonly" or "mcp-write"');
    }

    if (!executionConfig.dryRun && trustLevel !== "mcp-write") {
      throw new Error('Real execution requires execution.trustLevel = "mcp-write"');
    }

    return trustLevel;
  }

  assertTargetPolicy({ executionConfig, bitbucketAdapter }) {
    const [problem] = findTargetPolicyProblems(executionConfig, {
      repository: bitbucketAdapter.repository,
      baseBranch: bitbucketAdapter.baseBranch ?? executionConfig.baseBranch
    });
    if (problem) {
      throw Object.assign(new Error(problem), { code: "EXECUTION_POLICY_MISMATCH" });
    }
  }

  resolveMode({ executionConfig, verificationConfig, bitbucketKind, bitbucketAdapter }) {
    if (!executionConfig.enabled) {
      return {
        mode: "disabled",
        trustLevel:
          executionConfig.trustLevel ||
          (bitbucketKind === "mcp" ? "mcp-readonly" : "mock")
      };
    }

    if (!executionConfig.dryRun && bitbucketKind !== "mcp") {
      throw new Error('Real execution requires adapters.bitbucket.kind = "mcp"');
    }

    const trustLevel = this.resolveTrustLevel({ executionConfig, bitbucketKind });
    this.assertTargetPolicy({ executionConfig, bitbucketAdapter });

    if (executionConfig.dryRun) {
      return {
        mode: bitbucketKind === "mcp" ? "dry-run-mcp" : "dry-run-mock",
        trustLevel
      };
    }

    if (!executionConfig.allowRealPrs) {
      throw new Error("Real execution requires execution.allowRealPrs = true");
    }
    const missingChecks = describeMissingChecks(verificationConfig);
    if (missingChecks) {
      throw new Error(missingChecks);
    }

    return {
      mode: "real",
      trustLevel
    };
  }

  buildPlannedResult(ticket, status, reason, extras = {}) {
    return {
      ticketKey: ticket.key,
      projectKey: ticket.projectKey,
      productTarget: ticket.productTarget ?? ticket.product_target ?? "unknown",
      repoTarget: ticket.repoTarget ?? ticket.repo_target ?? "UNKNOWN",
      branchName: "",
      pullRequestTitle: "",
      pullRequestUrl: "",
      commitMessage: "",
      status,
      reason,
      ...extras
    };
  }

  buildExecutionResult(ticket, branchName, commitMessage, pullRequest, extras = {}) {
    return {
      ticketKey: ticket.key,
      projectKey: ticket.projectKey,
      productTarget: ticket.productTarget ?? ticket.product_target ?? "unknown",
      repoTarget: ticket.repoTarget ?? ticket.repo_target ?? "UNKNOWN",
      branchName,
      pullRequestTitle: pullRequest.title,
      pullRequestDescription: pullRequest.description ?? "",
      pullRequestUrl: pullRequest.link,
      pullRequestId: pullRequest.id ?? "",
      commitMessage,
      status: "pr_opened",
      reason: "execution completed and pull request opened",
      ...extras
    };
  }

  buildExistingPullRequestResult(ticket, branchName, pullRequest, extras = {}) {
    return {
      ticketKey: ticket.key,
      projectKey: ticket.projectKey,
      productTarget: ticket.productTarget ?? ticket.product_target ?? "unknown",
      repoTarget: ticket.repoTarget ?? ticket.repo_target ?? "UNKNOWN",
      branchName: branchName || pullRequest.sourceBranch || "",
      pullRequestTitle: pullRequest.title ?? `[${ticket.key}] ${ticket.summary}`,
      pullRequestDescription: pullRequest.description ?? "",
      pullRequestUrl: pullRequest.link ?? pullRequest.url ?? "",
      pullRequestId: pullRequest.id ?? "",
      commitMessage: "",
      status: "pr_opened",
      reason: "execution reused an already open pull request",
      ...extras
    };
  }
}
