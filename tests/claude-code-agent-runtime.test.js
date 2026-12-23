import test from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { buildAgentRuntime } from "../src/agent-runtime/build-agent-runtime.js";
import { normalizeAgentRuntimeConfig } from "../src/agent-runtime/agent-runtime-contracts.js";
import { buildClaudeCodeEnv } from "../src/agent-runtime/claude-code-agent-runtime-adapter.js";
import { buildCommandRules, hardeningArgs, resolveClaudeCodeToolPolicy } from "../src/agent-runtime/claude-code-args.js";
import { argValue, createFakeClaude, createTargetWorktree, phaseOutputs } from "./helpers/fake-claude.js";

const allowedCommandPrefixes = [["npm", "test"], ["node", "--test"]];

async function createRuntime({ scenario, provider = {}, config = {}, processEnv, logger, workspaceRoot } = {}) {
  const fake = await createFakeClaude(scenario);
  const target = workspaceRoot ?? (await createTargetWorktree());
  const runtime = buildAgentRuntime(
    {
      enabled: true,
      provider: "claude-code",
      workspaceRoot: target,
      ...config,
      providers: { "claude-code": { command: fake.command, ...provider } }
    },
    logger,
    { allowedCommandPrefixes, processEnv: { ...process.env, ...processEnv } }
  );
  return { runtime, fake, target };
}

const ticket = { key: "GEN-1", summary: "sum is wrong" };

test("read-only phases run hardened, in the target worktree, with the prompt on stdin", async () => {
  const { runtime, fake, target } = await createRuntime({
    provider: { model: "sonnet", phaseModels: { audit: "opus" }, effort: "low", maxBudgetUsd: 0.5, maxTurns: { analysis: 7 } }
  });

  const analysis = await runtime.analyzeTicket({ prompt: "TRUSTED RULES", ticket, executionMode: "real" });
  const audit = await runtime.auditProposal({ prompt: "p", ticket });
  await runtime.verifyImplementation({ prompt: "p", ticket, executionMode: "dry-run-mcp" });

  assert.equal(analysis.status, "proposal_ready");
  assert.equal(analysis.provider, "claude-code");
  assert.equal(analysis.model, "sonnet");
  assert.equal(audit.model, "opus");

  const calls = await fake.calls();
  assert.deepEqual(calls.map((call) => call.phase), ["analysis", "audit", "implementation_verification"]);
  for (const call of calls) {
    for (const flag of hardeningArgs) {
      assert.ok(call.args.includes(flag), `${call.phase} misses ${flag}`);
    }
    assert.equal(argValue(call.args, "--tools"), "Read,Grep,Glob");
    assert.equal(call.args.includes("--allowedTools"), false);
    assert.equal(call.cwd, target);
    assert.equal(argValue(call.args, "--max-budget-usd"), "0.500000");
  }

  const [first, second] = calls;
  assert.equal(argValue(first.args, "--max-turns"), "7");
  assert.equal(argValue(first.args, "--effort"), "low");
  assert.equal(argValue(second.args, "--model"), "opus");
  assert.equal(first.args.some((arg) => arg.includes("sum is wrong") || arg.includes("TRUSTED RULES")), false);
  const [trusted, untrusted] = first.input.split("\n<exodia_untrusted_input>\n");
  assert.match(trusted, /TRUSTED RULES/);
  assert.doesNotMatch(trusted, /sum is wrong/);
  assert.match(untrusted, /sum is wrong/);
  assert.doesNotMatch(untrusted, /TRUSTED RULES/);
});

test("only a real implementation gets write tools, and Bash only for allowlisted prefixes", async () => {
  const { runtime, fake, target } = await createRuntime({
    scenario: {
      phases: {
        implementation: {
          output: { ...phaseOutputs.implementation, changedFiles: ["made/up.js"] },
          writeFiles: { "src/sum.js": "export const sum = (a, b) => a + b;\n", "src/new.js": "\n" }
        }
      }
    }
  });

  for (const executionMode of ["dry-run-mock", "dry-run-mcp", "", "REAL"]) {
    const policy = resolveClaudeCodeToolPolicy({ phase: "implementation", executionMode, allowedCommandPrefixes });
    assert.deepEqual(policy.tools, ["Read", "Grep", "Glob"], executionMode);
    assert.deepEqual(policy.allowedTools, []);
  }

  const implementation = await runtime.implementPlan({ prompt: "p", ticket, executionMode: "real", workspaceRoot: target });
  // git is the source of truth for what changed, not the model
  assert.deepEqual(implementation.changedFiles.toSorted(), ["src/new.js", "src/sum.js"]);

  const verification = await runtime.verifyImplementation({ prompt: "p", ticket, executionMode: "real", implementation });
  assert.equal(verification.status, "passed");

  const [write, review] = await fake.calls();
  assert.equal(argValue(write.args, "--tools"), "Read,Grep,Glob,Edit,Write,Bash");
  assert.equal(argValue(write.args, "--allowedTools"), "Edit,Write,Bash(npm test *),Bash(node --test *)");
  assert.equal(argValue(review.args, "--tools"), "Read,Grep,Glob");
  assert.match(review.input, /workspaceDiff/);
  assert.match(review.input, /\+export const sum = \(a, b\) => a \+ b;/);
});

test("allowCommands false removes Bash and unsafe prefixes never become permission rules", () => {
  const policy = resolveClaudeCodeToolPolicy({
    phase: "implementation",
    executionMode: "real",
    allowCommands: false,
    allowedCommandPrefixes
  });
  assert.deepEqual(policy.tools, ["Read", "Grep", "Glob", "Edit", "Write"]);
  assert.deepEqual(policy.allowedTools, ["Edit", "Write"]);

  const rules = buildCommandRules([["npm", "test"], ["npm", "*"], ["x),Bash(rm"], ["a,b"], ["npm test && rm"], [], "npm"]);
  assert.deepEqual(rules.rules, ["Bash(npm test *)"]);
  assert.deepEqual(rules.rejected, ["npm *", "x),Bash(rm", "a,b", "npm test && rm"]);
});

test("the API key is forwarded only when auth is api-key", async () => {
  const processEnv = { PATH: "/bin", ANTHROPIC_API_KEY: "k", ANTHROPIC_AUTH_TOKEN: "t", CLAUDE_CODE_OAUTH_TOKEN: "o", JIRA_TOKEN: "j" };
  const subscription = buildClaudeCodeEnv({
    providerConfig: { auth: "subscription", envPassthrough: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"] },
    processEnv
  });
  assert.deepEqual(subscription, { PATH: "/bin", CLAUDE_CODE_OAUTH_TOKEN: "o" });

  const apiKey = buildClaudeCodeEnv({ providerConfig: { auth: "api-key", envPassthrough: ["CLAUDE_CODE_OAUTH_TOKEN"] }, processEnv });
  assert.deepEqual(apiKey, { PATH: "/bin", ANTHROPIC_API_KEY: "k" });

  const { runtime, fake } = await createRuntime({
    provider: { envPassthrough: ["EXTRA_NAME"] },
    processEnv: { ANTHROPIC_API_KEY: "k", EXTRA_NAME: "x", UNRELATED_SECRET: "s" }
  });
  await runtime.analyzeTicket({ prompt: "p", ticket });
  const [call] = await fake.calls();
  assert.equal(call.env.ANTHROPIC_API_KEY, undefined);
  assert.equal(call.env.UNRELATED_SECRET, undefined);
  assert.equal(call.env.EXTRA_NAME, "x");

  const missing = await createRuntime({ provider: { auth: "api-key" }, processEnv: { ANTHROPIC_API_KEY: "" } });
  await assert.rejects(missing.runtime.analyzeTicket({ prompt: "p", ticket }), { code: "AGENT_RUNTIME_NOT_AUTHENTICATED" });
  assert.equal((await missing.fake.calls()).length, 0);
});

test("an unsupported hardening flag stops the call instead of being dropped", async () => {
  for (const flag of ["--restricted", "--permission-prompts", "--max-turns"]) {
    const { runtime, fake } = await createRuntime({ scenario: { version: "2.0.1", unsupportedFlags: [flag] } });
    await assert.rejects(runtime.analyzeTicket({ prompt: "p", ticket }), (error) => {
      assert.equal(error.code, "AGENT_RUNTIME_UNSUPPORTED_CLI");
      assert.match(error.message, new RegExp(`2\\.0\\.1 does not support ${flag}`));
      assert.match(error.message, /claude update/);
      return true;
    });
    assert.equal((await fake.calls()).length, 0);
  }
});

test("failures map to specific codes and their cost is still recorded", async () => {
  const error = (envelope, costUsd = 0.02) => ({ costUsd, exitCode: 1, output: undefined, envelope: { is_error: true, ...envelope } });
  const cases = [
    [error({ subtype: "error_max_turns", errors: ["Reached maximum number of turns (1)"] }), "AGENT_RUNTIME_MAX_TURNS"],
    [error({ subtype: "error_max_budget_usd", errors: ["Reached maximum budget"] }), "AGENT_RUNTIME_CALL_BUDGET_EXCEEDED"],
    [error({ subtype: "error_max_structured_output_retries" }), "AGENT_RUNTIME_MISSING_STRUCTURED_OUTPUT"],
    [error({ subtype: "success", api_error_status: 401, result: "Failed to authenticate." }), "AGENT_RUNTIME_NOT_AUTHENTICATED"],
    [error({ subtype: "success", result: "Not logged in · Please run /login" }), "AGENT_RUNTIME_NOT_AUTHENTICATED"],
    [error({ subtype: "success", api_error_status: 529, result: "Overloaded" }), "AGENT_RUNTIME_API_ERROR"],
    [{ costUsd: 0.02 }, "AGENT_RUNTIME_MISSING_STRUCTURED_OUTPUT"]
  ];

  for (const [response, code] of cases) {
    const { runtime } = await createRuntime({ scenario: { phases: { analysis: response } } });
    await assert.rejects(runtime.analyzeTicket({ prompt: "p", ticket }), { code });
    assert.equal(runtime.usageLedger.summary().costUsd, 0.02, code);
  }

  const crashed = await createRuntime({
    scenario: { phases: { analysis: { stdout: "", stderr: `boom ${"sk-ant-"}${"a".repeat(30)}`, exitCode: 3 } } }
  });
  await assert.rejects(crashed.runtime.analyzeTicket({ prompt: "p", ticket }), (error) => {
    assert.equal(error.code, "AGENT_RUNTIME_SUBPROCESS_FAILED");
    assert.doesNotMatch(JSON.stringify(error.diagnostics), /sk-ant-a/);
    assert.equal(error.diagnostics.metadata.exitCode, 3);
    assert.equal(error.diagnostics.metadata.cliVersion, "2.1.355");
    assert.ok(error.diagnostics.args.includes("<phase schema>"));
    return true;
  });

  const garbage = await createRuntime({ scenario: { phases: { analysis: { stdout: "hello" } } } });
  await assert.rejects(garbage.runtime.analyzeTicket({ prompt: "p", ticket }), { code: "AGENT_RUNTIME_INVALID_JSON" });

  const missing = await createRuntime({ provider: { command: path.resolve("no-such-claude") } });
  await assert.rejects(missing.runtime.analyzeTicket({ prompt: "p", ticket }), { code: "AGENT_RUNTIME_NOT_FOUND" });
});

test("an interrupted call is charged at its cap, because it reports nothing", async () => {
  const controller = new AbortController();
  const { runtime, fake } = await createRuntime({
    scenario: { phases: { analysis: { output: phaseOutputs.analysis, hangMs: 60000 } } },
    provider: { maxBudgetUsd: 0.4 }
  });
  runtime.abortSignal = controller.signal;
  const seen = [];
  runtime.onUsage = (usage) => seen.push(usage);
  const running = runtime.analyzeTicket({ prompt: "p", ticket, executionMode: "real" }).catch((error) => error);
  while ((await fake.calls()).length === 0) {
    await delay(50);
  }
  controller.abort();
  await running;

  const usage = runtime.usageLedger.summary();
  assert.deepEqual([usage.costUsd, usage.estimatedCalls], [0.4, 1]);
  assert.deepEqual(seen, [{ ticketKey: "GEN-1", costUsd: 0.4, totalUsd: 0.4 }]);
});

test("a timeout kills the process and charges the call cap to the run", async () => {
  const { runtime } = await createRuntime({
    scenario: { phases: { implementation: { hangMs: 60000 } } },
    provider: { timeoutMs: 1000, maxBudgetUsd: 0.4 }
  });
  const result = await runtime.implementPlan({ prompt: "p", ticket, executionMode: "real" });
  assert.equal(result.status, "failed");
  assert.equal(result.failureKind, "runtime_timeout");
  assert.equal(result.runtimeDiagnostics.timedOut, true);
  const usage = runtime.usageLedger.summary();
  assert.equal(usage.costUsd, 0.4);
  assert.equal(usage.estimatedCalls, 1);
});

test("usage is aggregated by phase and ticket and logged without ticket text", async () => {
  const logged = [];
  const { runtime } = await createRuntime({ logger: { info: (message, details) => logged.push({ message, details }) } });
  await runtime.analyzeTicket({ prompt: "p", ticket });
  await runtime.auditProposal({ prompt: "p", ticket });
  await runtime.analyzeTicket({ prompt: "p", ticket: { key: "GEN-2" } });

  const usage = runtime.usageLedger.summary();
  assert.equal(usage.calls, 3);
  assert.equal(usage.costUsd, 0.03);
  assert.equal(usage.inputTokens, 300);
  assert.equal(usage.cacheReadTokens, 1500);
  assert.equal(usage.byPhase.analysis.calls, 2);
  assert.equal(usage.byTicket["GEN-1"].calls, 2);
  assert.equal(logged[0].details.model, "claude-main");
  assert.doesNotMatch(JSON.stringify(logged), /sum is wrong/);
});

test("the run budget caps each call and stops new ones", async () => {
  const { runtime, fake } = await createRuntime({
    config: { budget: { maxUsdPerRun: 0.03 } },
    provider: { maxBudgetUsd: 0.025 },
    scenario: {
      phases: {
        analysis: { output: phaseOutputs.analysis, costUsd: 0.02 },
        audit: { costUsd: 0.01, exitCode: 1, envelope: { is_error: true, subtype: "error_max_budget_usd" } }
      }
    }
  });
  await runtime.analyzeTicket({ prompt: "p", ticket });
  // the second call dies on what was left of the run budget, so it is a run limit and not a ticket failure
  await assert.rejects(runtime.auditProposal({ prompt: "p", ticket }), { code: "AGENT_RUNTIME_RUN_BUDGET_EXHAUSTED" });
  await assert.rejects(runtime.implementPlan({ prompt: "p", ticket, executionMode: "real" }), {
    code: "AGENT_RUNTIME_RUN_BUDGET_EXHAUSTED"
  });

  const calls = await fake.calls();
  assert.deepEqual(calls.map((call) => argValue(call.args, "--max-budget-usd")), ["0.025000", "0.010000"]);
  assert.equal(runtime.usageLedger.summary().budget.exhausted, true);
});

test("claude-code never falls back to the current directory", async () => {
  const fake = await createFakeClaude();
  const runtime = buildAgentRuntime({ enabled: true, provider: "claude-code", providers: { "claude-code": { command: fake.command } } });
  await assert.rejects(runtime.analyzeTicket({ prompt: "p", ticket }), { code: "AGENT_RUNTIME_WORKSPACE_MISSING" });
  assert.equal((await fake.calls()).length, 0);
});

test("configuration cannot smuggle CLI options and normalizes idempotently", () => {
  const build = (provider) => normalizeAgentRuntimeConfig({ provider: "claude-code", model: "opus", providers: { "claude-code": provider } });
  assert.throws(() => build({ args: ["--dangerously-skip-permissions"] }), /not CLI options/);
  assert.throws(() => build({ auth: "magic" }), /auth/);
  assert.throws(() => build({ effort: "extreme" }), /effort/);
  const normalized = build({ maxTurns: { audit: 3 } });
  assert.equal(normalized.providers["claude-code"].model, "opus");
  assert.equal(normalized.providers["claude-code"].maxTurns.audit, 3);
  assert.deepEqual(normalizeAgentRuntimeConfig(normalized), normalized);
});

test("a planted executable in the target worktree is never started", async () => {
  const target = await createTargetWorktree();
  await writeFile(path.join(target, process.platform === "win32" ? "claude.exe" : "claude"), "not a program", { mode: 0o755 });
  const { runtime } = await createRuntime({
    workspaceRoot: target,
    provider: { command: "claude" },
    processEnv: { PATH: `.${path.delimiter}src`, Path: `.${path.delimiter}src` }
  });
  await assert.rejects(runtime.analyzeTicket({ prompt: "p", ticket }), { code: "AGENT_RUNTIME_NOT_FOUND" });
});
