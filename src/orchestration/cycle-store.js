import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { writeFileAtomic } from "../memory/atomic-write.js";

const maxRuns = 100;
const maxDays = 31;

const emptyCounters = {
  ticketsTriaged: 0,
  pullRequestsOpened: 0,
  merged: 0,
  declined: 0,
  blocked: 0,
  failed: 0
};

function emptyState() {
  return { runs: [], counters: { ...emptyCounters }, spentTotalUsd: 0, spentByDay: {}, memory: null };
}

function roundUsd(value) {
  return Number(value.toFixed(6));
}

function addSpending(state, costUsd, date = new Date()) {
  const day = localDay(date);
  state.spentTotalUsd = roundUsd(state.spentTotalUsd + costUsd);
  state.spentByDay[day] = roundUsd((state.spentByDay[day] ?? 0) + costUsd);
  state.spentByDay = Object.fromEntries(Object.entries(state.spentByDay).sort().slice(-maxDays));
}

/** The day of the machine, not of UTC: "today" is what the person looking at it means. */
export function localDay(date = new Date()) {
  const pad = (value) => `${value}`.padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function createCycleId(date = new Date()) {
  return `cycle-${date.toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-")}-${randomBytes(2).toString("hex")}`;
}

/** History, counters and spending of the unattended cycles. */
export class CycleStore {
  constructor(filePath) {
    this.filePath = filePath;
  }

  async read() {
    try {
      const state = JSON.parse(await readFile(this.filePath, "utf8"));
      return { ...emptyState(), ...state, counters: { ...emptyCounters, ...state.counters } };
    } catch (error) {
      if (error?.code === "ENOENT") {
        return emptyState();
      }
      throw error;
    }
  }

  async write(state) {
    await writeFileAtomic(this.filePath, JSON.stringify(state, null, 2));
  }

  /** The caller holds the run lock, so a cycle still marked "running" belongs to a process that died. */
  async closeInterrupted() {
    const state = await this.read();
    const interrupted = state.runs.filter((entry) => entry.status === "running");
    if (interrupted.length > 0) {
      const endedAt = new Date().toISOString();
      for (const run of interrupted) {
        Object.assign(run, { status: "interrupted", endedAt, error: "the process ended during the cycle" });
        addSpending(state, run.costUsd, new Date(run.startedAt));
      }
      await this.write(state);
    }
  }

  async start(id, startedAt) {
    const state = await this.read();
    state.runs.unshift({
      id,
      kind: "cycle",
      startedAt,
      endedAt: null,
      status: "running",
      ticketCount: 0,
      pullRequestsOpened: 0,
      costUsd: 0,
      error: null,
      followUps: 0,
      intake: 0
    });
    state.runs = state.runs.slice(0, maxRuns);
    await this.write(state);
  }

  /** What a running cycle has spent so far. It joins the totals when the cycle ends, however it ends. */
  async recordCost(id, costUsd) {
    const state = await this.read();
    const run = state.runs.find((entry) => entry.id === id);
    if (run) {
      run.costUsd = costUsd;
      await this.write(state);
    }
  }

  async finish(id, result, { counters = {}, memory = null } = {}) {
    const state = await this.read();
    const run = state.runs.find((entry) => entry.id === id);
    Object.assign(run, result, { endedAt: new Date().toISOString() });

    for (const [name, value] of Object.entries(counters)) {
      state.counters[name] += value;
    }
    addSpending(state, run.costUsd);
    state.memory = memory ?? state.memory;
    await this.write(state);
    return run;
  }
}
