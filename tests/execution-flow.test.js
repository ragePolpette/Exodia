import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { BitbucketAdapter } from "../src/adapters/bitbucket-adapter.js";
import { ExecutionAgent } from "../src/agents/execution-agent.js";
import { runHarness } from "../src/orchestration/run-harness.js";

const execFileAsync = promisify(execFile);

async function createGitWorkspace(prefix = "exodia-execution-git-") {
  const repoWorkspace = await mkdtemp(path.join(os.tmpdir(), prefix));
  await execFileAsync("git", ["init"], { cwd: repoWorkspace, windowsHide: true });
  return repoWorkspace;
}

const realModeVerificationConfig = {
  allowedPathPrefixesByRepo: { "core-app": ["src"] },
  allowedCommandPrefixes: [["npm", "test"]]
};

async function runExecutionScenario({ mockTickets, existingMemory = [] }) {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "exodia-execution-"));
  const configPath = path.join(workspace, "harness.config.json");
  const memoryPath = path.join(workspace, "memory.json");
  const normalizedMockTickets = mockTickets.map((ticket) => ({
    productTarget: ticket.productTarget ?? "legacy",
    ...ticket
  }));
  const config = {
    mode: "triage-and-execution",
    dryRun: true,
    memory: {
      backend: "file",
      filePath: "./memory.json"
    },
    execution: {
      enabled: true,
      dryRun: true,
      baseBranch: "main",
      allowRealPrs: false,
      allowMerge: false,
      workspaceRoot: workspace
    },
    mockTickets: normalizedMockTickets
  };

  await writeFile(configPath, JSON.stringify(config, null, 2));
  await writeFile(memoryPath, JSON.stringify(existingMemory, null, 2));

  const summary = await runHarness({
    configPath,
    modeOverride: "triage-and-execution",
    dryRunOverride: true
  });

  const memory = JSON.parse(await readFile(memoryPath, "utf8"));
  return { summary, memory };
}

test("bitbucket adapter creates policy-compliant branch names", () => {
  const adapter = new BitbucketAdapter({ baseBranch: "main" });
  const branchName = adapter.planBranch({
    key: "GEN-321",
    summary: "Fix complex payment timeout bug"
  });

  assert.equal(branchName, "fix/GEN-321-fix-complex-payment-timeout-bug");
});

test("dry-run mock execution stays on the safe mock path", async () => {
  const { summary } = await runExecutionScenario({
    mockTickets: [
      {
        key: "GEN-326",
        projectKey: "GEN",
        summary: "Dry run mock execution",
        repoTarget: "core-app",
        contextMapping: {
          inScope: true,
          repoTarget: "core-app",
          feasibility: "feasible",
          confidence: 0.93
        }
      }
    ]
  });

  assert.equal(summary.executionDryRun, true);
  assert.equal(summary.adapterKinds.bitbucket, "mock");
  assert.equal(summary.execution[0].status, "pr_opened");
});

test("what is published carries the names that verification approved, within their limits", async () => {
  const { summary } = await runExecutionScenario({
    mockTickets: [
      {
        key: "GEN-327",
        projectKey: "GEN",
        summary: "Long plan",
        repoTarget: "core-app",
        contextMapping: {
          inScope: true,
          repoTarget: "core-app",
          feasibility: "feasible",
          confidence: 0.93,
          implementationHint: "Compute every amount in whole cents and convert it back at the end ".repeat(5)
        }
      }
    ]
  });

  const [published] = summary.execution;
  assert.equal(published.status, "pr_opened");
  assert.match(published.commitMessage, /^\w+\(GEN-327\): Compute every amount/);
  assert.match(published.pullRequestTitle, /^\[GEN-327\] Compute every amount/);
  assert.ok(published.commitMessage.length <= 120, `${published.commitMessage.length} characters`);
  assert.ok(published.pullRequestTitle.length <= 120, `${published.pullRequestTitle.length} characters`);
});

test("execution skips feasible_low_confidence tickets", async () => {
  const { summary, memory } = await runExecutionScenario({
    mockTickets: [
      {
        key: "GEN-322",
        projectKey: "GEN",
        summary: "Low confidence mapping",
        repoTarget: "core-app",
        contextMapping: {
          inScope: true,
          repoTarget: "core-app",
          feasibility: "feasible_low_confidence",
          confidence: 0.51
        }
      }
    ]
  });

  assert.equal(summary.verification.length, 1);
  assert.equal(summary.verification[0].status, "needs_review");
  assert.equal(summary.execution.length, 0);
  assert.equal(memory[0].last_outcome, "needs_review");
});

test("execution checks out base branch before creating and checking out ticket branch", async () => {
  const operations = [];
  const repoWorkspace = await createGitWorkspace();
  const bitbucketAdapter = {
    kind: "mcp",
    baseBranch: "main",
    workspaceRoot: repoWorkspace,
    planBranch: () => "fix/GEN-320-reset-base-first",
    async findOpenPullRequest() {
      operations.push("find_open_pr");
      return null;
    },
    async checkoutBranch(ticket, branchName) {
      operations.push(`checkout:${branchName}`);
      return { branchName };
    },
    async createBranch(ticket, branchName) {
      operations.push(`create:${branchName}`);
      return { branchName };
    },
    async createCommit(ticket, branchName) {
      operations.push(`commit:${branchName}`);
      return { commitSha: "abc123" };
    },
    async pushBranch(ticket, branchName) {
      operations.push(`push:${branchName}`);
      return { pushed: true };
    },
    async openPullRequest(ticket, branchName) {
      operations.push(`open_pr:${branchName}`);
      return { link: "https://example.invalid/pr/320", title: ticket.summary };
    }
  };
  const agent = new ExecutionAgent({
    bitbucketAdapter,
    jiraAdapter: {},
    ticketMemoryAdapter: {},
    semanticMemoryAdapter: {},
    sqlDbAdapter: {},
    executionConfig: {
      enabled: true,
      dryRun: false,
      baseBranch: "main",
      workspaceRoot: repoWorkspace,
      reuseOpenPullRequests: false
    },
    verificationConfig: realModeVerificationConfig,
    agentRuntime: {
      isPhaseEnabled: () => false,
      config: { implementation: { maxVerificationLoops: 1 } }
    },
    analysisArtifactStore: { list: async () => [] },
    implementationArtifactStore: {},
    logger: { warn() {}, debug() {} },
    securityConfig: {},
    runtimePromptConfig: {}
  });

  const result = await agent.executeItem(
    {
      ticket: {
        key: "GEN-320",
        projectKey: "GEN",
        summary: "Reset base first",
        productTarget: "legacy",
        repoTarget: "core-app"
      },
      decision: {
        ticket_key: "GEN-320",
        project_key: "GEN",
        product_target: "legacy",
        repo_target: "core-app",
        status_decision: "feasible",
        confidence: 0.95,
        short_reason: "ready",
        implementation_hint: ""
      },
      verification: { status: "approved" }
    },
    {
      implementationPrompt: "",
      implementationVerificationPrompt: ""
    },
    "real",
    new Map()
  );

  assert.equal(result.status, "pr_opened");
  assert.deepEqual(operations.slice(0, 3), [
    "checkout:main",
    "create:fix/GEN-320-reset-base-first",
    "checkout:fix/GEN-320-reset-base-first"
  ]);
});

test("execution records already implemented results without opening an empty pull request", async () => {
  const operations = [];
  const repoWorkspace = await createGitWorkspace();
  const bitbucketAdapter = {
    kind: "mcp",
    baseBranch: "main",
    workspaceRoot: repoWorkspace,
    planBranch: () => "fix/GEN-333-already-implemented",
    async findOpenPullRequest() {
      operations.push("find_open_pr");
      return null;
    },
    async checkoutBranch(ticket, branchName) {
      operations.push(`checkout:${branchName}`);
      return { branchName };
    },
    async createBranch(ticket, branchName) {
      operations.push(`create:${branchName}`);
      return { branchName };
    },
    async createCommit(ticket, branchName) {
      operations.push(`commit:${branchName}`);
      return { commitSha: "abc333" };
    },
    async pushBranch(ticket, branchName) {
      operations.push(`push:${branchName}`);
      return { pushed: true };
    },
    async openPullRequest(ticket, branchName) {
      operations.push(`open_pr:${branchName}`);
      return { link: "https://example.invalid/pr/333", title: ticket.summary };
    }
  };
  const agent = new ExecutionAgent({
    bitbucketAdapter,
    jiraAdapter: {},
    ticketMemoryAdapter: {},
    semanticMemoryAdapter: {},
    sqlDbAdapter: {},
    executionConfig: {
      enabled: true,
      dryRun: false,
      baseBranch: "main",
      workspaceRoot: repoWorkspace,
      reuseOpenPullRequests: false
    },
    verificationConfig: realModeVerificationConfig,
    agentRuntime: {
      isPhaseEnabled: (phase) =>
        phase === "implementation" || phase === "implementation_verification",
      config: { implementation: { maxVerificationLoops: 1 } },
      async implementPlan() {
        return {
          status: "completed",
          summary: "The target branch already contains the required fix.",
          changedFiles: [],
          verificationResults: ["inspected target code"],
          followUp: []
        };
      },
      async verifyImplementation() {
        return {
          status: "passed",
          summary: "No-op implementation is valid.",
          verificationResults: ["no code changes required"],
          issues: [],
          followUp: [],
          questions: []
        };
      }
    },
    analysisArtifactStore: { list: async () => [] },
    implementationArtifactStore: { upsertArtifacts: async () => {} },
    logger: { warn() {}, debug() {} },
    securityConfig: {},
    runtimePromptConfig: {}
  });

  const result = await agent.executeItem(
    {
      ticket: {
        key: "GEN-333",
        projectKey: "GEN",
        summary: "Already implemented",
        productTarget: "legacy",
        repoTarget: "core-app"
      },
      decision: {
        ticket_key: "GEN-333",
        project_key: "GEN",
        product_target: "legacy",
        repo_target: "core-app",
        status_decision: "feasible",
        confidence: 0.95,
        short_reason: "ready",
        implementation_hint: ""
      },
      verification: { status: "approved" }
    },
    {
      implementationPrompt: "",
      implementationVerificationPrompt: ""
    },
    "real",
    new Map()
  );

  assert.equal(result.status, "implemented");
  assert.equal(result.pullRequestUrl, "");
  assert.deepEqual(operations, [
    "checkout:main",
    "create:fix/GEN-333-already-implemented",
    "checkout:fix/GEN-333-already-implemented"
  ]);
});

test("verification blocks a blocked ticket while allowing later approved execution", async () => {
  const { summary, memory } = await runExecutionScenario({
    mockTickets: [
      {
        key: "GEN-323",
        projectKey: "GEN",
        summary: "Blocked by missing dependency",
        repoTarget: "core-app",
        contextMapping: {
          inScope: true,
          repoTarget: "core-app",
          feasibility: "blocked",
          blockers: ["missing test fixture"],
          confidence: 0.44
        }
      },
      {
        key: "GEN-324",
        projectKey: "GEN",
        summary: "Should never execute",
        repoTarget: "core-app",
        contextMapping: {
          inScope: true,
          repoTarget: "core-app",
          feasibility: "feasible",
          confidence: 0.93
        }
      }
    ]
  });

  assert.equal(summary.verification.length, 2);
  assert.equal(summary.verification[0].ticketKey, "GEN-323");
  assert.equal(summary.verification[0].status, "blocked");
  assert.equal(summary.execution.length, 1);
  assert.equal(summary.execution[0].ticketKey, "GEN-324");
  assert.equal(summary.execution[0].status, "pr_opened");
  assert.equal(memory.find((item) => item.ticket_key === "GEN-323").last_outcome, "blocked");
  assert.equal(memory.find((item) => item.ticket_key === "GEN-324").last_outcome, "pr_opened");
});

test("execution creates a simulated pull request for feasible tickets", async () => {
  const { summary, memory } = await runExecutionScenario({
    mockTickets: [
      {
        key: "GEN-325",
        projectKey: "GEN",
        summary: "Create mock PR flow",
        repoTarget: "core-app",
        contextMapping: {
          inScope: true,
          repoTarget: "core-app",
          feasibility: "feasible",
          confidence: 0.95,
          implementationHint: "Update execution flow"
        }
      }
    ]
  });

  assert.equal(summary.execution.length, 1);
  assert.equal(summary.execution[0].status, "pr_opened");
  assert.match(summary.execution[0].pullRequestUrl, /^mock:\/\/pull-request\//);
  assert.equal(memory[0].pr_url, summary.execution[0].pullRequestUrl);
});

test("verification blocks execution when explicit ticket target conflicts with triage target", async () => {
  const { summary, memory } = await runExecutionScenario({
    mockTickets: [
      {
        key: "GEN-326A",
        projectKey: "GEN",
        summary: "Conflicting explicit target",
        productTarget: "public-app",
        repoTarget: "public-web",
        contextMapping: {
          inScope: true,
          productTarget: "legacy",
          repoTarget: "core-app",
          feasibility: "feasible",
          confidence: 0.94
        }
      }
    ]
  });

  assert.equal(summary.verification.length, 1);
  assert.equal(summary.verification[0].status, "needs_review");
  assert.match(summary.verification[0].reason, /conflicts with triage target/i);
  assert.equal(summary.execution.length, 0);
  assert.equal(memory[0].last_outcome, "needs_review");
});

test("verification sanitizes newline-heavy summaries before execution payload validation", async () => {
  const { summary } = await runExecutionScenario({
    mockTickets: [
      {
        key: "GEN-326B",
        projectKey: "GEN",
        summary: "Unsafe summary\nwith newline",
        repoTarget: "core-app",
        contextMapping: {
          inScope: true,
          productTarget: "legacy",
          repoTarget: "core-app",
          feasibility: "feasible",
          confidence: 0.95
        }
      }
    ]
  });

  assert.equal(summary.verification.length, 1);
  assert.equal(summary.verification[0].status, "approved");
  assert.equal(summary.execution.length, 1);
  assert.equal(summary.execution[0].status, "pr_opened");
});
test("guardrail blocks real execution when bitbucket adapter is not mcp", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "exodia-execution-guard-"));
  const configPath = path.join(workspace, "harness.config.json");
  const config = {
    mode: "triage-and-execution",
    dryRun: false,
    memory: {
      backend: "file",
      filePath: "./memory.json"
    },
    execution: {
      enabled: true,
      dryRun: false,
      trustLevel: "mcp-write",
      baseBranch: "main",
      allowRealPrs: true,
      allowMerge: false,
      workspaceRoot: workspace
    },
    mockTickets: [
      {
        key: "GEN-327",
        projectKey: "GEN",
        summary: "Should fail guardrail",
        productTarget: "legacy",
        repoTarget: "core-app",
        contextMapping: {
          inScope: true,
          repoTarget: "core-app",
          feasibility: "feasible",
          confidence: 0.95
        }
      }
    ]
  };

  await writeFile(configPath, JSON.stringify(config, null, 2));

  await assert.rejects(
    () =>
      runHarness({
        configPath,
        modeOverride: "triage-and-execution",
        dryRunOverride: false
      }),
    /Real execution requires adapters\.bitbucket\.kind = "mcp"/
  );
});

test("guardrail blocks real execution when allowRealPrs is false", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "exodia-execution-mcp-guard-"));
  const configPath = path.join(workspace, "harness.config.json");
  const config = {
    mode: "triage-and-execution",
    dryRun: false,
    memory: {
      backend: "file",
      filePath: "./memory.json"
    },
    adapters: {
      jira: {
        kind: "mock",
        mock: { ticketSource: "config.mockTickets" },
        mcp: { server: "atlassian_rovo_mcp" }
      },
      llmMemory: {
        kind: "mock",
        mock: { backend: "file" },
        mcp: { server: "llm_memory" }
      },
      llmSqlDb: {
        kind: "mock",
        mock: { recordRuns: true },
        mcp: { server: "llm-sql-db-mcp" }
      },
      bitbucket: {
        kind: "mcp",
        mock: { workspaceRoot: workspace },
        mcp: {
          server: "llm_bitbucket_mcp",
          repository: "core-app",
          project: "GEN",
          workspaceRoot: workspace,
          operations: {
            findOpenPullRequest: {
              action: "findOpenPullRequest",
              enabled: true
            }
          }
        }
      }
    },
    execution: {
      enabled: true,
      dryRun: false,
      baseBranch: "main",
      allowRealPrs: false,
      allowMerge: false,
      workspaceRoot: workspace
    },
    mcpBridge: {
      mode: "fixture",
      fixtureFile: "",
      fixtures: {},
      command: "",
      args: []
    },
    mockTickets: [
      {
        key: "GEN-328",
        projectKey: "GEN",
        summary: "Should fail allowRealPrs guardrail",
        productTarget: "legacy",
        repoTarget: "core-app",
        contextMapping: {
          inScope: true,
          repoTarget: "core-app",
          feasibility: "feasible",
          confidence: 0.95
        }
      }
    ]
  };

  await writeFile(configPath, JSON.stringify(config, null, 2));

  await assert.rejects(
    () =>
      runHarness({
        configPath,
        modeOverride: "triage-and-execution",
        dryRunOverride: false
      }),
    /Real execution requires execution\.allowRealPrs = true/
  );
});

test("guardrail blocks MCP dry-run when trust level stays on mock", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "exodia-execution-trust-guard-"));
  const configPath = path.join(workspace, "harness.config.json");
  const config = {
    mode: "triage-and-execution",
    dryRun: true,
    memory: {
      backend: "file",
      filePath: "./memory.json"
    },
    adapters: {
      jira: {
        kind: "mock",
        mock: { ticketSource: "config.mockTickets" },
        mcp: { server: "atlassian_rovo_mcp" }
      },
      llmMemory: {
        kind: "mock",
        mock: { backend: "file" },
        mcp: { server: "llm_memory" }
      },
      llmSqlDb: {
        kind: "mock",
        mock: { recordRuns: true },
        mcp: { server: "llm-sql-db-mcp" }
      },
      bitbucket: {
        kind: "mcp",
        mock: { workspaceRoot: workspace },
        mcp: {
          server: "llm_bitbucket_mcp",
          repository: "your-repository",
          project: "YOUR_PROJECT",
          workspaceRoot: workspace
        }
      }
    },
    execution: {
      enabled: true,
      dryRun: true,
      trustLevel: "mock",
      baseBranch: "main",
      allowRealPrs: false,
      allowMerge: false,
      workspaceRoot: workspace
    },
    mcpBridge: {
      mode: "fixture",
      fixtureFile: "",
      fixtures: {},
      command: "",
      args: []
    },
    mockTickets: []
  };

  await writeFile(configPath, JSON.stringify(config, null, 2));

  await assert.rejects(
    () =>
      runHarness({
        configPath,
        modeOverride: "triage-and-execution",
        dryRunOverride: true
      }),
    /MCP dry-run requires execution\.trustLevel/
  );
});

test("guardrail blocks execution when repository is outside the allowlist", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "exodia-execution-repo-policy-"));
  const configPath = path.join(workspace, "harness.config.json");
  const config = {
    mode: "triage-and-execution",
    dryRun: false,
    memory: {
      backend: "file",
      filePath: "./memory.json"
    },
    adapters: {
      jira: {
        kind: "mock",
        mock: { ticketSource: "config.mockTickets" },
        mcp: { server: "atlassian_rovo_mcp" }
      },
      llmMemory: {
        kind: "mock",
        mock: { backend: "file" },
        mcp: { server: "llm_memory" }
      },
      llmSqlDb: {
        kind: "mock",
        mock: { recordRuns: true },
        mcp: { server: "llm-sql-db-mcp" }
      },
      bitbucket: {
        kind: "mcp",
        mock: { workspaceRoot: workspace },
        mcp: {
          server: "llm_bitbucket_mcp",
          repository: "your-repository",
          project: "YOUR_PROJECT",
          workspaceRoot: workspace
        }
      }
    },
    execution: {
      enabled: true,
      dryRun: false,
      trustLevel: "mcp-write",
      baseBranch: "main",
      allowRealPrs: true,
      allowMerge: false,
      allowedRepositories: ["different-repository"],
      allowedBaseBranches: ["main"],
      workspaceRoot: workspace
    },
    mcpBridge: {
      mode: "fixture",
      fixtureFile: "",
      fixtures: {},
      command: "",
      args: []
    },
    mockTickets: []
  };

  await writeFile(configPath, JSON.stringify(config, null, 2));

  await assert.rejects(
    () =>
      runHarness({
        configPath,
        modeOverride: "triage-and-execution",
        dryRunOverride: false
      }),
    /repository is not allowed by execution policy/i
  );
});

test("mcp execution can create branch, commit and pull request when config is coherent", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "exodia-execution-mcp-real-"));
  const configPath = path.join(workspace, "harness.config.json");
  const repoWorkspace = await createGitWorkspace();
  const config = {
    mode: "triage-and-execution",
    dryRun: false,
    memory: {
      backend: "file",
      filePath: "./memory.json"
    },
    adapters: {
      jira: {
        kind: "mock",
        mock: { ticketSource: "config.mockTickets" },
        mcp: { server: "atlassian_rovo_mcp" }
      },
      llmMemory: {
        kind: "mock",
        mock: { backend: "file" },
        mcp: { server: "llm_memory" }
      },
      llmSqlDb: {
        kind: "mock",
        mock: { recordRuns: true },
        mcp: { server: "llm-sql-db-mcp" }
      },
      bitbucket: {
        kind: "mcp",
        mock: { workspaceRoot: repoWorkspace },
        mcp: {
          server: "llm_bitbucket_mcp",
          repository: "core-app",
          project: "GEN",
          workspaceRoot: repoWorkspace,
          operations: {
            findOpenPullRequest: {
              action: "findOpenPullRequest",
              enabled: true
            }
          }
        }
      }
    },
    execution: {
      enabled: true,
      dryRun: false,
      baseBranch: "main",
      allowRealPrs: true,
      allowMerge: false,
      workspaceRoot: repoWorkspace
    },
    verification: realModeVerificationConfig,
    mcpBridge: {
      mode: "fixture",
      fixtureFile: "",
      fixtures: {
        "llm_bitbucket_mcp.findOpenPullRequest": null,
        "llm_bitbucket_mcp.createBranch": {
          branchName: "gen-329-real-mcp-execution",
          baseBranch: "main"
        },
        "llm_bitbucket_mcp.checkoutBranch": {
          branchName: "gen-329-real-mcp-execution",
          workspaceRoot: repoWorkspace
        },
        "llm_bitbucket_mcp.createCommit": {
          commitSha: "abc123"
        },
        "llm_bitbucket_mcp.pushBranch": {
          branchName: "gen-329-real-mcp-execution",
          pushed: true
        },
        "llm_bitbucket_mcp.openPullRequest": {
          title: "[GEN-329] Real MCP execution",
          link: "https://example.invalid/pr/329"
        }
      },
      command: "",
      args: []
    },
    mockTickets: [
      {
        key: "GEN-329",
        projectKey: "GEN",
        summary: "Real MCP execution",
        productTarget: "legacy",
        repoTarget: "core-app",
        contextMapping: {
          inScope: true,
          repoTarget: "core-app",
          feasibility: "feasible",
          confidence: 0.96
        }
      }
    ]
  };

  await writeFile(configPath, JSON.stringify(config, null, 2));

  const summary = await runHarness({
    configPath,
    modeOverride: "triage-and-execution",
    dryRunOverride: false
  });

  assert.equal(summary.adapterKinds.bitbucket, "mcp");
  assert.equal(summary.executionDryRun, false);
  assert.equal(summary.execution[0].status, "pr_opened");
  assert.equal(summary.execution[0].pullRequestUrl, "https://example.invalid/pr/329");
  assert.equal(summary.execution[0].ticketCommentStatus, "posted");
  assert.equal(summary.execution[0].ticketCommentId, "mock-pr-comment-GEN-329");
});

test("mcp execution accepts nested pull request responses", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "exodia-execution-nested-pr-"));
  const configPath = path.join(workspace, "harness.config.json");
  const repoWorkspace = await createGitWorkspace();
  const config = {
    mode: "triage-and-execution",
    dryRun: false,
    memory: {
      backend: "file",
      filePath: "./memory.json"
    },
    adapters: {
      jira: {
        kind: "mock",
        mock: { ticketSource: "config.mockTickets" },
        mcp: { server: "atlassian_rovo_mcp" }
      },
      llmMemory: {
        kind: "mock",
        mock: { backend: "file" },
        mcp: { server: "llm_memory" }
      },
      llmSqlDb: {
        kind: "mock",
        mock: { recordRuns: true },
        mcp: { server: "llm-sql-db-mcp" }
      },
      bitbucket: {
        kind: "mcp",
        mock: { workspaceRoot: repoWorkspace },
        mcp: {
          server: "llm_bitbucket_mcp",
          repository: "core-app",
          project: "GEN",
          workspaceRoot: repoWorkspace,
          operations: {
            findOpenPullRequest: {
              action: "findOpenPullRequest",
              enabled: true
            }
          }
        }
      }
    },
    execution: {
      enabled: true,
      dryRun: false,
      baseBranch: "main",
      allowRealPrs: true,
      allowMerge: false,
      workspaceRoot: repoWorkspace
    },
    verification: realModeVerificationConfig,
    mcpBridge: {
      mode: "fixture",
      fixtureFile: "",
      fixtures: {
        "llm_bitbucket_mcp.findOpenPullRequest": null,
        "llm_bitbucket_mcp.createBranch": {
          branchName: "fix/GEN-332-normalize-nested-pr-response",
          baseBranch: "main"
        },
        "llm_bitbucket_mcp.checkoutBranch": {
          branchName: "fix/GEN-332-normalize-nested-pr-response",
          workspaceRoot: repoWorkspace
        },
        "llm_bitbucket_mcp.createCommit": {
          commitSha: "abc332"
        },
        "llm_bitbucket_mcp.pushBranch": {
          branchName: "fix/GEN-332-normalize-nested-pr-response",
          pushed: true
        },
        "llm_bitbucket_mcp.openPullRequest": {
          pullRequest: {
            title: "[GEN-332] Normalize nested PR response",
            links: {
              html: {
                href: "https://example.invalid/pr/332"
              }
            }
          }
        }
      },
      command: "",
      args: []
    },
    mockTickets: [
      {
        key: "GEN-332",
        projectKey: "GEN",
        summary: "Normalize nested PR response",
        productTarget: "legacy",
        repoTarget: "core-app",
        contextMapping: {
          inScope: true,
          repoTarget: "core-app",
          feasibility: "feasible",
          confidence: 0.96
        }
      }
    ]
  };

  await writeFile(configPath, JSON.stringify(config, null, 2));

  const summary = await runHarness({
    configPath,
    modeOverride: "triage-and-execution",
    dryRunOverride: false
  });

  assert.equal(summary.execution[0].status, "pr_opened");
  assert.equal(summary.execution[0].pullRequestUrl, "https://example.invalid/pr/332");
});

test("execution reuses an already open pull request when found in bitbucket", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "exodia-execution-existing-pr-"));
  const configPath = path.join(workspace, "harness.config.json");
  const repoWorkspace = await createGitWorkspace();
  const config = {
    mode: "triage-and-execution",
    dryRun: false,
    memory: {
      backend: "file",
      filePath: "./memory.json"
    },
    adapters: {
      jira: {
        kind: "mock",
        mock: { ticketSource: "config.mockTickets" },
        mcp: { server: "atlassian_rovo_mcp" }
      },
      llmMemory: {
        kind: "mock",
        mock: { backend: "file" },
        mcp: { server: "llm_memory" }
      },
      llmSqlDb: {
        kind: "mock",
        mock: { recordRuns: true },
        mcp: { server: "llm-sql-db-mcp" }
      },
      bitbucket: {
        kind: "mcp",
        mock: { workspaceRoot: repoWorkspace },
        mcp: {
          server: "llm_bitbucket_mcp",
          repository: "core-app",
          project: "GEN",
          workspaceRoot: repoWorkspace,
          operations: {
            findOpenPullRequest: {
              action: "findOpenPullRequest",
              enabled: true
            }
          }
        }
      }
    },
    execution: {
      enabled: true,
      dryRun: false,
      baseBranch: "main",
      allowRealPrs: true,
      allowMerge: false,
      workspaceRoot: repoWorkspace
    },
    verification: realModeVerificationConfig,
    mcpBridge: {
      mode: "fixture",
      fixtureFile: "",
      fixtures: {
        "llm_bitbucket_mcp.checkoutBranch": {
          branchName: "main",
          workspaceRoot: repoWorkspace
        },
        "llm_bitbucket_mcp.findOpenPullRequest": {
          pullRequest: {
            title: "[GEN-330] Existing pull request",
            link: "https://example.invalid/pr/330",
            sourceBranch: "gen-330-reuse-existing-pr"
          }
        }
      },
      command: "",
      args: []
    },
    mockTickets: [
      {
        key: "GEN-330",
        projectKey: "GEN",
        summary: "Reuse existing PR",
        productTarget: "legacy",
        repoTarget: "core-app",
        contextMapping: {
          inScope: true,
          repoTarget: "core-app",
          feasibility: "feasible",
          confidence: 0.96
        }
      }
    ]
  };

  await writeFile(configPath, JSON.stringify(config, null, 2));

  const summary = await runHarness({
    configPath,
    modeOverride: "triage-and-execution",
    dryRunOverride: false
  });

  assert.equal(summary.execution[0].status, "pr_opened");
  assert.equal(summary.execution[0].pullRequestUrl, "https://example.invalid/pr/330");
  assert.match(summary.execution[0].reason, /already open pull request/i);
});

test("execution can ignore an already open pull request when retry mode disables reuse", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "exodia-execution-ignore-existing-pr-"));
  const configPath = path.join(workspace, "harness.config.json");
  const repoWorkspace = await createGitWorkspace();
  const config = {
    mode: "triage-and-execution",
    dryRun: false,
    memory: {
      backend: "file",
      filePath: "./memory.json"
    },
    adapters: {
      jira: {
        kind: "mock",
        mock: { ticketSource: "config.mockTickets" },
        mcp: { server: "atlassian_rovo_mcp" }
      },
      llmMemory: {
        kind: "mock",
        mock: { backend: "file" },
        mcp: { server: "llm_memory" }
      },
      llmSqlDb: {
        kind: "mock",
        mock: { recordRuns: true },
        mcp: { server: "llm-sql-db-mcp" }
      },
      bitbucket: {
        kind: "mcp",
        mock: { workspaceRoot: repoWorkspace },
        mcp: {
          server: "llm_bitbucket_mcp",
          repository: "core-app",
          project: "GEN",
          workspaceRoot: repoWorkspace
        }
      }
    },
    execution: {
      enabled: true,
      dryRun: false,
      baseBranch: "main",
      allowRealPrs: true,
      allowMerge: false,
      reuseOpenPullRequests: false,
      workspaceRoot: repoWorkspace
    },
    verification: realModeVerificationConfig,
    mcpBridge: {
      mode: "fixture",
      fixtureFile: "",
      fixtures: {
        "llm_bitbucket_mcp.findOpenPullRequest": {
          pullRequest: {
            title: "[GEN-331] Stale pull request",
            link: "https://example.invalid/pr/stale",
            sourceBranch: "feat/GEN-331-ignore-existing-pr-for-retry"
          }
        },
        "llm_bitbucket_mcp.createBranch": {
          branchName: "feat/GEN-331-ignore-existing-pr-for-retry",
          baseBranch: "main"
        },
        "llm_bitbucket_mcp.checkoutBranch": {
          branchName: "feat/GEN-331-ignore-existing-pr-for-retry",
          workspaceRoot: repoWorkspace
        },
        "llm_bitbucket_mcp.createCommit": {
          commitSha: "def456"
        },
        "llm_bitbucket_mcp.pushBranch": {
          branchName: "feat/GEN-331-ignore-existing-pr-for-retry",
          pushed: true
        },
        "llm_bitbucket_mcp.openPullRequest": {
          title: "[GEN-331] Retry pull request",
          link: "https://example.invalid/pr/331"
        }
      },
      command: "",
      args: []
    },
    mockTickets: [
      {
        key: "GEN-331",
        projectKey: "GEN",
        summary: "Ignore existing PR for retry",
        productTarget: "legacy",
        repoTarget: "core-app",
        contextMapping: {
          inScope: true,
          repoTarget: "core-app",
          feasibility: "feasible",
          confidence: 0.96
        }
      }
    ]
  };

  await writeFile(configPath, JSON.stringify(config, null, 2));

  const summary = await runHarness({
    configPath,
    modeOverride: "triage-and-execution",
    dryRunOverride: false
  });

  assert.equal(summary.execution[0].status, "pr_opened");
  assert.equal(summary.execution[0].pullRequestUrl, "https://example.invalid/pr/331");
  assert.doesNotMatch(summary.execution[0].reason, /already open pull request/i);
});

test("run summary includes a readable audit trail", async () => {
  const { summary } = await runExecutionScenario({
    mockTickets: [
      {
        key: "GEN-331",
        projectKey: "GEN",
        summary: "Audit trail sample",
        repoTarget: "core-app",
        contextMapping: {
          inScope: true,
          repoTarget: "core-app",
          feasibility: "feasible",
          confidence: 0.95
        }
      }
    ]
  });

  assert.ok(Array.isArray(summary.auditTrail));
  assert.ok(summary.auditTrail.length >= 4);
  assert.equal(summary.auditTrail[0].phase, "run");
  assert.match(summary.finalReport, /Exodia Final Report/);
});

