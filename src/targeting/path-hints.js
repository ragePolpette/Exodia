const urlPattern = /\b[a-z][a-z0-9+.-]*:\/\/\S+/gi;
const absolutePathPattern = /(?:\b[A-Za-z]:[\\/]|(?<![\w.)\]-])\/|\\\\)[^\s"'`,;<>|]*/g;
const pathPattern = /(?:[\w@.()[\]-]+[\\/])+[\w@.()[\]-]*\w|\b[\w-]+\.(?:c|cs|cpp|css|go|h|html|java|js|jsx|json|kt|mjs|php|ps1|py|rb|rs|scss|sh|sql|toml|ts|tsx|vb|vue|xml|yaml|yml)\b/gi;
const maxPathLength = 240;

function looksLikePath(value) {
  const segments = value.split("/");
  const fileName = segments.at(-1);
  if (segments.some((segment) => segment === "..") || !/[a-z]/i.test(value)) {
    return false;
  }

  // "and/or" is prose; "src/auth/session" and "src/session.js" are paths.
  return /\.[a-z][a-z0-9]{0,7}$/i.test(fileName) || segments.length > 2;
}

/** Repo-relative paths mentioned in free text, in the order they appear. */
export function extractPathHints(values = [], { limit = 5 } = {}) {
  const paths = [];
  for (const value of values) {
    if (typeof value !== "string") {
      continue;
    }

    const cleaned = value.replace(urlPattern, " ").replace(absolutePathPattern, " ");
    for (const match of cleaned.match(pathPattern) ?? []) {
      const normalized = match.replaceAll("\\", "/").replace(/\/{2,}/g, "/").replace(/^\.\//, "");
      if (normalized.length <= maxPathLength && looksLikePath(normalized)) {
        paths.push(normalized);
      }
    }
  }

  return [...new Set(paths)].slice(0, limit);
}
