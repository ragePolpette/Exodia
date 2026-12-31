import path from "node:path";

function stripComment(line) {
  let quote = "";
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index];
    if (quote) {
      if (character === "\\" && quote === "\"") {
        index += 1;
      } else if (character === quote) {
        quote = "";
      }
      continue;
    }

    if (character === "\"" || character === "'") {
      quote = character;
    } else if (character === "#") {
      return line.slice(0, index).trim();
    }
  }

  return line.trim();
}

// TOML basic strings share the JSON escapes. A single-backslash Windows path is not valid TOML,
// but older registries contain them: keep the text as written instead of failing.
function unescapeBasicString(quoted) {
  try {
    return JSON.parse(quoted);
  } catch {
    return quoted.slice(1, -1);
  }
}

function stripQuotes(value) {
  const trimmed = `${value ?? ""}`.trim();
  if (trimmed.startsWith("\"") && trimmed.endsWith("\"")) {
    return unescapeBasicString(trimmed);
  }

  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1);
  }

  return trimmed;
}

function parseTomlScalar(value) {
  const trimmed = `${value ?? ""}`.trim();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    return JSON.parse(trimmed);
  }

  if (trimmed === "true") {
    return true;
  }

  if (trimmed === "false") {
    return false;
  }

  if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
    return Number(trimmed);
  }

  return stripQuotes(trimmed);
}

export function parseServerRegistryToml(raw) {
  const registry = {};
  let currentTable = null;

  for (const line of `${raw ?? ""}`.split(/\r?\n/)) {
    const trimmed = stripComment(line);
    if (!trimmed) {
      continue;
    }

    const sectionMatch = trimmed.match(/^\[mcp_servers\.([^\].]+)(\.env)?\]$/);
    if (sectionMatch) {
      const [, serverName, envTable] = sectionMatch;
      registry[serverName] ??= {};
      if (envTable) {
        registry[serverName].env ??= {};
      }
      currentTable = envTable ? registry[serverName].env : registry[serverName];
      continue;
    }

    if (trimmed.startsWith("[")) {
      currentTable = null;
      continue;
    }

    const assignment = trimmed.match(/^([A-Za-z0-9_]+)\s*=\s*(.+)$/);
    if (currentTable && assignment) {
      const [, key, value] = assignment;
      currentTable[key] = parseTomlScalar(value);
    }
  }

  return registry;
}

export function normalizeServerAlias(serverName) {
  return `${serverName ?? ""}`.trim().replace(/_/g, "-");
}

export function resolveServerDefinition(registry, serverName) {
  const direct = registry?.[serverName];
  if (direct) {
    return direct;
  }

  const normalized = normalizeServerAlias(serverName);
  if (registry?.[normalized]) {
    return registry[normalized];
  }

  const alternative = normalized.replace(/-/g, "_");
  return registry?.[alternative] ?? null;
}

/** What to do about a server that is named in the configuration, but not in the registry. */
export function describeUnknownServer(registry, serverName) {
  const known = Object.keys(registry ?? {});
  return [
    `server "${serverName}" is not in the registry of the MCP bridge (it contains: ${known.join(", ") || "nothing"})`,
    "correct the name in the configuration, or copy the entry from config/codex.mcp.reference.toml",
    ...(normalizeServerAlias(serverName) === "atlassian" ? ["it replaces atlassian-rovo-mcp and llm-bitbucket-mcp"] : [])
  ].join("; ");
}

/** Same default and `--registry` argument as run-bridge.js. */
export function resolveRegistryFile(config = {}, cwd = process.cwd()) {
  const args = Array.isArray(config.mcpBridge?.args) ? config.mcpBridge.args : [];
  const index = args.indexOf("--registry");
  return path.resolve(cwd, (index >= 0 && args[index + 1]) || path.join("config", "codex.mcp.reference.toml"));
}
