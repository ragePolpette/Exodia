import { FileMemoryStore } from "../memory/file-memory-store.js";

/** Where finished work is while it has no pull request. `problem` is why. */
export function describeUnpublished({ branchName, commitSha, pushed }, problem) {
  return pushed
    ? `the branch ${branchName} is pushed, but its pull request could not be opened: ${problem}`
    : `finished on the local branch ${branchName} (${commitSha.slice(0, 12)}), but it could not be pushed: ${problem}`;
}

/**
 * What Exodia pushed for each ticket, written before the push. If the process or the network goes
 * away in between, the next run finishes the job from here instead of paying for the work again.
 *
 * `state` is "committed" until the pull request is open (`kind` "ticket") or the review is
 * answered (`kind` "round"), then "published". `commitSha` is the last commit Exodia made.
 * `tries` counts the cycles that could not publish it; `handedOver` says that a person was told.
 */
export class PublicationStore {
  constructor(filePath) {
    this.store = new FileMemoryStore(filePath);
  }

  async list() {
    return this.store.list();
  }

  async get(ticketKey) {
    return (await this.list()).find((entry) => entry.ticketKey === ticketKey) ?? null;
  }

  async listUnfinished(kind) {
    return (await this.list()).filter((entry) => entry.state === "committed" && entry.kind === kind);
  }

  async save(publication) {
    const others = (await this.list()).filter((entry) => entry.ticketKey !== publication.ticketKey);
    await this.store.saveAll([...others, { ...publication, updatedAt: new Date().toISOString() }]);
  }

  /** The work is public: only what later runs need is kept. */
  async markPublished({ ticketKey, kind, branchName, commitSha }) {
    await this.save({ ticketKey, kind, state: "published", branchName, commitSha });
  }

  async remove(ticketKey) {
    await this.store.saveAll((await this.list()).filter((entry) => entry.ticketKey !== ticketKey));
  }
}
