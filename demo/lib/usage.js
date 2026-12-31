import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

const fields = ["costUsd", "inputTokens", "outputTokens", "cacheReadTokens", "durationMs", "turns", "permissionDenials"];

function summarize(calls) {
  return Object.fromEntries([
    ["calls", calls.length],
    ...fields.map((field) => [field, Number(calls.reduce((sum, call) => sum + (call[field] ?? 0), 0).toFixed(6))])
  ]);
}

function groupBy(calls, field) {
  const names = [...new Set(calls.map((call) => call[field]))];
  return Object.fromEntries(names.map((name) => [name, summarize(calls.filter((call) => call[field] === name))]));
}

/** What the agent calls cost, read from the run logs Exodia writes. */
export async function collectUsage(logsDirectory) {
  const files = (await readdir(logsDirectory, { recursive: true })).filter((file) => file.endsWith(".jsonl"));
  const entries = (
    await Promise.all(files.map(async (file) => (await readFile(path.join(logsDirectory, file), "utf8")).split("\n")))
  )
    .flat()
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .sort((left, right) => left.timestamp.localeCompare(right.timestamp));
  const calls = entries
    .filter((entry) => entry.message === "Agent runtime call recorded")
    .map((entry) => ({ endedAt: entry.timestamp, runId: entry.runId, ...entry.details }));
  return {
    ...summarize(calls),
    models: [...new Set(calls.map((call) => call.model).filter(Boolean))],
    byPhase: groupBy(calls, "phase"),
    byTicket: groupBy(calls, "ticketKey"),
    details: calls
  };
}
