import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { describeCurrentProcess, isHolderGone, isOwnRecord } from "../scheduling/process-liveness.js";
import { assertNothingPushed } from "../execution/remote-watch.js";
import { settleGitSettings } from "../process/git-settings.js";
import { isWorkIncident } from "../process/work-incident.js";
import { writeFileAtomic } from "./atomic-write.js";

/** Key shared by every machine working on the same checkout: never an absolute path. */
export function buildWorktreeKey({ workspaceRoot = "", repoTarget = "" } = {}) {
  // path.win32 understands both separators, so the key is the same on every platform.
  const segments = [path.win32.basename(`${workspaceRoot}`), `${repoTarget}`]
    .map((segment) => segment.replace(/[^\w.-]+/g, "-").replace(/^\.+$/, ""))
    .filter(Boolean);
  return segments.join("/").slice(0, 200);
}

/** What is left to tidy up in the worktree itself, as opposed to the claims. */
const notWatched = Object.freeze({ gitSettings: null, remote: null });
const noWork = Object.freeze({ branchName: "", ticketKey: "", checkedOut: false, previousBranch: "", ...notWatched });

/**
 * Advisory lock on a worktree through llm-memory. Another holder blocks the ticket; an
 * unavailable memory does not, because the claim protects from overlaps, not from failures.
 *
 * A worktree may be claimed again by the same run: it stays claimed until the last release. With
 * `journalFile`, the claims and the work in progress are also written to disk, so that after a
 * crash the next run can free the claims and set the half-done changes aside (see recover()).
 */
export class WorktreeClaims {
  constructor({ semanticMemoryAdapter, logger, journalFile = "" } = {}) {
    this.adapter = semanticMemoryAdapter;
    this.logger = logger;
    this.journalFile = journalFile;
    /** Claims of this run: worktree => { count, held, agentId }. */
    this.active = new Map();
    /** Claims that could not be given back yet: [{ worktree, agentId }]. */
    this.unreleased = [];
    this.work = { ...noWork };
    this.untidy = false;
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
        expiresAt: result.expiresAt ?? "",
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
    if (!claim.acquired) {
      return claim;
    }

    const known = this.active.get(worktree);
    this.active.set(worktree, {
      count: (known?.count ?? 0) + 1,
      held: claim.held || Boolean(known?.held),
      agentId: claim.agentId || known?.agentId || ""
    });
    this.unreleased = this.unreleased.filter((entry) => entry.worktree !== worktree);
    if (!this.untidy) {
      this.work = { ...this.work, branchName, ticketKey };
    }
    await this.saveJournal();
    return claim;
  }

  /** From here on, uncommitted changes in the worktree are Exodia's own: it has just been found clean. */
  async markCheckedOut(changes = {}) {
    this.work = { ...this.work, ...changes, checkedOut: true };
    await this.saveJournal();
  }

  /** The agent and the checks run now: what they must not change, for the next run if this one is killed. */
  async markWatched({ gitSettings, remote }) {
    this.work = { ...this.work, gitSettings, remote };
    await this.saveJournal();
  }

  /** Changes were left behind: the journal stays, and the next run sets them aside. */
  markUntidy() {
    this.untidy = true;
    // Those were looked at already, and a person may change them before the next run.
    this.work = { ...this.work, ...notWatched };
  }

  async release(claim) {
    const known = claim?.acquired ? this.active.get(claim.worktree) : null;
    if (!known) {
      return;
    }

    if (known.count > 1) {
      known.count -= 1;
    } else {
      this.active.delete(claim.worktree);
      if (known.held && !(await this.releaseClaim({ worktree: claim.worktree }))) {
        this.unreleased.push({ worktree: claim.worktree, agentId: known.agentId });
      }
    }
    if (!this.untidy) {
      this.work = this.active.size > 0 ? { ...this.work, branchName: "", ticketKey: "", ...notWatched } : { ...noWork };
    }
    await this.saveJournal();
  }

  /** False when llm-memory did not answer: the claim is then still there and has to be freed later. */
  async releaseClaim(claim) {
    try {
      const result = await this.adapter.releaseWorktree(claim);
      return result?.source !== "fallback";
    } catch (error) {
      this.logger?.warn?.("Worktree claim could not be released, a later run tries again", {
        worktree: claim.worktree,
        code: error.toolCode ?? error.code ?? ""
      });
      return false;
    }
  }

  async saveJournal() {
    if (!this.journalFile) {
      return;
    }
    if (this.active.size === 0 && this.unreleased.length === 0 && !this.untidy) {
      await rm(this.journalFile, { force: true });
      return;
    }
    const claims = [...[...this.active].map(([worktree, { agentId }]) => ({ worktree, agentId })), ...this.unreleased];
    // Only for this user: the git settings of the worktree may hold a password.
    await writeFileAtomic(this.journalFile, JSON.stringify({ ...describeCurrentProcess(), ...this.work, claims }), { mode: 0o600 });
  }

  async readJournal() {
    try {
      return JSON.parse(await readFile(this.journalFile, "utf8"));
    } catch {
      return null;
    }
  }

  /**
   * Cleans up after a run that was killed or could not finish: frees its claims and stashes what
   * it left in the worktree. The caller holds the run lock, so a journal of this very process is a
   * leftover too. Whatever cannot be done now stays in the journal for the next run. `incident` is
   * set when the killed run had left changed git settings behind, or something it pushed.
   */
  async recover(bitbucketAdapter) {
    const journal = this.journalFile && this.active.size === 0 ? await this.readJournal() : null;
    if (!journal || !(isOwnRecord(journal) || isHolderGone(journal))) {
      return null;
    }

    // Before anything else: the next git command reads them.
    let incident = await settleGitSettings(journal.gitSettings);

    // Journals of earlier versions name one claim, at the top level.
    const claims = journal.claims ?? [{ worktree: journal.worktree, agentId: journal.agentId }];
    this.unreleased = [];
    for (const claim of claims.filter(({ agentId }) => agentId)) {
      if (this.adapter?.releaseWorktree && !(await this.releaseClaim(claim))) {
        this.unreleased.push(claim);
      }
    }

    const result = { ticketKey: journal.ticketKey, branchName: journal.branchName, stashed: false, claimsLeft: this.unreleased.length };
    if ((journal.branchName || journal.checkedOut) && bitbucketAdapter?.stashInterruptedWork) {
      // An error here leaves the journal as it is: the changes are still in the worktree.
      const { stashed } = await bitbucketAdapter.stashInterruptedWork(journal.branchName, {
        checkedOut: journal.checkedOut,
        previousBranch: journal.previousBranch
      });
      result.stashed = stashed;
    }
    incident ??= await this.findPushedRefs(journal.remote, bitbucketAdapter);
    this.untidy = false;
    this.work = { ...noWork };
    await this.saveJournal();
    this.logger?.warn?.("Recovered the worktree of an interrupted run", result);
    return { ...result, incident };
  }
  /** What the killed run pushed past Exodia. Without the remote there is no answer, and nobody waits for one. */
  async findPushedRefs(remote, bitbucketAdapter) {
    if (!remote || !bitbucketAdapter?.listRemoteRefs) {
      return null;
    }
    try {
      await assertNothingPushed(bitbucketAdapter.workspaceRoot, bitbucketAdapter, remote);
      return null;
    } catch (error) {
      if (isWorkIncident(error)) {
        return error;
      }
      this.logger?.warn?.("The remote could not be compared with its state before the interrupted run", { error: error.message });
      return null;
    }
  }
}
