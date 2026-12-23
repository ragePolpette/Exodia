import {
  assertAgentRuntimePhase,
  normalizeAgentRuntimeConfig,
  normalizeAnalysisResult,
  normalizeAuditResult,
  normalizeImplementationVerificationResult,
  normalizeImplementationResult
} from "./agent-runtime-contracts.js";
import { waitForTerminations } from "../process/process-tree.js";
import { guardWorktree } from "../process/run-untrusted.js";
import { isWorkIncident } from "../process/work-incident.js";
import { buildImplementationFailureFromError } from "./runtime-diagnostics.js";
import { RuntimeUsageLedger, createRunCancelledError, isRunStoppedError } from "./runtime-usage-ledger.js";

export class AgentRuntimeAdapter {
  constructor(config = {}, { logger, usageLedger, abortSignal = null, childRegistry = null, runGitHooks = false } = {}) {
    this.config = normalizeAgentRuntimeConfig(config);
    this.logger = logger;
    this.abortSignal = abortSignal;
    this.childRegistry = childRegistry;
    this.runGitHooks = runGitHooks;
    this.usageLedger = usageLedger ?? new RuntimeUsageLedger(this.config.budget);
    this.kind = this.config.provider;
    this.provider = this.config.provider;
    this.model = this.resolveModel();
    this.capabilities = this.config.capabilities;
    /** Told about every call before it starts: ({ phase, input }) => Promise. */
    this.onCallStart = null;
    /** Told about every cost as soon as it is known: ({ ticketKey, costUsd, totalUsd }) => Promise. */
    this.onUsage = null;
  }

  resolveModel() {
    return this.getProviderConfig().model ?? this.config.model ?? "";
  }

  getProviderConfig() {
    return this.config.providers?.[this.provider] ?? {};
  }

  isEnabled() {
    return this.config.enabled !== false;
  }

  isPhaseEnabled(phase) {
    assertAgentRuntimePhase(phase);
    return this.isEnabled() && this.config.enabledPhases.includes(phase);
  }

  getMetadata(phase) {
    return {
      phase,
      provider: this.provider,
      model: this.model
    };
  }

  /** No new call starts once the budget is spent or Exodia is stopping. */
  assertRunBudget(phase = "") {
    if (this.abortSignal?.aborted) {
      throw createRunCancelledError(this.getMetadata(phase));
    }
    this.usageLedger.assertBudget(this.getMetadata(phase));
  }

  async recordUsage(phase, input, usage) {
    const ticketKey = input?.ticket?.key ?? "";
    this.usageLedger.record({ phase, ticketKey, usage });
    await this.onUsage?.({ ticketKey, costUsd: usage.costUsd ?? 0, totalUsd: this.usageLedger.summary().costUsd });
    this.logger?.info?.("Agent runtime call recorded", { provider: this.provider, phase, ticketKey, ...usage });
  }

  async analyzeTicket(input) {
    return this.execute("analysis", input, normalizeAnalysisResult);
  }

  async auditProposal(input) {
    return this.execute("audit", input, normalizeAuditResult);
  }

  async implementPlan(input) {
    return this.execute("implementation", input, normalizeImplementationResult);
  }

  async verifyImplementation(input) {
    return this.execute("implementation_verification", input, normalizeImplementationVerificationResult);
  }

  async execute(phase, input, normalizer) {
    if (!this.isPhaseEnabled(phase)) {
      throw new Error(`Agent runtime phase is disabled: ${phase}`);
    }

    this.assertRunBudget(phase);
    await this.onCallStart?.({ phase, input });
    let rawResult;
    try {
      rawResult = await this.invoke(phase, input);
      this.usageLedger.recordAnswer(input?.ticket?.key);
    } catch (error) {
      if (this.abortSignal?.aborted) {
        // The caller resets the worktree next: nothing may still be writing to it.
        await waitForTerminations();
        throw isWorkIncident(error) ? error : createRunCancelledError(this.getMetadata(phase));
      }
      if (isRunStoppedError(error) || isWorkIncident(error)) {
        throw error;
      }

      this.usageLedger.recordError({ phase, ticketKey: input?.ticket?.key ?? "", code: error?.code });
      if (phase !== "implementation") {
        throw error;
      }

      rawResult = buildImplementationFailureFromError(error, this.getMetadata(phase));
      this.logger?.warn("Agent runtime implementation failed with structured diagnostics", {
        provider: this.provider,
        model: this.model,
        failureKind: rawResult.failureKind,
        code: rawResult.runtimeDiagnostics?.code,
        message: rawResult.summary
      });
    }
    return normalizer(rawResult, this.getMetadata(phase), this.config);
  }

  /** Starts an agent that is one process with `start(env)`: nothing it does may publish, or change Exodia's own git. */
  async runGuarded(cwd, env, start) {
    const { result, incident } = await guardWorktree(cwd, env, start, { hooks: this.runGitHooks });
    if (incident) {
      throw incident;
    }
    return result;
  }

  async invoke(_phase, _input) {
    throw new Error(`Agent runtime provider ${this.provider} must implement invoke()`);
  }
}
