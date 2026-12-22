import { describeBridgeCode } from "../mcp/service-outage.js";
import { buildWorktreeKey } from "../memory/worktree-claim.js";

function isKnown(repoTarget) {
  return Boolean(repoTarget) && repoTarget !== "UNKNOWN";
}

/**
 * Makes the worktree ready before the first paid call of a run that executes: claimed, and on the
 * current state of the base branch, so that the analysis does not read the code of another ticket.
 * What is in the way is found out here, where it still costs nothing.
 */
export class WorktreePreparation {
  constructor({ executionAgent, bitbucketAdapter, ticketMapper, logger }) {
    this.executionAgent = executionAgent;
    this.bitbucketAdapter = bitbucketAdapter;
    this.ticketMapper = ticketMapper;
    this.logger = logger;
    this.claims = [];
  }

  resolveRepoTarget(ticket) {
    return ticket.humanInteractionOverrides?.repoTarget || this.ticketMapper.mapTicketToCodebase(ticket).repoTarget;
  }

  /** Returns the tickets that can be worked on and, for the others, why not: [{ ticket, reason, reasonCode, expiresAt }]. */
  async open(tickets) {
    const { mode } = await this.executionAgent.resolvePolicy();
    if (mode !== "real" || !this.bitbucketAdapter.prepareWorktree) {
      return { ready: tickets, refused: [] };
    }

    const { worktreeClaims } = this.executionAgent;
    const claimByWorktree = new Map();
    const ready = [];
    const refused = [];
    for (const ticket of tickets) {
      const repoTarget = this.resolveRepoTarget(ticket);
      if (!isKnown(repoTarget)) {
        ready.push(ticket);
        continue;
      }

      const worktree = buildWorktreeKey({ workspaceRoot: this.executionAgent.resolveWorkspaceRoot(), repoTarget });
      const claim = claimByWorktree.get(worktree) ?? (await worktreeClaims.acquire(worktree, { ticketKey: ticket.key }));
      if (!claimByWorktree.has(worktree)) {
        claimByWorktree.set(worktree, claim);
        this.claims.push(claim);
      }
      if (claim.acquired) {
        ready.push(ticket);
      } else {
        refused.push({ ticket, reason: claim.reason, reasonCode: "worktree_claimed", expiresAt: claim.expiresAt ?? "" });
      }
    }

    if (!this.claims.some((claim) => claim.acquired)) {
      return { ready, refused };
    }
    try {
      const { currentBranch } = await this.bitbucketAdapter.inspectWorktree();
      // Written before the checkout: a run that dies in the middle of it leaves changes behind.
      await worktreeClaims.markCheckedOut({ previousBranch: currentBranch });
      this.executionAgent.warnAboutBackup(await this.bitbucketAdapter.prepareWorktree());
      return { ready, refused };
    } catch (error) {
      this.logger.warn("The worktree could not be prepared", { error: error.message });
      const problem = { reason: `the worktree could not be prepared: ${error.message}`, reasonCode: describeBridgeCode(error) };
      return { ready: [], refused: [...refused, ...ready.map((ticket) => ({ ticket, ...problem }))] };
    }
  }

  async close() {
    for (const claim of this.claims.splice(0)) {
      await this.executionAgent.worktreeClaims.release(claim);
    }
  }
}
