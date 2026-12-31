import { McpToolError, unwrapToolResult } from "../tool-call.js";

export function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * An answer Exodia cannot read is an error, never an empty list: "no comments" and "comments I did
 * not understand" must not look the same. Names the fields received, never their values.
 */
export function unknownShape(toolName, problem, value) {
  const fields = isObject(value) ? Object.keys(value).slice(0, 20).join(", ") || "none" : value === null ? "none" : typeof value;
  return new McpToolError(
    "unknown_response_shape",
    `${toolName} answered in a form Exodia does not know: ${problem} (fields received: ${fields})`,
    { toolName }
  );
}

export function readObject(toolName, result) {
  const { data } = unwrapToolResult(result);
  if (!isObject(data)) {
    throw unknownShape(toolName, "a JSON object was expected", data);
  }
  return data;
}

/** The text at `path` in `value`, or an error that names what is missing. */
export function requireText(toolName, value, path) {
  const found = path.split(".").reduce((current, key) => current?.[key], value);
  if (typeof found !== "string" || !found) {
    throw unknownShape(toolName, `${path} is missing`, value);
  }
  return found;
}

/** Guards every paginated reading: a server that ignores the page argument would loop forever. */
export function createPageGuard(toolName, maxPages) {
  const seen = new Set();
  let pages = 0;
  return (ids) => {
    pages += 1;
    if (pages > maxPages) {
      throw new McpToolError("too_many_pages", `${toolName} has more than ${maxPages} pages of results`, { toolName });
    }
    if (ids.length > 0 && ids.every((id) => seen.has(id))) {
      throw new McpToolError("paging_broken", `${toolName} returned the same page twice`, { toolName });
    }
    const fresh = ids.map((id) => !seen.has(id));
    ids.forEach((id) => seen.add(id));
    return fresh;
  };
}
