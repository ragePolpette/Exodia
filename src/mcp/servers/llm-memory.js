import path from "node:path";

import { McpToolError, unwrapToolResult } from "../tool-call.js";

// Limits enforced by llm-memory (src/store_v2/service.py, src/store_v2/path_matching.py).
const limits = Object.freeze({
  agentId: 64,
  content: 8000,
  context: 4000,
  statement: 1000,
  why: 2000,
  how: 2000,
  title: 120,
  query: 2000,
  tag: 64,
  tags: 20,
  path: 240,
  globs: 20,
  files: 50
});

function text(value) {
  return `${value ?? ""}`.trim();
}

function clamp(value, maxLength) {
  const normalized = text(value);
  return normalized.length > maxLength ? `${normalized.slice(0, maxLength - 3).trimEnd()}...` : normalized;
}

function compact(value) {
  return Object.fromEntries(
    Object.entries(value).filter(
      ([, entry]) => entry !== undefined && entry !== "" && !(Array.isArray(entry) && entry.length === 0)
    )
  );
}

function normalizeTags(values = []) {
  return [
    ...new Set(
      values
        .map((value) => text(value).replace(/[^\p{L}\p{N}_.:/-]+/gu, "-").slice(0, limits.tag))
        .filter(Boolean)
    )
  ].slice(0, limits.tags);
}

function isRepoRelativePath(value) {
  return (
    value.length > 0 &&
    value.length <= limits.path &&
    !/[\p{Cc}:]/u.test(value) &&
    !value.split("/").some((segment) => ["", ".", ".."].includes(segment))
  );
}

export function normalizeMemoryPaths(values = []) {
  return [
    ...new Set(
      values
        .map((value) => text(value).replaceAll("\\", "/").replace(/^(?:\.\/)+/, ""))
        .filter(isRepoRelativePath)
    )
  ];
}

// A memory accepts 20 globs: past that, scope it to the directories of the changed files.
function toMemoryGlobs(values) {
  const files = normalizeMemoryPaths(values);
  if (files.length <= limits.globs) {
    return files;
  }

  const directories = files.map((file) => {
    const directory = path.posix.dirname(file);
    return directory === "." ? file : `${directory}/*`;
  });
  return [...new Set(directories)].slice(0, limits.globs);
}

function baseArguments(payload) {
  return {
    project_id: text(payload.projectId),
    agent_id: text(payload.agentId).slice(0, limits.agentId)
  };
}

export function buildMemoryToolArguments(action, payload = {}) {
  const base = baseArguments(payload);
  switch (action) {
    case "recall":
      return compact({
        ...base,
        query: clamp(payload.query, limits.query),
        kinds: payload.kinds,
        limit: payload.limit,
        budget_chars: payload.budgetChars
      });
    case "digest":
      return compact({ ...base, limit: payload.limit, budget_chars: payload.budgetChars });
    case "forFiles":
      return compact({
        ...base,
        paths: normalizeMemoryPaths(payload.paths).slice(0, limits.files),
        limit: payload.limit
      });
    case "recordNote":
      return compact({
        ...base,
        content: clamp(payload.content, limits.content),
        event_type: payload.eventType,
        context: clamp(payload.context, limits.context),
        tags: normalizeTags(payload.tags),
        session_id: payload.sessionId,
        metadata: payload.metadata,
        ttl_days: payload.ttlDays
      });
    case "saveMemory":
      return compact({
        ...base,
        type: payload.type,
        title: clamp(text(payload.title).replace(/\s+/g, " "), limits.title),
        statement: clamp(payload.statement, limits.statement),
        why: clamp(payload.why, limits.why),
        how: clamp(payload.how, limits.how),
        impact: payload.impact,
        evidence: payload.evidence,
        tags: normalizeTags(payload.tags),
        confidence: payload.confidence,
        paths: toMemoryGlobs(payload.paths)
      });
    case "claimWorktree":
      return compact({ ...base, worktree: text(payload.worktree), ttl_minutes: payload.ttlMinutes });
    case "releaseWorktree":
      return compact({ ...base, worktree: text(payload.worktree) });
    default:
      throw new Error(`Unsupported llm-memory MCP action: ${action}`);
  }
}

async function ensureProject(payload, call) {
  const base = baseArguments(payload);
  const projectId = base.project_id.toLowerCase();
  const { projects = [] } = await call("memory.projects", { action: "list", agent_id: base.agent_id });
  if (projects.some((project) => project.project_id === projectId)) {
    return { projectId, created: false };
  }

  if (payload.create === false) {
    throw new McpToolError(
      "not_found",
      `llm-memory project ${projectId} does not exist and autoCreateProject is disabled`,
      { toolName: "memory.projects" }
    );
  }

  const { created } = await call("memory.projects", {
    action: "create",
    project_id: projectId,
    agent_id: base.agent_id,
    description: "Tickets handled by the Exodia harness"
  });
  return { projectId, created: Boolean(created) };
}

function splitMemoryText(value) {
  const lines = `${value ?? ""}`.split("\n");
  const whyIndex = lines.findIndex((line) => line.startsWith("Why: "));
  if (whyIndex < 0) {
    return { text: `${value ?? ""}`, why: "" };
  }

  const howIndex = lines.findIndex((line, index) => index > whyIndex && line.startsWith("How: "));
  const end = howIndex < 0 ? lines.length : howIndex;
  return {
    text: [...lines.slice(0, whyIndex), ...lines.slice(end)].join("\n"),
    why: lines.slice(whyIndex, end).join("\n").slice("Why: ".length)
  };
}

function toRecallItem(item) {
  const isMemory = item.kind === "memory";
  return {
    id: item.id,
    kind: item.kind,
    type: (isMemory ? item.type : item.event_type) ?? "",
    title: item.title ?? "",
    ...(isMemory ? splitMemoryText(item.text) : { text: item.text ?? "", why: "" }),
    similarity: item.similarity ?? null,
    paths: item.paths ?? []
  };
}

function toKeyMemory(item) {
  return {
    id: item.id,
    type: item.type ?? "",
    impact: item.impact ?? "",
    title: item.title ?? "",
    paths: item.paths ?? []
  };
}

const responseMappers = {
  recall: (data) => ({
    items: (data.items ?? []).map(toRecallItem),
    mode: data.mode ?? "",
    degraded: data.degraded ?? "",
    truncated: Boolean(data.truncated),
    bestSimilarity: data.best_similarity ?? null
  }),
  digest: (data) => ({
    items: (data.items ?? []).map(toKeyMemory),
    truncated: Boolean(data.truncated)
  }),
  forFiles: (data) => ({
    items: (data.items ?? []).map((item) => ({
      id: item.id,
      kind: "memory",
      type: item.type ?? "",
      title: item.title ?? "",
      text: item.statement ?? "",
      why: "",
      similarity: null,
      paths: item.paths ?? []
    })),
    truncated: Boolean(data.truncated)
  }),
  recordNote: (data) => ({
    stored: true,
    source: "mcp",
    id: data.id,
    seenBefore: data.seen_before ?? 0,
    expiresAt: data.expires_at ?? ""
  }),
  saveMemory: (data) => ({ stored: true, source: "mcp", id: data.id, created: Boolean(data.created) }),
  claimWorktree: (data) => ({
    acquired: data.acquired === true,
    agentId: data.claim?.agent_id ?? "",
    expiresAt: data.claim?.expires_at ?? ""
  }),
  releaseWorktree: (data) => ({ released: data.released === true })
};

const toolByAction = {
  recall: "memory.recall",
  digest: "memory.digest",
  forFiles: "memory.for_files",
  recordNote: "memory.note",
  saveMemory: "memory.save",
  claimWorktree: "memory.claim",
  releaseWorktree: "memory.release"
};

export async function handleMemoryRequest({ action, payload, callTool }) {
  const call = async (toolName, toolArguments) => {
    const { data } = unwrapToolResult(await callTool(toolName, toolArguments));
    if (data?.ok !== true) {
      throw new McpToolError("invalid_response", `${toolName} did not confirm the operation`, { toolName });
    }

    return data;
  };

  if (action === "ensureProject") {
    return ensureProject(payload, call);
  }

  const toolName = toolByAction[action];
  if (!toolName) {
    throw new Error(`Unsupported llm-memory MCP action: ${action}`);
  }

  const toolArguments = buildMemoryToolArguments(action, payload);
  if (action === "forFiles" && !toolArguments.paths) {
    return { items: [], truncated: false };
  }

  return responseMappers[action](await call(toolName, toolArguments));
}
