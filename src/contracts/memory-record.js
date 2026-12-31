import { assertProductTarget, assertTriageStatus } from "./harness-contracts.js";

function mapLegacyStatus(status) {
  if (status === "stub_candidate" || status === "already_seen") {
    return "feasible";
  }

  return status;
}

function toArray(value) {
  if (Array.isArray(value)) {
    return value.filter(Boolean);
  }

  if (typeof value === "string" && value.trim().length > 0) {
    return [value.trim()];
  }

  return [];
}

// Written only when known, so a later update that ignores them does not erase them.
function optionalFields(record) {
  const fields = {};
  for (const name of ["memory_episode_ids", "changed_files"]) {
    if (Array.isArray(record[name])) {
      fields[name] = toArray(record[name]);
    }
  }
  if (record.pr_id !== undefined && record.pr_id !== null && record.pr_id !== "") {
    fields.pr_id = record.pr_id;
  }
  // Nothing real came of it: a real run starts over (see isDryRunRecord).
  if (record.dry_run === true) {
    fields.dry_run = true;
  }
  return fields;
}

/** What a dry run remembers about work it only imagined: a mock pull request, a question it did not ask. */
export function isDryRunRecord(record) {
  return record.dry_run === true || `${record.pr_url ?? ""}`.startsWith("mock:");
}

/** Ids of the llm-memory notes written about a ticket: the evidence of a later lesson. */
export function appendEpisode(episodeIds = [], episodeId) {
  return [...new Set([...episodeIds, episodeId])].slice(-10);
}

export function normalizeMemoryRecord(record) {
  const normalized = {
    ticket_key: record.ticket_key ?? record.ticketKey,
    project_key: record.project_key ?? record.projectKey ?? "UNKNOWN",
    product_target: record.product_target ?? record.productTarget ?? "unknown",
    repo_target: record.repo_target ?? record.repoTarget ?? "UNKNOWN",
    status_decision: mapLegacyStatus(record.status_decision ?? record.lastDecision ?? "blocked"),
    confidence: record.confidence ?? 0,
    short_reason: record.short_reason ?? record.reason ?? "legacy record",
    implementation_hint: record.implementation_hint ?? "",
    branch_name: record.branch_name ?? record.branchName ?? "",
    pr_url: record.pr_url ?? record.prUrl ?? "",
    last_outcome: record.last_outcome ?? record.lastOutcome ?? "",
    clarification_summary:
      record.clarification_summary ?? record.clarificationSummary ?? "",
    recheck_conditions: toArray(record.recheck_conditions),
    ...optionalFields(record),
    updated_at: record.updated_at ?? record.updatedAt ?? new Date().toISOString()
  };

  assertProductTarget(normalized.product_target);
  assertTriageStatus(normalized.status_decision);
  return normalized;
}

export function createMemoryRecord(decision) {
  const record = {
    ticket_key: decision.ticket_key,
    project_key: decision.project_key,
    product_target: decision.product_target ?? "unknown",
    repo_target: decision.repo_target,
    status_decision: decision.status_decision,
    confidence: decision.confidence,
    short_reason: decision.short_reason,
    implementation_hint: decision.implementation_hint,
    branch_name: decision.branch_name ?? "",
    pr_url: decision.pr_url ?? "",
    last_outcome: decision.last_outcome ?? "",
    clarification_summary:
      decision.clarification_summary ?? decision.clarificationSummary ?? "",
    recheck_conditions: toArray(decision.recheck_conditions),
    ...optionalFields(decision),
    updated_at: new Date().toISOString()
  };

  assertProductTarget(record.product_target);
  assertTriageStatus(record.status_decision);
  return record;
}
