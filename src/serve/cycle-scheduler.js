import { rm, access } from "node:fs/promises";
import { writeFileAtomic } from "../memory/atomic-write.js";

const minimumPauseMs = 60000;

/**
 * Decides when a cycle runs. The states, by priority: stopping, running, paused, idle. The pause
 * is a file, so it survives restarts and can also be set by hand.
 */
export class CycleScheduler {
  constructor({ runCycle, intervalMs, pauseFile, emit, onError, onIdle = () => {} }) {
    this.runCycle = runCycle;
    this.intervalMs = intervalMs;
    this.pauseFile = pauseFile;
    this.emit = emit;
    this.onError = onError;
    this.onIdle = onIdle;
    this.current = null;
    this.stopping = false;
    this.paused = false;
    this.nextCycleAt = null;
    this.timer = null;
    this.lastStartedAt = 0;
  }

  get state() {
    if (this.stopping) {
      return "stopping";
    }
    if (this.current) {
      return "running";
    }
    return this.paused ? "paused" : "idle";
  }

  /** `lastStartedAt`: a restart does not run a cycle earlier than the interval asks for. */
  async start(lastStartedAt) {
    this.paused = await this.readPause();
    this.lastStartedAt = Date.parse(lastStartedAt ?? "") || 0;
    this.scheduleNext();
  }

  scheduleNext(notBefore = Date.now()) {
    this.schedule(Math.max(this.lastStartedAt + this.intervalMs, notBefore));
  }

  async readPause() {
    try {
      await access(this.pauseFile);
      return true;
    } catch {
      return false;
    }
  }

  schedule(at) {
    clearTimeout(this.timer);
    this.nextCycleAt = null;
    if (this.stopping || this.paused || this.current) {
      return;
    }
    this.nextCycleAt = new Date(at).toISOString();
    this.timer = setTimeout(() => this.runScheduled(), Math.max(0, at - Date.now()));
  }

  async runScheduled() {
    // The pause file may have been written by hand since the last look.
    this.paused = await this.readPause();
    if (this.paused) {
      this.schedule(0);
      return;
    }
    this.trigger();
  }

  /** Starts a cycle now. Returns false when one is running, or Exodia is paused or stopping. */
  trigger() {
    if (this.state !== "idle") {
      return false;
    }
    this.lastStartedAt = Date.now();
    clearTimeout(this.timer);
    this.nextCycleAt = null;
    this.current = this.runCycle()
      .catch((error) => this.onError(error))
      .finally(async () => {
        this.paused = await this.readPause();
        this.current = null;
        this.onIdle();
        this.scheduleNext(Date.now() + minimumPauseMs);
      });
    return true;
  }

  async pause() {
    if (!this.paused) {
      await writeFileAtomic(this.pauseFile, `${new Date().toISOString()}\n`);
      this.paused = true;
      this.emit("paused");
    }
    this.schedule(0);
  }

  async resume() {
    if (this.paused) {
      await rm(this.pauseFile, { force: true });
      this.paused = false;
      this.emit("resumed");
    }
    if (!this.nextCycleAt) {
      this.scheduleNext();
    }
  }

  /** Accepts no more cycles and resolves when the running one has ended. */
  async stop() {
    this.stopping = true;
    this.schedule(0);
    await this.current;
  }
}
