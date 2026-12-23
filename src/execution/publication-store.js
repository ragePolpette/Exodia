import { isDefinitiveGitRefusal, isPushDeclined } from "../mcp/service-outage.js";
import { FileMemoryStore } from "../memory/file-memory-store.js";
import { isSameCommit } from "../process/run-git.js";
import { isWorkIncident } from "../process/work-incident.js";

/** Where finished work is while it is not public. `problem` is why. */
function describeUnpublished({ kind, branchName, commitSha, pushed }, problem) {
  if (pushed) {
    return `the branch ${branchName} is pushed, but its pull request could not be opened: ${problem}`;
  }
  const what = kind === "round" ? "the last round of changes is " : "";
  return `${what}finished on the local branch ${branchName} (${commitSha.slice(0, 12)}), but it could not be pushed: ${problem}`;
}

/**
 * What becomes of finished work after a failed attempt to publish it. `isFinal`: another attempt
 * would end the same way. `isHandedOver`: a person has to know. That is so at once when the push is
 * refused, otherwise after `maxTries` cycles; Exodia goes on trying all the same, because it is free.
 */
export function assessFailure(publication, error, { problem, tries = 0, maxTries }) {
  const isFinal = isDefinitiveGitRefusal(error) || isWorkIncident(error);
  const isHandedOver = isFinal || isPushDeclined(error) || tries >= maxTries;
  // What git refuses is looked for on the local branch, wherever an earlier push got to.
  const reason = describeUnpublished(isFinal ? { ...publication, pushed: false } : publication, problem);
  const advice = isFinal
    ? ". It would be refused again, so a person has to publish it"
    : `. Exodia keeps trying${publication.kind === "round" ? "" : ", and takes over a pull request that a person opens for the branch"}`;
  return { isFinal, isHandedOver, reason: isHandedOver ? `${reason}${advice}` : reason };
}

/** Whether a pull request is the one of this commit, and not of another branch with the same name. */
export function holdsCommit(pullRequest, { commitSha, pushed, committedAt }) {
  return (
    isSameCommit(pullRequest.headCommit, commitSha) ||
    // A person has added commits: the branch was Exodia's when the pull request was opened.
    (pushed === true && Date.parse(pullRequest.createdAt) >= Date.parse(committedAt))
  );
}

/**
 * What Exodia pushed for each ticket, written before the push. If the process or the network goes
 * away in between, the next run finishes the job from here instead of paying for the work again.
 *
 * `state` is "committed" until the pull request is open (`kind` "ticket") or the review is
 * answered (`kind` "round"), then "published". `commitSha` is the last commit Exodia made, and
 * `committedAt` when. `tries` counts the runs that could not publish it; `handedOver` says that a
 * person was told. `remote` is there when nobody could check whether something else was pushed
 * during the work: that is done before the push.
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
