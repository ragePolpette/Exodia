import { emptyRecall } from "../memory/memory-recall.js";
import { MemoryUsage } from "../memory/memory-usage.js";

export class LlmMemoryAdapter {
  constructor(options = {}) {
    this.options = options;
    this.kind = "mock";
    this.usage = new MemoryUsage();
  }

  getUsage() {
    return this.usage.snapshot();
  }

  skipCapture() {
    return {
      stored: false,
      source: "mock",
      reason: "semantic memory disabled in mock mode"
    };
  }

  async recallForTicket(_ticket, _options) {
    return emptyRecall("mock");
  }

  async captureTriageInsight(_insight) {
    return this.skipCapture();
  }

  async captureExecutionInsight(_insight) {
    return this.skipCapture();
  }

  async captureInteractionInsight(_insight) {
    return this.skipCapture();
  }

  async captureOutcomeInsight(_insight) {
    return this.skipCapture();
  }

  async claimWorktree(_claim) {
    return { acquired: true, held: false, source: "mock" };
  }

  async releaseWorktree(_claim) {
    return { released: false, source: "mock" };
  }
}
