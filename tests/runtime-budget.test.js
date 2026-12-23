import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { ExecutionAgent } from "../src/agents/execution-agent.js";
import { VerificationAgent } from "../src/agents/verification-agent.js";
import { MockAgentRuntimeAdapter } from "../src/agent-runtime/mock-agent-runtime-adapter.js";
import { RuntimeUsageLedger } from "../src/agent-runtime/runtime-usage-ledger.js";
import { runHarness } from "../src/orchestration/run-harness.js";
import { createFakeClaude, createTargetWorktree, phaseOutputs } from "./helpers/fake-claude.js";

const contextMapping = {
  inScope: true,
  productTarget: "public-app",
  repoTarget: "public-web",
  area: "math",
  feasibility: "feasible",
  confidence: 0.95
};

async function writeHarnessConfig({ command, target, maxUsdPerRun }) {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "exodia-budget-"));
  const configPath = path.join(workspace, "harness.config.json");
  await writeFile(
    configPath,
    JSON.stringify({
      mode: "triage-and-execution",
      dryRun: true,
      memory: { filePath: "./memory.json" },
      workflow: { stateFile: "./workflow.json" },
      logging: { level: "silent", file: { enabled: true, rootDir: "./logs" } },
      execution: { enabled: true, dryRun: true, workspaceRoot: target },
      verification: { sensitiveScan: { enabled: false } },
      agentRuntime: {
        enabled: true,
        provider: "claude-code",
        workspaceRoot: target,
        artifactFile: "./artifacts.json",
        implementationArtifactFile: "./implementation.json",
        budget: { maxUsdPerRun },
        providers: { "claude-code": { command } }
      },
      mockTickets: ["GEN-1", "GEN-2"].map((key) => ({ key, projectKey: "GEN", summary: `Ticket ${key}`, contextMapping }))
    })
  );
  return { configPath, readJson: async (name) => JSON.parse(await readFile(path.join(workspace, name), "utf8")) };
}

test("tickets beyond the run budget are deferred, not remembered, and picked up by the next run", async () => {
  const fake = await createFakeClaude();
  const target = await createTargetWorktree();
  const { configPath, readJson } = await writeHarnessConfig({ command: fake.command, target, maxUsdPerRun: 0.01 });

  const first = await runHarness({ configPath });
  assert.deepEqual(first.triage.map((item) => item.status_decision), ["feasible", "deferred_budget"]);
  assert.deepEqual(first.verification.map((item) => item.status), ["deferred_budget"]);
  assert.deepEqual(first.execution, []);
  assert.match(first.triage[1].short_reason, /run budget reached: \$0\.0100 spent of \$0\.01/);
  assert.equal(first.runtimeUsage.calls, 1);
  assert.equal(first.runtimeUsage.budget.exhausted, true);
  assert.match(first.finalReport, /Runtime usage: calls=1 cost=\$0\.0100/);
  assert.match(first.executionReport, /Runtime budget: \$0\.01 per run \(reached\)/);

  const memory = await readJson("memory.json");
  assert.deepEqual(memory.map((record) => [record.ticket_key, record.last_outcome]), [["GEN-1", "triaged"]]);
  const workflow = await readJson("workflow.json");
  assert.equal(workflow.find((record) => record.ticketKey === "GEN-2").state, "new");
  assert.equal(workflow.find((record) => record.ticketKey === "GEN-1").state, "approved_for_analysis");

  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.agentRuntime.budget.maxUsdPerRun = 0;
  await writeFile(configPath, JSON.stringify(config));
  const second = await runHarness({ configPath });
  assert.deepEqual(second.triage.map((item) => item.status_decision), ["feasible", "feasible"]);
  assert.deepEqual(second.verification.map((item) => item.status), ["approved", "approved"]);
  assert.equal(second.runtimeUsage.byTicket["GEN-2"].calls, 2, "one analysis and one audit");
  assert.equal(second.runtimeUsage.byPhase.audit.calls, 2);
  assert.match(second.finalReport, /- ticket GEN-2: calls=2/);
});

function createExecutionAgent({ agentRuntime, memory, calls }) {
  return new ExecutionAgent({
    bitbucketAdapter: {
      kind: "mcp",
      baseBranch: "main",
      workspaceRoot: "workspace",
      assertNoMergePolicy: async () => {},
      planBranch: (ticket) => `bugfix/${ticket.key}`,
      findOpenPullRequest: async () => null,
      createBranch: async (ticket) => calls.push(`create:${ticket.key}`),
      checkoutBranch: async () => {},
      resetWorkspace: async (ticket) => calls.push(`reset:${ticket.key}`)
    },
    ticketMemoryAdapter: { upsertRecords: async (records) => memory.push(...records) },
    sqlDbAdapter: {},
    executionConfig: { enabled: true, dryRun: false, trustLevel: "mcp-write", allowRealPrs: true, workspaceRoot: "workspace" },
    verificationConfig: { allowNoChecks: true, allowedPathPrefixesByRepo: { "public-web": ["src"] } },
    agentRuntime
  });
}

test("a budget reached in the middle of an implementation resets the worktree and defers the ticket", async () => {
  class SpendingRuntime extends MockAgentRuntimeAdapter {
    async invoke(phase, input) {
      this.recordUsage(phase, input, { costUsd: 1 });
      return phaseOutputs[phase];
    }
  }
  const memory = [];
  const calls = [];
  const agentRuntime = new SpendingRuntime({ enabled: true, budget: { maxUsdPerRun: 1 } });
  const items = ["GEN-1", "GEN-2"].map((key) => ({
    ticket: { key, projectKey: "GEN", summary: "s" },
    decision: { status_decision: "feasible", product_target: "public-app", repo_target: "public-web", confidence: 0.9 }
  }));

  const results = await createExecutionAgent({ agentRuntime, memory, calls }).run(items);

  assert.deepEqual(results.map((result) => result.status), ["deferred_budget", "deferred_budget"]);
  // GEN-1 ran out before its verification; GEN-2 never touches git
  assert.deepEqual(calls, ["create:GEN-1", "reset:GEN-1"]);
  assert.deepEqual(memory, []);
});

test("a failing refinement leaves the ticket in review instead of aborting the run", async () => {
  class FlakyRuntime extends MockAgentRuntimeAdapter {
    async invoke(phase, input) {
      if (phase === "audit") {
        return { ...phaseOutputs.audit, verdict: "needs_refinement", summary: "tighten the plan" };
      }
      if (input.auditFeedback) {
        throw new Error("runtime unavailable");
      }
      return phaseOutputs.analysis;
    }
  }
  const agent = new VerificationAgent({
    bitbucketAdapter: { planBranch: (ticket) => `bugfix/${ticket.key}` },
    verificationConfig: {},
    agentRuntime: new FlakyRuntime({ enabled: true }),
    runtimePromptConfig: {}
  });
  const [result] = await agent.run([
    {
      ticket: { key: "GEN-1", projectKey: "GEN", summary: "s" },
      decision: { status_decision: "feasible", product_target: "public-app", repo_target: "public-web", confidence: 0.9 }
    }
  ]);
  assert.equal(result.status, "needs_review");
  assert.equal(result.reason, "tighten the plan");
});

test("the ledger ignores malformed numbers and is unlimited by default", () => {
  const ledger = new RuntimeUsageLedger();
  ledger.record({ phase: "audit", ticketKey: "GEN-1", usage: { costUsd: Number.NaN, inputTokens: -5, outputTokens: "7" } });
  ledger.record({});
  assert.equal(ledger.remainingUsd(), Infinity);
  const summary = ledger.summary();
  assert.equal(summary.calls, 1);
  assert.equal(summary.costUsd, 0);
  assert.equal(summary.outputTokens, 7);
  assert.equal(summary.budget.exhausted, false);
});
