import os from "node:os";
import path from "node:path";
import { AgentRuntimeAdapter } from "./agent-runtime-adapter.js";
import { buildClaudeCodeArgs, resolveClaudeCodeToolPolicy } from "./claude-code-args.js";
import { describeMissingFlags, probeClaudeCodeCapabilities } from "./claude-code-capabilities.js";
import { resolveClaudeCodeLauncher } from "./claude-code-launcher.js";
import { runProcess } from "../process/run-process.js";
import { runUntrusted } from "../process/run-untrusted.js";
import { buildClaudeCodePrompt } from "./claude-code-prompt.js";
import { interpretClaudeCodeOutcome } from "./claude-code-result.js";
import { buildClaudeCodeSchema } from "./claude-code-schema.js";
import { AgentRuntimeInvocationError, buildRuntimeDiagnostics } from "./runtime-diagnostics.js";
import { buildRuntimeProcessEnv } from "./runtime-process-policy.js";
import { listWorkspaceChanges, readWorkspaceDiff } from "./workspace-changes.js";

const apiKeyVariables = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"];
const subscriptionTokenVariable = "CLAUDE_CODE_OAUTH_TOKEN";

/**
 * With a subscription the API key is withheld even when it is set or listed in envPassthrough:
 * the CLI would silently bill the API instead. With an API key the subscription token is withheld.
 */
export function buildClaudeCodeEnv({ providerConfig = {}, processEnv = process.env } = {}) {
  const usesApiKey = providerConfig.auth === "api-key";
  const forbidden = new Set(usesApiKey ? [subscriptionTokenVariable] : apiKeyVariables);
  const envPassthrough = [
    ...(providerConfig.envPassthrough ?? []),
    usesApiKey ? "ANTHROPIC_API_KEY" : subscriptionTokenVariable
  ].filter((name) => !forbidden.has(name.toUpperCase()));

  return buildRuntimeProcessEnv({ providerConfig: { envPassthrough }, processEnv });
}

function describeArgs(args) {
  return args.map((arg, index) => (args[index - 1] === "--json-schema" ? "<phase schema>" : arg));
}

export class ClaudeCodeAgentRuntimeAdapter extends AgentRuntimeAdapter {
  constructor(config = {}, options = {}) {
    super(config, options);
    this.allowedCommandPrefixes = options.allowedCommandPrefixes ?? [];
    this.fallbackWorkspaceRoot = options.fallbackWorkspaceRoot ?? "";
    this.processEnv = options.processEnv ?? process.env;
  }

  resolvePhaseModel(phase) {
    return this.getProviderConfig().phaseModels?.[phase] || this.model;
  }

  getMetadata(phase) {
    return { phase, provider: this.provider, model: this.resolvePhaseModel(phase) };
  }

  buildError(phase, code, message, details = {}) {
    return new AgentRuntimeInvocationError(message, {
      code,
      diagnostics: buildRuntimeDiagnostics({ ...this.getMetadata(phase), code, message, ...details })
    });
  }

  resolveWorkspaceRoot(phase, input) {
    const workspaceRoot = input?.workspaceRoot || this.config.workspaceRoot || this.fallbackWorkspaceRoot;
    if (!workspaceRoot) {
      throw this.buildError(
        phase,
        "AGENT_RUNTIME_WORKSPACE_MISSING",
        "claude-code requires agentRuntime.workspaceRoot (the target worktree); it never falls back to the current directory"
      );
    }
    return path.resolve(workspaceRoot);
  }

  /** Resolves the CLI, its environment and its capabilities; fails closed when a hardening flag is unsupported. */
  async prepareCli(phase) {
    const providerConfig = this.getProviderConfig();
    const env = buildClaudeCodeEnv({ providerConfig, processEnv: this.processEnv });
    if (providerConfig.auth === "api-key" && !env.ANTHROPIC_API_KEY) {
      throw this.buildError(
        phase,
        "AGENT_RUNTIME_NOT_AUTHENTICATED",
        'claude-code auth is "api-key" but ANTHROPIC_API_KEY is not set'
      );
    }

    let launcher;
    let capabilities;
    try {
      launcher = resolveClaudeCodeLauncher({ command: providerConfig.command, env });
      launcher.prefixArgs.push(...providerConfig.args);
      capabilities = await probeClaudeCodeCapabilities({ launcher, env });
    } catch (error) {
      throw this.buildError(phase, "AGENT_RUNTIME_NOT_FOUND", error.message, { command: providerConfig.command });
    }

    if (capabilities.missingFlags.length > 0) {
      throw this.buildError(phase, "AGENT_RUNTIME_UNSUPPORTED_CLI", describeMissingFlags(capabilities), {
        command: launcher.command
      });
    }
    return { launcher, env, capabilities };
  }

  /** Free checks for `doctor`: version, flags and sign-in state. */
  async inspectCli() {
    const { launcher, env, capabilities } = await this.prepareCli("analysis");
    if (this.getProviderConfig().auth === "api-key") {
      return { capabilities, loggedIn: true, authMethod: "ANTHROPIC_API_KEY, not verified" };
    }

    const outcome = await runProcess({
      command: launcher.command,
      args: [...launcher.prefixArgs, "auth", "status"],
      cwd: os.tmpdir(),
      env,
      timeoutMs: 30000
    });
    let status = {};
    try {
      status = JSON.parse(outcome.stdout);
    } catch {
      // an unreadable answer counts as not signed in
    }
    return { capabilities, loggedIn: status.loggedIn === true, authMethod: status.authMethod ?? "unknown" };
  }

  /** One minimal paid call with the read-only policy; proves credentials, flags and structured output. */
  async probeCall() {
    await this.runCli("audit", {
      input: {},
      prompt: "Connectivity check. Do not use any tool. Answer with ok set to true.",
      schema: {
        type: "object",
        properties: { ok: { type: "boolean" } },
        required: ["ok"],
        additionalProperties: false
      },
      toolPolicy: resolveClaudeCodeToolPolicy({ phase: "audit" }),
      cwd: os.tmpdir()
    });
    return this.usageLedger.summary();
  }

  resolveCallBudget() {
    const perCall = this.getProviderConfig().maxBudgetUsd;
    const remaining = this.usageLedger.remainingUsd();
    if (!Number.isFinite(remaining)) {
      return perCall;
    }
    return perCall > 0 ? Math.min(perCall, remaining) : remaining;
  }

  async runCli(phase, { input, prompt, schema, toolPolicy, cwd }) {
    const providerConfig = this.getProviderConfig();
    const { launcher, env, capabilities } = await this.prepareCli(phase);
    const maxBudgetUsd = this.resolveCallBudget();
    const { timeoutMs } = providerConfig;
    const args = buildClaudeCodeArgs({
      schema,
      toolPolicy,
      model: this.resolvePhaseModel(phase),
      effort: providerConfig.effort,
      maxTurns: providerConfig.maxTurns[phase],
      maxBudgetUsd
    });
    const startedAt = new Date();
    const outcome = await runUntrusted({
      hooks: this.runGitHooks,
      command: launcher.command,
      args: [...launcher.prefixArgs, ...args],
      cwd,
      env,
      input: prompt,
      timeoutMs,
      signal: this.abortSignal,
      childRegistry: this.childRegistry
    });
    const endedAt = new Date();
    const { result, usage, failure } = interpretClaudeCodeOutcome(outcome, { timeoutMs });

    const interrupted = !usage && Boolean(this.abortSignal?.aborted);
    if (usage || outcome.timedOut || interrupted) {
      // A killed call reports nothing, so its cap (when there is one) is charged to the run budget.
      await this.recordUsage(
        phase,
        input,
        usage ?? { costUsd: maxBudgetUsd, costEstimated: true, durationMs: endedAt - startedAt }
      );
    }

    if (interrupted) {
      this.logger?.warn?.("Claude Code call interrupted, its cost is counted at the cap of the call", {
        phase,
        ticketKey: input?.ticket?.key ?? "",
        maxBudgetUsd
      });
    }

    if (outcome.incident) {
      throw outcome.incident;
    }

    if (failure) {
      if (failure.code === "AGENT_RUNTIME_CALL_BUDGET_EXCEEDED") {
        this.assertRunBudget(phase);
      }
      throw this.buildError(phase, failure.code, failure.message, {
        command: launcher.command,
        args: describeArgs(args),
        cwd,
        timeoutMs,
        timedOut: outcome.timedOut,
        stdout: outcome.stdout,
        stderr: outcome.stderr,
        startedAt: startedAt.toISOString(),
        endedAt: endedAt.toISOString(),
        metadata: { ...failure.metadata, cliVersion: capabilities.version }
      });
    }

    if (usage.permissionDenials > 0) {
      this.logger?.warn?.("Claude Code tool calls were denied by policy", {
        phase,
        ticketKey: input?.ticket?.key ?? "",
        permissionDenials: usage.permissionDenials
      });
    }
    return result;
  }

  async invoke(phase, input = {}) {
    const cwd = this.resolveWorkspaceRoot(phase, input);
    const isReal = input?.executionMode === "real";
    const toolPolicy = resolveClaudeCodeToolPolicy({
      phase,
      executionMode: input?.executionMode,
      allowCommands: this.getProviderConfig().allowCommands,
      allowedCommandPrefixes: this.allowedCommandPrefixes
    });
    if (toolPolicy.rejectedCommands.length > 0) {
      this.logger?.warn?.("Command prefixes ignored: they cannot be expressed as a safe permission rule", {
        commands: toolPolicy.rejectedCommands
      });
    }

    const workspaceDiff = isReal && phase === "implementation_verification" ? await readWorkspaceDiff(cwd) : null;
    const result = await this.runCli(phase, {
      input,
      prompt: buildClaudeCodePrompt({
        phase,
        input: workspaceDiff ? { ...input, workspaceDiff } : input,
        toolPolicy
      }),
      schema: buildClaudeCodeSchema(phase),
      toolPolicy,
      cwd
    });

    if (!toolPolicy.writable) {
      return result;
    }

    // What git reports wins over what the model claims to have changed.
    const changedFiles = await listWorkspaceChanges(cwd);
    return changedFiles ? { ...result, changedFiles } : result;
  }
}
