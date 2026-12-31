import { McpToolError, unwrapToolResult } from "../tool-call.js";

const productionEnvironment = "prod";

function text(value) {
  return `${value ?? ""}`.trim();
}

function resolveDatabase(payload) {
  return text(payload.database) || productionEnvironment;
}

export function buildDiagnosticQueryArguments(payload = {}) {
  const targetId = text(payload.targetId);
  const ticketKey = text(payload.ticketKey);
  return {
    database_target: resolveDatabase(payload),
    ...(targetId ? { target_id: targetId } : {}),
    ...(ticketKey ? { ticket_key: ticketKey } : {}),
    query: text(payload.query),
    parameters: payload.parameters ?? {}
  };
}

export function buildRecordRunArguments(payload = {}) {
  return {
    target_id: text(payload.targetId),
    sql: text(payload.sql),
    parameters: payload.parameters ?? {}
  };
}

function describeSummary(database, summary, returnedRows, blockers) {
  const target = summary.target_id ? `${database} (${summary.target_id})` : database;
  if (blockers.length > 0) {
    return `diagnostic query on ${target} blocked: ${blockers.join("; ")}`;
  }

  const total = Number(summary.row_count ?? returnedRows);
  const count = total === 0 ? "no rows" : total === 1 ? "1 row" : `${total} rows`;
  const notes = [
    summary.truncated || returnedRows < total ? "truncated" : "",
    summary.anonymization_applied ? "anonymized" : ""
  ].filter(Boolean);
  return `query on ${target} returned ${count}${notes.length > 0 ? ` (${notes.join(", ")})` : ""}`;
}

export function mapDiagnosticResult(data, payload = {}) {
  if (!data || !Array.isArray(data.rows) || !data.summary) {
    throw new McpToolError("invalid_response", "run_diagnostic_query returned an unexpected payload", {
      toolName: "run_diagnostic_query"
    });
  }

  const database = resolveDatabase(payload);
  const maxRows = Number(payload.maxRows) || 0;
  const rows = maxRows > 0 ? data.rows.slice(0, maxRows) : data.rows;
  // A policy blocker carries its technical details on the lines after the message.
  const blockers = (data.blockers ?? []).map((blocker) => text(blocker).split("\n")[0]).filter(Boolean);
  return {
    used: true,
    source: "mcp-bridge",
    database,
    targetId: data.summary.target_id ?? "",
    rows,
    columns: data.summary.column_names ?? [],
    rowCount: data.summary.row_count ?? rows.length,
    truncated: Boolean(data.summary.truncated) || rows.length < data.rows.length,
    anonymized: Boolean(data.summary.anonymization_applied),
    blockers,
    summary: describeSummary(database, data.summary, rows.length, blockers)
  };
}

async function runDiagnosticQuery(payload, callTool) {
  const toolArguments = buildDiagnosticQueryArguments(payload);
  if (!toolArguments.query) {
    return {
      used: false,
      source: "mcp-bridge",
      database: toolArguments.database_target,
      rows: [],
      blockers: [],
      summary: ""
    };
  }

  const result = unwrapToolResult(await callTool("run_diagnostic_query", toolArguments));
  return mapDiagnosticResult(result.data, payload);
}

async function recordHarnessRun(payload, callTool) {
  const toolArguments = buildRecordRunArguments(payload);
  const response = { runId: payload.runId ?? "", mode: payload.mode ?? "" };
  if (!toolArguments.sql || !toolArguments.target_id) {
    return {
      ...response,
      stored: false,
      note: "run recording requires an explicit non-production targetId and a sql statement"
    };
  }

  // The server already forbids writes on production targets; this keeps the rule on our side too.
  const target = unwrapToolResult(
    await callTool("db_target_info", { target_id: toolArguments.target_id })
  ).data;
  const environment = text(target?.environment).toLowerCase();
  if (!environment || environment === productionEnvironment) {
    throw new McpToolError(
      "production_target_rejected",
      `run recording refuses target ${toolArguments.target_id}: environment is "${environment || "unknown"}"`,
      { toolName: "db_write" }
    );
  }

  const written = unwrapToolResult(await callTool("db_write", toolArguments)).data;
  return {
    ...response,
    stored: true,
    targetId: toolArguments.target_id,
    rowsAffected: written?.rows_affected ?? 0,
    note: `run recorded on ${toolArguments.target_id}`
  };
}

export async function handleSqlDbRequest({ action, payload, callTool }) {
  if (action === "runDiagnosticQuery") {
    return runDiagnosticQuery(payload, callTool);
  }

  if (action === "recordHarnessRun") {
    return recordHarnessRun(payload, callTool);
  }

  throw new Error(`Unsupported llm-sql-db MCP action: ${action}`);
}
