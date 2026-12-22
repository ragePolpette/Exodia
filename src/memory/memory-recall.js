const maxTitleLength = 100;

export function emptyRecall(source, { degraded = false, degradedReason = "" } = {}) {
  return {
    used: false,
    source,
    degraded,
    degradedReason,
    bestSimilarity: null,
    items: [],
    constraints: []
  };
}

function describe(item) {
  const title = `${item.title || item.text || ""}`.replace(/\s+/g, " ").trim();
  return title.length > maxTitleLength ? `${title.slice(0, maxTitleLength - 3).trimEnd()}...` : title;
}

/** Ids and headlines of what a recall returned: the trace kept in decisions, reports and pull requests. */
export function summarizeRecall(recall) {
  const byId = new Map();
  for (const item of [...(recall?.items ?? []), ...(recall?.constraints ?? [])]) {
    if (!byId.has(item.id)) {
      byId.set(item.id, {
        id: item.id,
        kind: item.kind ?? "memory",
        type: item.type ?? "",
        title: describe(item)
      });
    }
  }

  return [...byId.values()];
}

export function formatMemoryReference(reference) {
  const type = reference.type || reference.kind || "memory";
  return `${reference.id}${reference.title ? ` (${type}: ${reference.title})` : ` (${type})`}`;
}

export function formatMemoryUsed(references, { maxItems = 8 } = {}) {
  const shown = references.slice(0, maxItems).map(formatMemoryReference);
  const hidden = references.length - shown.length;
  return `Memory used: ${shown.join("; ")}${hidden > 0 ? `; and ${hidden} more` : ""}`;
}
