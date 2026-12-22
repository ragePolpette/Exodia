import { FileMemoryStore } from "../memory/file-memory-store.js";
import { redactText } from "../security/redaction.js";

const maxPublicItems = 100;

function clip(value, length) {
  const text = `${value ?? ""}`.replace(/\s+/g, " ").trim();
  return text.length > length ? `${text.slice(0, length - 3)}...` : text;
}

/** An address safe to show and log: http(s) only, without credentials, query or fragment. */
export function toPublicUrl(value) {
  try {
    const url = new URL(`${value ?? ""}`);
    return ["http:", "https:"].includes(url.protocol) ? `${url.origin}${url.pathname}` : null;
  } catch {
    return null;
  }
}

export function createWorkItem(ticketKey) {
  return {
    ticketKey,
    summary: "",
    repoTarget: "",
    phase: "triage",
    status: "triaged",
    reason: "",
    branchName: "",
    pullRequestUrl: "",
    pullRequestId: null,
    costUsd: 0,
    memoryItems: 0,
    // Intake retries: `count` failed attempts, not before `retryAt`.
    attempts: { count: 0, retryAt: "" },
    // Branch pushed, pull request still to be opened: see followup/pending-pull-requests.js.
    pendingPullRequest: null,
    // Follow-up of the pull request, null until there is one.
    followUp: null,
    updatedAt: ""
  };
}

export function createFollowUpState() {
  return {
    state: "open", // open | needs_human | merged | declined
    actionable: false,
    rounds: 0,
    handledCommentIds: [],
    replyIds: [],
    handledFailures: [],
    announced: "",
    note: "", // what could not be read, e.g. the state of the builds
    lessonAttempts: 0,
    lessonPending: false
  };
}

/** What Exodia is doing with each ticket, kept between cycles. One writer: whoever holds the run lock. */
export class WorkItemStore {
  constructor(filePath) {
    this.store = new FileMemoryStore(filePath);
  }

  async list() {
    return this.store.list();
  }

  async get(ticketKey) {
    return (await this.list()).find((item) => item.ticketKey === ticketKey) ?? null;
  }

  async update(ticketKey, changes) {
    const items = await this.list();
    const index = items.findIndex((item) => item.ticketKey === ticketKey);
    const updated = {
      ...(items[index] ?? createWorkItem(ticketKey)),
      ...changes,
      updatedAt: new Date().toISOString()
    };
    if (index >= 0) {
      items[index] = updated;
    } else {
      items.push(updated);
    }
    await this.store.saveAll(items);
    return updated;
  }

  /** A cycle that was killed leaves its ticket "running": say what happened instead. */
  async closeInterrupted() {
    for (const item of await this.list()) {
      if (item.status === "running") {
        await this.update(item.ticketKey, { status: "interrupted", reason: "the process ended during the work" });
      }
    }
  }
}

function isOpen(item) {
  // A dry run sees a pull request closed without recording it: it is no longer open all the same.
  return ["open", "needs_human"].includes(item.followUp?.state) && !item.followUp.announced;
}

export function summarizeQueue(items) {
  const open = items.filter(isOpen);
  const needsHuman = open.filter((item) => item.followUp.state === "needs_human").length;
  const actionable = open.filter((item) => item.followUp.state === "open" && item.followUp.actionable).length;
  return {
    openPullRequests: open.length,
    actionable,
    waitingReview: open.length - needsHuman - actionable,
    needsHuman
  };
}

/** The view served over HTTP: newest first, redacted, without the internal bookkeeping. */
export function toPublicItems(items, redaction) {
  return [...items]
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
    .slice(0, maxPublicItems)
    .map((item) => ({
      ticketKey: item.ticketKey,
      summary: clip(redactText(item.summary, redaction), 200),
      repoTarget: item.repoTarget,
      phase: item.phase,
      status: item.status,
      reason: clip(redactText([item.reason, isOpen(item) && item.followUp.note].filter(Boolean).join("; "), redaction), 300),
      branchName: item.branchName || null,
      pullRequestUrl: toPublicUrl(item.pullRequestUrl),
      rounds: item.followUp?.rounds ?? 0,
      costUsd: item.costUsd,
      memoryItems: item.memoryItems,
      updatedAt: item.updatedAt
    }));
}
