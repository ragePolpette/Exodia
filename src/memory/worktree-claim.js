import path from "node:path";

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
 */
export class WorktreeClaims {
  constructor({ semanticMemoryAdapter, logger } = {}) {
    this.adapter = semanticMemoryAdapter;
    this.logger = logger;
  }

  async acquire(worktree) {
    if (!this.adapter?.claimWorktree || !worktree) {
      return { acquired: true, held: false, worktree, reason: "" };
    }

    try {
      const result = await this.adapter.claimWorktree({ worktree });
      if (result.acquired) {
        return { acquired: true, held: result.held !== false, worktree, reason: "" };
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

  async release(claim) {
    if (!claim?.held) {
      return;
    }

    try {
      await this.adapter.releaseWorktree({ worktree: claim.worktree });
    } catch (error) {
      this.logger?.warn?.("Worktree claim release failed, it will expire on its own", {
        worktree: claim.worktree,
        code: error.toolCode ?? error.code ?? ""
      });
    }
  }
}
