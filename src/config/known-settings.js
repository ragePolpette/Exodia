import { describeSuggestion } from "./suggest-name.js";

// In a shape an object lists the settings that exist, `anything` accepts every content, and "*"
// stands for a name that the user chooses.
const anything = null;
const agentPhases = { analysis: anything, audit: anything, implementation: anything, implementation_verification: anything };

const rule = {
  target: anything,
  repoTarget: anything,
  area: anything,
  inScope: anything,
  feasibility: anything,
  implementationHint: anything,
  aliases: anything,
  scopeAliases: anything,
  projectKeys: anything
};

/** Settings that have no default, and places where names are free. */
const extras = {
  $schema: anything,
  adapters: {
    llmMemory: { mcp: { projectId: anything, namespace: anything } },
    llmSqlDb: { mcp: { fallbackToMockOnError: anything } },
    bitbucket: {
      mock: { repository: anything },
      mcp: { baseBranch: anything, allowedRemoteHosts: anything, runGitHooks: anything, operations: { "*": { action: anything, enabled: anything } } }
    }
  },
  agentRuntime: {
    capabilities: anything,
    providers: { "claude-code": { phaseModels: agentPhases, maxTurns: agentPhases }, pi: { toolsByPhase: agentPhases } }
  },
  verification: {
    envPassthrough: anything,
    allowDeletedTestFiles: anything,
    preflightCommands: [
      { label: anything, command: anything, args: anything, cwd: anything, timeoutMs: anything, allowedExitCodes: anything, enabled: anything }
    ],
    sensitiveScan: { exampleFiles: [{ path: anything, jsonFieldPolicies: anything }] }
  },
  targeting: { rules: [rule] },
  interaction: { destination: anything },
  scheduling: { profiles: { "*": { command: anything, dryRun: anything, executionEnabled: anything, report: anything } } },
  followUp: { enabled: anything, allowedReviewers: anything, maxRoundsPerPullRequest: anything },
  unattended: {
    intervalMinutes: anything,
    maxOpenPullRequests: anything,
    maxTicketsPerCycle: anything,
    maxAttemptsPerTicket: anything,
    shutdownTimeoutMs: anything,
    stateDirectory: anything,
    http: { host: anything, port: anything }
  }
};

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** The settings a configuration with defaults has. An empty object there is a place for free names. */
function toShape(defaults) {
  return isObject(defaults) && Object.keys(defaults).length > 0
    ? Object.fromEntries(Object.entries(defaults).map(([key, value]) => [key, toShape(value)]))
    : anything;
}

function mergeShapes(left, right) {
  if (!isObject(left) || !isObject(right)) {
    return right ?? left;
  }
  const merged = { ...left };
  for (const [key, shape] of Object.entries(right)) {
    merged[key] = Object.hasOwn(left, key) ? mergeShapes(left[key], shape) : shape;
  }
  return merged;
}

function describePath(parent, key) {
  return /^[A-Za-z_$][\w$]*$/.test(key) ? `${parent}${parent ? "." : ""}${key}` : `${parent}[${JSON.stringify(key)}]`;
}

/** Where a setting of this name does exist, for one that was written in the wrong section. */
function findElsewhere(shape, name, parent = "") {
  if (!isObject(shape)) {
    return [];
  }
  return Object.entries(shape).flatMap(([key, inner]) => {
    const place = describePath(parent, key);
    return [...(key === name ? [place] : []), ...findElsewhere(inner, name, place)];
  });
}

function findUnknown(value, shape, parent, root) {
  if (Array.isArray(shape)) {
    return Array.isArray(value) ? value.flatMap((entry, index) => findUnknown(entry, shape[0], `${parent}[${index}]`, root)) : [];
  }
  if (!isObject(shape) || !isObject(value)) {
    return [];
  }
  return Object.entries(value).flatMap(([key, inner]) => {
    const place = describePath(parent, key);
    if (Object.hasOwn(shape, key) && key !== "*") {
      return findUnknown(inner, shape[key], place, root);
    }
    if (shape["*"]) {
      return findUnknown(inner, shape["*"], place, root);
    }
    const suggestion = describeSuggestion(key, Object.keys(shape));
    const [elsewhere] = suggestion ? [] : findElsewhere(root, key);
    return [`${place}${elsewhere ? `; did you mean ${elsewhere}?` : suggestion}`];
  });
}

/** Refuses a configuration with a setting that does not exist: a mistyped limit would be no limit. */
export function assertKnownSettings(config, defaults) {
  const shape = mergeShapes(toShape(defaults), extras);
  const unknown = findUnknown(config, shape, "", shape);
  if (unknown.length > 0) {
    throw new Error(`Unknown ${unknown.length === 1 ? "setting" : "settings"} in the configuration: ${unknown.join(", ")}`);
  }
}
