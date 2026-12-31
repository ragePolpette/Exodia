import { randomUUID } from "node:crypto";

import { emptyRecall, summarizeRecall } from "../memory/memory-recall.js";
import { classifyMemoryError, MemoryUsage } from "../memory/memory-usage.js";
import { redactText } from "../security/redaction.js";

const digestLimit = 20;
const digestBudgetChars = 3000;
const maxQueryDescriptionLength = 600;
const maxAgentPrefixLength = 27; // with ":" and a uuid it fits the 64 characters of agent_id

export class McpLlmMemoryAdapter {
  constructor(options = {}) {
    this.options = options;
    this.client = options.client;
    this.kind = "mcp";
    this.projectId = options.projectId || "exodia";
    this.agentId = options.agentId || "exodia";
    this.sessionId = options.runId || randomUUID();
    this.claimAgentId = `${this.agentId.slice(0, maxAgentPrefixLength)}:${randomUUID()}`;
    this.recallConfig = { enabled: true, limit: 6, budgetChars: 6000, minSimilarity: 0, ...options.recall };
    this.claimsConfig = { enabled: true, ttlMinutes: 120, ...options.claims };
    this.usage = new MemoryUsage();
    this.projectReady = null;
  }

  getUsage() {
    return this.usage.snapshot();
  }

  request(action, payload = {}) {
    return this.client.request({
      server: this.options.server,
      action,
      payload: { projectId: this.projectId, agentId: this.agentId, ...payload }
    });
  }

  ensureProject() {
    this.projectReady ??= this.request("ensureProject", {
      create: this.options.autoCreateProject !== false
    }).catch((error) => {
      this.projectReady = null;
      throw error;
    });
    return this.projectReady;
  }

  async track(operation) {
    try {
      await this.ensureProject();
      return await operation();
    } catch (error) {
      this.usage.recordFailure(classifyMemoryError(error));
      throw error;
    }
  }

  buildQuery(ticket) {
    const description = `${ticket.description ?? ""}`.trim().slice(0, maxQueryDescriptionLength);
    return redactText(
      [`${ticket.key ?? ""} ${ticket.summary ?? ""}`.trim(), description].filter(Boolean).join("\n"),
      this.options.redaction
    );
  }

  async recallForTicket(ticket, { paths = [] } = {}) {
    if (this.recallConfig.enabled === false) {
      return emptyRecall("disabled");
    }

    const { limit, budgetChars, minSimilarity } = this.recallConfig;
    return this.track(async () => {
      const [recall, digest, scoped] = await Promise.all([
        this.request("recall", { query: this.buildQuery(ticket), limit, budgetChars }),
        this.request("digest", { limit: digestLimit, budgetChars: digestBudgetChars }),
        paths.length > 0 ? this.request("forFiles", { paths, limit }) : { items: [] }
      ]);
      // Items found by exact terms only carry no similarity: they are kept, there is nothing to compare.
      const relevant = (recall.items ?? []).filter(
        (item) => !Number.isFinite(item.similarity) || item.similarity >= minSimilarity
      );
      const knownIds = new Set(relevant.map((item) => item.id));
      const result = {
        source: "llm-memory",
        degraded: Boolean(recall.degraded),
        degradedReason: recall.degraded || "",
        bestSimilarity: recall.bestSimilarity ?? null,
        items: [...relevant, ...(scoped.items ?? []).filter((item) => !knownIds.has(item.id))],
        constraints: digest.items ?? []
      };
      const itemsUsed = summarizeRecall(result).length;
      this.usage.recordRecall(itemsUsed);
      return { used: itemsUsed > 0, ...result };
    });
  }

  recordNote(insight) {
    return this.track(async () => {
      const response = await this.request("recordNote", {
        content: insight.content,
        eventType: insight.eventType,
        context: insight.context,
        tags: insight.tags,
        metadata: insight.metadata,
        sessionId: this.sessionId
      });
      this.usage.recordNote();
      return response;
    });
  }

  saveMemory(insight) {
    const payload = {
      ...insight.memory,
      tags: insight.tags,
      confidence: insight.confidence
    };
    return this.track(async () => {
      const response = await this.request("saveMemory", payload).catch((error) => {
        // Cited episodes may have expired since the run that wrote them.
        const evidence = (payload.evidence ?? []).filter((item) => item.kind !== "episode");
        if (error.toolCode !== "not_found" || evidence.length === (payload.evidence ?? []).length) {
          throw error;
        }

        return this.request("saveMemory", { ...payload, evidence });
      });
      this.usage.recordSave();
      return response;
    });
  }

  // Curation: what a machine observed is an episode that expires. A durable memory needs a human
  // behind it, which only an authorized clarification and a merged pull request provide.
  async captureTriageInsight(insight) {
    return this.recordNote(insight);
  }

  async captureExecutionInsight(insight) {
    return this.recordNote(insight);
  }

  async captureInteractionInsight(insight) {
    return insight.humanValidated === true ? this.saveMemory(insight) : this.recordNote(insight);
  }

  async captureOutcomeInsight(insight) {
    return insight.humanValidated === true ? this.saveMemory(insight) : this.recordNote(insight);
  }

  async claimWorktree({ worktree }) {
    if (this.claimsConfig.enabled === false) {
      return { acquired: true, held: false, source: "disabled" };
    }

    return this.track(async () => {
      const response = await this.request("claimWorktree", {
        worktree,
        agentId: this.claimAgentId,
        ttlMinutes: this.claimsConfig.ttlMinutes
      });
      return { ...response, held: response.acquired === true, source: "llm-memory" };
    });
  }

  /** `agentId` names another holder: only for claims left behind by a run that no longer exists. */
  async releaseWorktree({ worktree, agentId = this.claimAgentId }) {
    return this.track(() => this.request("releaseWorktree", { worktree, agentId }));
  }
}
