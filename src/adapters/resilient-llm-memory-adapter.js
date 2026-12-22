import { emptyRecall } from "../memory/memory-recall.js";
import { classifyMemoryError } from "../memory/memory-usage.js";

const pauseAfterOutageMs = 60000;

/**
 * Keeps a run going when llm-memory fails. Every failure is logged and counted. After an outage
 * calls pause for a minute, so an unreachable server does not cost one timeout per call.
 */
export class ResilientLlmMemoryAdapter {
  constructor({ primaryAdapter, logger, now = Date.now, dryRun = false } = {}) {
    this.dryRun = dryRun;
    this.primaryAdapter = primaryAdapter;
    this.logger = logger;
    this.now = now;
    this.pausedUntil = 0;
    this.kind = primaryAdapter?.kind ?? "mcp";
  }

  getUsage() {
    return this.primaryAdapter.getUsage();
  }

  async attempt(operation, context, runPrimary, buildFallback, { ignorePause = false } = {}) {
    if (!ignorePause && this.now() < this.pausedUntil) {
      this.primaryAdapter.usage.recordFailure({ code: "paused", unavailable: true });
      return buildFallback("paused");
    }

    try {
      return await runPrimary();
    } catch (error) {
      const { code, unavailable } = classifyMemoryError(error);
      if (unavailable) {
        this.pausedUntil = this.now() + pauseAfterOutageMs;
        this.logger?.warn("llm-memory unavailable, continuing without it", {
          operation,
          ...context,
          code,
          error: error.message
        });
      } else {
        // The code is enough to act on; the message stays out because it describes refused content.
        this.logger?.warn("llm-memory refused the request", { operation, ...context, code });
      }

      return buildFallback(code);
    }
  }

  recallForTicket(ticket, options) {
    return this.attempt(
      "recall",
      { ticketKey: ticket?.key ?? "" },
      () => this.primaryAdapter.recallForTicket(ticket, options),
      (code) => emptyRecall("fallback", { degraded: true, degradedReason: code })
    );
  }

  capture(method, operation, insight) {
    if (this.dryRun) {
      this.logger?.info("Dry run: a note would be kept in llm-memory", { operation, ticketKey: insight?.ticketKey ?? "" });
      return { stored: false, source: "dry-run" };
    }
    return this.attempt(
      operation,
      { ticketKey: insight?.ticketKey ?? "" },
      () => this.primaryAdapter[method](insight),
      (code) => ({ stored: false, source: "fallback", code })
    );
  }

  captureTriageInsight(insight) {
    return this.capture("captureTriageInsight", "triage", insight);
  }

  captureExecutionInsight(insight) {
    return this.capture("captureExecutionInsight", "execution", insight);
  }

  captureInteractionInsight(insight) {
    return this.capture("captureInteractionInsight", "interaction", insight);
  }

  captureOutcomeInsight(insight) {
    return this.capture("captureOutcomeInsight", "outcome", insight);
  }

  claimWorktree(claim) {
    return this.attempt(
      "claim",
      { worktree: claim?.worktree ?? "" },
      () => this.primaryAdapter.claimWorktree(claim),
      (code) => ({ acquired: true, held: false, source: "fallback", code })
    );
  }

  releaseWorktree(claim) {
    return this.attempt(
      "release",
      { worktree: claim?.worktree ?? "" },
      () => this.primaryAdapter.releaseWorktree(claim),
      (code) => ({ released: false, source: "fallback", code }),
      { ignorePause: true }
    );
  }
}
