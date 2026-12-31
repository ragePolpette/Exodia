/** What the run did with semantic memory. Holds counts and codes only, never content. */
export class MemoryUsage {
  constructor() {
    this.counters = { recalls: 0, itemsUsed: 0, notes: 0, saves: 0, failures: 0 };
    this.degraded = false;
    this.failureCodes = {};
  }

  recordRecall(itemsUsed) {
    this.counters.recalls += 1;
    this.counters.itemsUsed += itemsUsed;
  }

  recordNote() {
    this.counters.notes += 1;
  }

  recordSave() {
    this.counters.saves += 1;
  }

  /** A tool refusal is a failure; an unreachable memory is a failure that also degrades the run. */
  recordFailure({ code, unavailable }) {
    this.counters.failures += 1;
    this.failureCodes[code] = (this.failureCodes[code] ?? 0) + 1;
    this.degraded ||= unavailable;
  }

  snapshot() {
    return { ...this.counters, degraded: this.degraded, failureCodes: { ...this.failureCodes } };
  }
}

export function classifyMemoryError(error) {
  return error?.toolCode
    ? { code: error.toolCode, unavailable: false }
    : { code: error?.code ?? "unavailable", unavailable: true };
}
