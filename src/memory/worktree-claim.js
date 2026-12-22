import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { describeCurrentProcess, isHolderGone } from "../scheduling/process-liveness.js";
import { writeFileAtomic } from "./atomic-write.js";

/** Key shared by every machine working on the same checkout: never an absolute path. */
export function buildWorktreeKey({ workspaceRoot = "", repoTarget = "" } = {}) {
  // path.win32 understands both separators, so the key is the same on every platform.
  const segments = [path.win32.basename(`${workspaceRoot}`), `${repoTarget}`]
    .map((segment) => segment.replace(/[^\w.-]+/g, "-").replace(/^\.+$/, ""))
    .filter(Boolean);
  return segments.join("/").slice(0, 200);
}

/**
 * Advisory lock on a worktree through llm-memory. Another holder blocks the ticket; an
 * unavailable memory does not, because the claim protects from overlaps, not from failures.
 *
 * With `journalFile`, the work in progress is also written to disk, so that after a crash the next
 * run can free the claim and set the half-done changes aside (see recover()).
 */
export class WorktreeClaims {
  constructor({ semanticMemoryAdapter, logger, journalFile = "" } = {}) {
    this.adapter = semanticMemoryAdapter;
    this.logger = logger;
    this.journalFile = journalFile;
  }

  async requestClaim(worktree) {
    if (!this.adapter?.claimWorktree || !worktree) {
      return { acquired: true, held: false, worktree, reason: "" };
    }

    try {
      const result = await this.adapter.claimWorktree({ worktree });
      if (result.acquired) {
        return { acquired: true, held: result.held !== false, worktree, agentId: result.agentId ?? "", reason: "" };
      }

      const holder = result.agentId ? ` by ${result.agentId}` : "";
      const expiry = result.expiresAt ? ` until ${result.expiresAt}` : "";
      return {
        acquired: false,
        held: false,
        worktree,
        reason: `worktree ${worktree} is already claimed${holder}${expiry}`
      };
    } catch (error) {
      this.logger?.warn?.("Worktree claim unavailable, continuing without it", {
        worktree,
        code: error.toolCode ?? error.code ?? ""
      });
      return { acquired: true, held: false, worktree, reason: "" };
    }
  }

  /** `branchName` is the branch Exodia is about to check out in the worktree. */
  async acquire(worktree, { branchName = "", ticketKey = "" } = {}) {
    const claim = await this.requestClaim(worktree);
    if (claim.acquired && this.journalFile) {
      claim.journaled = true;
      await writeFileAtomic(
        this.journalFile,
        JSON.stringify({
          ...describeCurrentProcess(),
          worktree,
          agentId: claim.held ? claim.agentId : "",
          branchName,
          ticketKey
        })
      );
    }
    return claim;
  }

  async release(claim) {
    if (claim?.held) {
      try {
        await this.adapter.releaseWorktree({ worktree: claim.worktree });
      } catch (error) {
        this.logger?.warn?.("Worktree claim release failed, it will expire on its own", {
          worktree: claim.worktree,
          code: error.toolCode ?? error.code ?? ""
        });
      }
    }

    if (claim?.journaled) {
      await rm(this.journalFile, { force: true });
    }
  }

  async readJournal() {
    try {
      return JSON.parse(await readFile(this.journalFile, "utf8"));
    } catch {
      return null;
    }
  }

  /**
   * Cleans up after a run that was killed: frees its claim and stashes what it left in the
   * worktree. Does nothing while the process that wrote the journal is still alive.
   */
  async recover(bitbucketAdapter) {
    const journal = this.journalFile ? await this.readJournal() : null;
    if (!journal || !isHolderGone(journal)) {
      return null;
    }

    const result = { ticketKey: journal.ticketKey, worktree: journal.worktree, stashed: false };
    if (journal.agentId) {
      await this.adapter?.releaseWorktree?.({ worktree: journal.worktree, agentId: journal.agentId });
    }
    if (journal.branchName && bitbucketAdapter?.stashInterruptedWork) {
      result.stashed = (await bitbucketAdapter.stashInterruptedWork(journal.branchName)).stashed;
    }
    await rm(this.journalFile, { force: true });
    this.logger?.warn?.("Recovered the worktree of an interrupted run", result);
    return result;
  }
}
