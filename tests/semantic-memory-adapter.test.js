import test from "node:test";
import assert from "node:assert/strict";

import { LlmMemoryAdapter } from "../src/adapters/llm-memory-adapter.js";
import { McpLlmMemoryAdapter } from "../src/adapters/llm-memory-mcp-adapter.js";
import { ResilientLlmMemoryAdapter } from "../src/adapters/resilient-llm-memory-adapter.js";
import { buildMemoryToolArguments } from "../src/mcp/servers/llm-memory.js";
import { buildClarificationInsight, buildOutcomeInsight, buildTriageInsight } from "../src/memory/semantic-insights.js";
import { buildWorktreeKey, WorktreeClaims } from "../src/memory/worktree-claim.js";

const ticket = {
  key: "GEN-1",
  summary: "Import drops the last row",
  description: "Seen after the May release",
  productTarget: "legacy",
  repoTarget: "core-app"
};

function toolFailure(toolCode, message = "refused") {
  return Object.assign(new Error(message), { code: "MCP_TOOL_ERROR", toolCode });
}

function outage() {
  return Object.assign(new Error("MCP bridge failed (1): fetch failed"), { code: "MCP_BRIDGE_FAILED" });
}

function createAdapter(responses = {}, options = {}) {
  const calls = [];
  const client = {
    async request({ server, action, payload }) {
      calls.push({ server, action, payload });
      const response = responses[action];
      const value = typeof response === "function" ? await response(payload, calls) : response;
      return value ?? (action === "ensureProject" ? { projectId: "exodia" } : {});
    }
  };
  const adapter = new McpLlmMemoryAdapter({ server: "llm-memory", projectId: "exodia", agentId: "exodia", runId: "run-1", client, ...options });
  return { adapter, calls, actions: () => calls.map((call) => call.action) };
}

function createLogger() {
  const warnings = [];
  return { warnings, warn: (message, details) => warnings.push({ message, details }) };
}

const lesson = { id: "m1", kind: "memory", type: "lesson", title: "Row count", text: "Off by one", similarity: 0.7 };

test("recallForTicket joins recall, digest and file notes without duplicates", async () => {
  const { adapter, calls } = createAdapter({
    recall: {
      items: [lesson, { id: "m2", kind: "memory", text: "Unrelated", similarity: 0.1 }, { id: "e1", kind: "episode", text: "Exact match", similarity: null }],
      bestSimilarity: 0.7,
      degraded: "full-text only"
    },
    digest: { items: [{ id: "c1", type: "constraint", title: "No schema changes" }] },
    forFiles: { items: [lesson, { id: "m3", kind: "memory", text: "Reader is lazy", similarity: null }] }
  }, { recall: { minSimilarity: 0.3 } });

  const recall = await adapter.recallForTicket(ticket, { paths: ["src/import.js"] });

  assert.deepEqual(recall.items.map((item) => item.id), ["m1", "e1", "m3"]);
  assert.deepEqual(recall.constraints.map((item) => item.id), ["c1"]);
  assert.deepEqual(
    [recall.used, recall.source, recall.degraded, recall.degradedReason, recall.bestSimilarity],
    [true, "llm-memory", true, "full-text only", 0.7]
  );
  const query = calls.find((call) => call.action === "recall").payload;
  assert.equal(query.query, "GEN-1 Import drops the last row\nSeen after the May release");
  assert.equal(query.limit, 6);
  assert.deepEqual(calls.find((call) => call.action === "forFiles").payload.paths, ["src/import.js"]);
  // The search engine of the memory being reduced does not make the run degraded.
  assert.deepEqual(adapter.getUsage(), { recalls: 1, itemsUsed: 4, notes: 0, saves: 0, failures: 0, degraded: false, failureCodes: {} });
});

test("recall can be disabled and the project is ensured once per run", async () => {
  const disabled = createAdapter({}, { recall: { enabled: false } });
  assert.equal((await disabled.adapter.recallForTicket(ticket)).source, "disabled");
  assert.equal(disabled.calls.length, 0);

  const { adapter, actions } = createAdapter({ recall: { items: [] }, digest: { items: [] } });
  assert.equal((await adapter.recallForTicket(ticket)).used, false);
  await adapter.recallForTicket(ticket);
  assert.deepEqual(actions(), ["ensureProject", "recall", "digest", "recall", "digest"]);
});

test("what a machine observed is written as a note, never as a durable memory", async () => {
  const { adapter, calls, actions } = createAdapter({ recordNote: { stored: true, id: "ep-1" } });
  const insight = buildTriageInsight(ticket, { hints: ["src/import.js"] }, {
    status_decision: "feasible", confidence: 0.9, product_target: "legacy", repo_target: "core-app", short_reason: "clear"
  });

  await adapter.captureTriageInsight(insight);
  await adapter.captureExecutionInsight({ ...insight, humanValidated: true, memory: { type: "lesson" } });

  assert.deepEqual(actions(), ["ensureProject", "recordNote", "recordNote"]);
  assert.equal(calls[1].payload.eventType, "ticket_triage");
  assert.equal(calls[1].payload.sessionId, "run-1");
  assert.equal(adapter.getUsage().notes, 2);
  assert.equal(adapter.getUsage().saves, 0);
});

test("an authorized clarification becomes a decision, an approval stays a note", async () => {
  const { adapter, calls } = createAdapter({ saveMemory: { id: "m1" }, recordNote: { id: "ep-1" } });
  const answer = { text: "Use the public catalogue for these imports", source: "ticket" };

  await adapter.captureInteractionInsight(
    buildClarificationInsight(ticket, { id: "int-1", phase: "triage", question: "Which catalogue?", response: answer }, answer.text)
  );
  await adapter.captureInteractionInsight(
    buildClarificationInsight(ticket, { id: "int-2", phase: "candidate_approval", question: "Go on?", response: { ...answer, text: "/exodia approve" } }, "approved")
  );

  const [, saved, noted] = calls;
  assert.equal(saved.action, "saveMemory");
  assert.equal(saved.payload.type, "decision");
  assert.match(saved.payload.statement, /Use the public catalogue/);
  assert.match(saved.payload.why, /Which catalogue\?/);
  assert.equal(noted.action, "recordNote");
  assert.equal(noted.payload.eventType, "human_answer");
});

const mergedOutcome = {
  ticket,
  pullRequest: { id: 12, title: "Fix import", link: "https://example.invalid/pr/12" },
  outcome: "merged",
  fixSummary: "Read until the end of the file",
  cause: "The loop stopped one row early",
  changedFiles: ["src/import.js"],
  episodeIds: ["ep-1", "ep-1", "ep-2"]
};

test("a merged pull request becomes a lesson with evidence and paths", async () => {
  const { adapter, calls } = createAdapter({ saveMemory: { id: "m1" } });
  await adapter.captureOutcomeInsight(buildOutcomeInsight(mergedOutcome));

  const args = buildMemoryToolArguments("saveMemory", calls[1].payload);
  assert.deepEqual(args, {
    project_id: "exodia",
    agent_id: "exodia",
    type: "lesson",
    title: "GEN-1: Import drops the last row",
    statement: "GEN-1 was fixed in repository core-app, product legacy. Read until the end of the file.",
    why: "The loop stopped one row early. A person reviewed and merged pull request 12.",
    evidence: [
      { kind: "external", ref: "https://example.invalid/pr/12" },
      { kind: "episode", ref: "ep-1" },
      { kind: "episode", ref: "ep-2" }
    ],
    tags: ["outcome", "pr_merged", "legacy", "core-app"],
    confidence: 0.9,
    paths: ["src/import.js"]
  });
});

test("a lesson survives expired episodes, a declined pull request is only a note", async () => {
  const { adapter, calls } = createAdapter({
    saveMemory: (payload) => {
      if (payload.evidence.some((item) => item.kind === "episode")) {
        throw toolFailure("not_found");
      }
      return { id: "m1" };
    },
    recordNote: { id: "ep-9" }
  });

  await adapter.captureOutcomeInsight(buildOutcomeInsight(mergedOutcome));
  await adapter.captureOutcomeInsight(buildOutcomeInsight({ ...mergedOutcome, outcome: "declined", reason: "Wrong approach" }));

  assert.deepEqual(calls.at(-2).payload.evidence, [{ kind: "external", ref: "https://example.invalid/pr/12" }]);
  assert.equal(calls.at(-1).action, "recordNote");
  assert.equal(calls.at(-1).payload.eventType, "pr_declined");
  assert.match(calls.at(-1).payload.content, /Wrong approach/);
  assert.equal(adapter.getUsage().failures, 0);
  assert.equal(buildOutcomeInsight({ ...mergedOutcome, outcome: "open" }), null);
});

test("tool arguments stay within the llm-memory limits", () => {
  const files = Array.from({ length: 30 }, (_, index) => `src/${index % 3 === 0 ? "a" : "b"}/file${index}.js`);
  const args = buildMemoryToolArguments("saveMemory", {
    projectId: "exodia", agentId: "a".repeat(100), type: "lesson", title: `multi\nline ${"t".repeat(200)}`,
    statement: "s".repeat(1500), why: "w".repeat(2500), paths: [...files, "/abs/file.js", "../up.js", "C:\\x.js"], tags: ["a b", "", "a b"]
  });
  assert.equal(args.agent_id.length, 64);
  assert.equal(args.title.length <= 120 && !args.title.includes("\n"), true);
  assert.equal(args.statement.length <= 1000 && args.why.length <= 2000, true);
  assert.deepEqual(args.paths, ["src/a/*", "src/b/*"]);
  assert.deepEqual(args.tags, ["a-b"]);
});

test("a refused write is logged by code only and does not stop the run", async () => {
  const { adapter } = createAdapter({
    recordNote: () => {
      throw toolFailure("secret_rejected", "content contains hunter2-value");
    }
  });
  const logger = createLogger();
  const resilient = new ResilientLlmMemoryAdapter({ primaryAdapter: adapter, logger });

  const result = await resilient.captureTriageInsight({ ticketKey: "GEN-1", content: "hunter2-value" });

  assert.deepEqual(result, { stored: false, source: "fallback", code: "secret_rejected" });
  assert.deepEqual(logger.warnings[0].details, { operation: "triage", ticketKey: "GEN-1", code: "secret_rejected" });
  assert.equal(JSON.stringify(logger.warnings).includes("hunter2"), false);
  assert.deepEqual(resilient.getUsage().failureCodes, { secret_rejected: 1 });
  assert.equal(resilient.getUsage().degraded, false);
});

test("after an outage calls pause for a minute, except releases", async () => {
  let clock = 0;
  let online = false;
  const { adapter, actions } = createAdapter({
    ensureProject: () => {
      if (!online) {
        throw outage();
      }
      return { projectId: "exodia" };
    },
    recall: { items: [lesson] },
    digest: { items: [] },
    releaseWorktree: { released: true }
  });
  const logger = createLogger();
  const resilient = new ResilientLlmMemoryAdapter({ primaryAdapter: adapter, logger, now: () => clock });

  const first = await resilient.recallForTicket(ticket);
  assert.deepEqual([first.used, first.source, first.degraded], [false, "fallback", true]);
  assert.equal((await resilient.captureTriageInsight({ ticketKey: "GEN-1" })).code, "paused");
  assert.deepEqual(actions(), ["ensureProject"]);
  assert.equal(resilient.getUsage().degraded, true);
  assert.equal(resilient.getUsage().failures, 2);

  online = true;
  assert.equal((await resilient.releaseWorktree({ worktree: "app/core-app" })).released, true);
  clock += 60001;
  assert.equal((await resilient.recallForTicket(ticket)).used, true);
});

test("mock memory reports itself and never claims to have stored anything", async () => {
  const adapter = new LlmMemoryAdapter();
  assert.deepEqual(await adapter.recallForTicket(ticket), {
    used: false, source: "mock", degraded: false, degradedReason: "", bestSimilarity: null, items: [], constraints: []
  });
  for (const method of ["captureTriageInsight", "captureExecutionInsight", "captureInteractionInsight", "captureOutcomeInsight"]) {
    assert.equal((await adapter[method]({})).stored, false);
  }
});

test("the worktree key never contains an absolute path", () => {
  assert.equal(buildWorktreeKey({ workspaceRoot: "C:\\work\\Main App", repoTarget: "core-app" }), "Main-App/core-app");
  assert.equal(buildWorktreeKey({ workspaceRoot: "/srv/work/main/", repoTarget: "core-app" }), "main/core-app");
});

test("worktree claims block on another holder and continue when memory is down", async () => {
  const holder = { acquired: false, agentId: "exodia:other", expiresAt: "2030-01-01T00:00:00Z" };
  const taken = createAdapter({ claimWorktree: holder });
  const refused = await new WorktreeClaims({ semanticMemoryAdapter: taken.adapter }).acquire("main/core-app");
  assert.equal(refused.acquired, false);
  assert.equal(refused.reason, "worktree main/core-app is already claimed by exodia:other until 2030-01-01T00:00:00Z");

  const free = createAdapter({ claimWorktree: { acquired: true } });
  const claims = new WorktreeClaims({ semanticMemoryAdapter: free.adapter });
  const claim = await claims.acquire("main/core-app");
  await claims.release(claim);
  const [, claimed, released] = free.calls;
  assert.match(claimed.payload.agentId, /^exodia:[0-9a-f-]{36}$/);
  assert.equal(released.payload.agentId, claimed.payload.agentId);
  assert.equal(claimed.payload.ttlMinutes, 120);
  assert.notEqual(free.adapter.claimAgentId, taken.adapter.claimAgentId);

  const logger = createLogger();
  const down = createAdapter({ claimWorktree: () => { throw outage(); } });
  const advisory = await new WorktreeClaims({ semanticMemoryAdapter: down.adapter, logger }).acquire("main/core-app");
  assert.deepEqual([advisory.acquired, advisory.held, logger.warnings.length], [true, false, 1]);
});
