import { FileMemoryStore } from "../memory/file-memory-store.js";
import { isServiceOutage } from "../mcp/service-outage.js";
import { redactText } from "../security/redaction.js";

const stoppedStatuses = new Set(["blocked", "needs_human", "not_feasible"]);
const maxTries = 5;

/** The same reason with other numbers in it, such as a hash or a duration, is the same reason. */
function toReasonKey(reason) {
  return reason.toLowerCase().replace(/\b(?=\w*\d)[\w.]+\b/g, "#").replace(/\s+/g, " ").trim();
}

/** Nothing happens to the ticket any more until a person does something. */
export function isStopped({ status, attempts }, { maxAttemptsPerTicket }) {
  return stoppedStatuses.has(status) || (status === "failed" && attempts?.count >= maxAttemptsPerTicket);
}

/**
 * Tells the people who watch a ticket why Exodia stopped: one short comment for each reason. A
 * comment that could not be written is `pending` and tried again by the next cycles.
 */
export class StopNotices {
  constructor({ config, jiraAdapter, executionAgent, logger }) {
    this.config = config;
    this.jiraAdapter = jiraAdapter;
    this.executionAgent = executionAgent;
    this.logger = logger;
    this.store = new FileMemoryStore(config.unattended.stopNoticesFile);
  }

  /** Only real work leaves traces on tickets. A policy that forbids the work has said so already. */
  async isActive() {
    if (this.config.workflow?.commentOnStop === false || !this.jiraAdapter?.postStopComment) {
      return false;
    }
    return this.executionAgent.resolvePolicy().then(({ mode }) => mode === "real", () => false);
  }

  /** `items` are work items, or anything with their ticketKey, status, reason and pullRequestUrl. */
  async report(items, { post = true } = {}) {
    if (!(await this.isActive())) {
      return;
    }
    const notices = new Map((await this.store.list()).map((notice) => [notice.ticketKey, notice]));
    for (const item of items) {
      const known = notices.get(item.ticketKey) ?? { ticketKey: item.ticketKey, reasons: [], pending: null };
      if (!isStopped(item, this.config.unattended)) {
        // Whatever could not be said is no longer true.
        if (known.pending) {
          notices.set(item.ticketKey, { ...known, pending: null });
        }
        continue;
      }
      const reason = redactText(item.reason, this.config.security?.redaction);
      if (reason && !known.reasons.includes(toReasonKey(reason))) {
        notices.set(item.ticketKey, { ...known, pending: { reason, pullRequestUrl: item.pullRequestUrl ?? "", tries: 0 } });
      }
    }
    await this.store.saveAll([...notices.values()]);
    for (const notice of post ? [...notices.values()].filter(({ pending }) => pending) : []) {
      notices.set(notice.ticketKey, await this.post(notice));
      await this.store.saveAll([...notices.values()]);
    }
  }

  async post({ ticketKey, reasons, pending }) {
    const said = { ticketKey, reasons: [...reasons, toReasonKey(pending.reason)], pending: null };
    try {
      await this.jiraAdapter.postStopComment({ key: ticketKey }, pending);
      return said;
    } catch (error) {
      this.logger.warn("The reason why a ticket stopped could not be written on it", { ticketKey, error: error.message });
      // It may have arrived: silence is better than saying it twice.
      const isUnclear = error.code === "MCP_BRIDGE_TIMEOUT" || error.toolCode === "outcome_unknown";
      const tries = pending.tries + (isServiceOutage(error) ? 0 : 1);
      return isUnclear || tries >= maxTries ? said : { ticketKey, reasons, pending: { ...pending, tries } };
    }
  }
}
