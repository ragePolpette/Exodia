import { AgentRuntimeInvocationError, buildRuntimeDiagnostics } from "./runtime-diagnostics.js";
import { isServerUnavailable } from "../mcp/service-outage.js";

export const runBudgetExhaustedCode = "AGENT_RUNTIME_RUN_BUDGET_EXHAUSTED";
export const runCancelledCode = "AGENT_RUNTIME_RUN_CANCELLED";

const summedFields = [
  "costUsd",
  "inputTokens",
  "outputTokens",
  "cacheReadTokens",
  "durationMs",
  "turns",
  "permissionDenials"
];

function emptyTotals() {
  return { calls: 0, ...Object.fromEntries(summedFields.map((field) => [field, 0])), estimatedCalls: 0 };
}

function finiteNumber(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : 0;
}

function addUsage(totals, usage) {
  totals.calls += 1;
  for (const field of summedFields) {
    totals[field] += finiteNumber(usage[field]);
  }
  totals.costUsd = Number(totals.costUsd.toFixed(6));
  totals.estimatedCalls += usage.costEstimated ? 1 : 0;
}

function copyTotals(groups) {
  return Object.fromEntries([...groups].map(([key, totals]) => [key, { ...totals }]));
}

export function isRunBudgetExhaustedError(error) {
  return error?.code === runBudgetExhaustedCode;
}

/** The run ended early (budget reached or Exodia is stopping): the work is deferred, not failed. */
export function isRunStoppedError(error) {
  return error?.code === runBudgetExhaustedCode || error?.code === runCancelledCode;
}

/** The run stopped, or a server it needs is gone: neither says anything about the ticket. */
export function isDeferredError(error) {
  return isRunStoppedError(error) || isServerUnavailable(error);
}

/** Status of the ticket whose work was left undone. */
export function deferredStatusOf(error) {
  if (isServerUnavailable(error)) {
    return "deferred_unavailable";
  }
  return error?.code === runCancelledCode ? "interrupted" : "deferred_budget";
}

export function createRunCancelledError({ provider = "", phase = "", model = "" } = {}) {
  const message = "Exodia is stopping";
  return new AgentRuntimeInvocationError(message, {
    code: runCancelledCode,
    diagnostics: buildRuntimeDiagnostics({ provider, phase, model, code: runCancelledCode, message })
  });
}

/** Usage of every runtime call in one run, shared by all phases, plus the run-level spending limit. */
export class RuntimeUsageLedger {
  constructor({ maxUsdPerRun = 0 } = {}) {
    this.maxUsdPerRun = finiteNumber(maxUsdPerRun);
    this.totals = emptyTotals();
    this.byPhase = new Map();
    this.byTicket = new Map();
    this.paidCalls = new Map();
    this.errors = [];
  }

  recordError({ phase = "", ticketKey = "", code = "" } = {}) {
    this.errors.push({ phase, ticketKey, code: code || "AGENT_RUNTIME_FAILED" });
  }

  /** Not every provider says what a call has cost: one that gave an answer was paid for too. */
  recordAnswer(ticketKey = "") {
    this.paidCalls.set(ticketKey, this.countPaidCalls(ticketKey) + 1);
  }

  /** Only good to see whether it grew: a call with an answer and a cost counts twice. */
  countPaidCalls(ticketKey) {
    return this.paidCalls.get(ticketKey) ?? 0;
  }

  record({ phase = "", ticketKey = "", usage } = {}) {
    if (!usage) {
      return;
    }

    if (finiteNumber(usage.costUsd) > 0) {
      this.recordAnswer(ticketKey);
    }

    addUsage(this.totals, usage);
    for (const [groups, key] of [[this.byPhase, phase], [this.byTicket, ticketKey]]) {
      if (!key) {
        continue;
      }
      if (!groups.has(key)) {
        groups.set(key, emptyTotals());
      }
      addUsage(groups.get(key), usage);
    }
  }

  remainingUsd() {
    return this.maxUsdPerRun > 0
      ? Math.max(0, Number((this.maxUsdPerRun - this.totals.costUsd).toFixed(6)))
      : Infinity;
  }

  isExhausted() {
    return this.remainingUsd() <= 0;
  }

  assertBudget({ provider = "", phase = "", model = "" } = {}) {
    if (!this.isExhausted()) {
      return;
    }

    const message = `run budget reached: $${this.totals.costUsd.toFixed(4)} spent of $${this.maxUsdPerRun.toFixed(2)} (agentRuntime.budget.maxUsdPerRun)`;
    throw new AgentRuntimeInvocationError(message, {
      code: runBudgetExhaustedCode,
      diagnostics: buildRuntimeDiagnostics({ provider, phase, model, code: runBudgetExhaustedCode, message })
    });
  }

  summary() {
    return {
      ...this.totals,
      byPhase: copyTotals(this.byPhase),
      byTicket: copyTotals(this.byTicket),
      budget: { maxUsdPerRun: this.maxUsdPerRun, exhausted: this.isExhausted() }
    };
  }
}
