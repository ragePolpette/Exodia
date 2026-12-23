import { agentRuntimePhases } from "./agent-runtime-contracts.js";

export const hardeningArgs = Object.freeze([
  "--restricted",
  "--strict-mcp-config",
  "--permission-prompts",
  "none",
  "--permission-mode",
  "dontAsk",
  "--no-session-persistence",
  "--disable-slash-commands"
]);

// Flags Exodia relies on. --max-turns is not listed by `claude --help`, so it is probed separately.
export const documentedFlags = Object.freeze([
  "--print",
  "--output-format",
  "--json-schema",
  "--restricted",
  "--strict-mcp-config",
  "--permission-prompts",
  "--permission-mode",
  "--no-session-persistence",
  "--disable-slash-commands",
  "--tools",
  "--allowedTools",
  "--disallowedTools",
  "--max-budget-usd",
  "--model",
  "--effort"
]);

const readOnlyTools = ["Read", "Grep", "Glob"];
const writeTools = ["Edit", "Write"];
// Keys often lie next to the code, and what is read may end up in a commit or a pull request.
const unreadablePaths = ["**/.env", "**/.env.*", "**/.git/config", "**/.npmrc", "**/*.pem"];
// Changes there would act on Exodia itself: git hooks, and the instructions of its later prompts.
const protectedPaths = ["**/.git/**", "**/EXODIA.md"];
export const deniedToolRules = Object.freeze([
  ...unreadablePaths.map((entry) => `Read(${entry})`),
  ...[...unreadablePaths, ...protectedPaths].map((entry) => `Edit(${entry})`)
]);
const safeCommandSegment = /^[A-Za-z0-9_./:@=+-]+$/;

export function isWritableRuntimePhase(phase, executionMode = "") {
  return phase === "implementation" && executionMode === "real";
}

/** Turns `verification.allowedCommandPrefixes` into permission rules; segments that could alter a rule are refused. */
export function buildCommandRules(allowedCommandPrefixes = []) {
  const commands = [];
  const rejected = [];

  for (const prefix of Array.isArray(allowedCommandPrefixes) ? allowedCommandPrefixes : []) {
    const segments = Array.isArray(prefix) ? prefix.map((segment) => `${segment ?? ""}`) : [];
    if (segments.length === 0) {
      continue;
    }

    const command = segments.join(" ");
    (segments.every((segment) => safeCommandSegment.test(segment)) ? commands : rejected).push(command);
  }

  return {
    commands,
    rejected,
    rules: commands.map((command) => `Bash(${command} *)`)
  };
}

export function resolveClaudeCodeToolPolicy({
  phase,
  executionMode = "",
  allowCommands = true,
  allowedCommandPrefixes = []
}) {
  if (!agentRuntimePhases.includes(phase)) {
    throw new Error(`Unsupported agent runtime phase: ${phase}`);
  }

  if (!isWritableRuntimePhase(phase, executionMode)) {
    return { tools: [...readOnlyTools], allowedTools: [], commands: [], rejectedCommands: [], writable: false };
  }

  const { commands, rejected, rules } = allowCommands
    ? buildCommandRules(allowedCommandPrefixes)
    : { commands: [], rejected: [], rules: [] };

  return {
    tools: [...readOnlyTools, ...writeTools, ...(rules.length > 0 ? ["Bash"] : [])],
    allowedTools: [...writeTools, ...rules],
    commands,
    rejectedCommands: rejected,
    writable: true
  };
}

export function buildClaudeCodeArgs({
  schema,
  toolPolicy,
  model = "",
  effort = "",
  maxTurns = 0,
  maxBudgetUsd = 0
}) {
  const args = [
    "--print",
    "--output-format",
    "json",
    "--json-schema",
    JSON.stringify(schema),
    ...hardeningArgs,
    "--tools",
    toolPolicy.tools.join(",")
  ];

  if (toolPolicy.allowedTools.length > 0) {
    args.push("--allowedTools", toolPolicy.allowedTools.join(","));
  }
  args.push("--disallowedTools", deniedToolRules.join(","));
  if (model) {
    args.push("--model", model);
  }
  if (effort) {
    args.push("--effort", effort);
  }
  if (maxTurns > 0) {
    args.push("--max-turns", `${maxTurns}`);
  }
  if (maxBudgetUsd > 0) {
    args.push("--max-budget-usd", maxBudgetUsd.toFixed(6));
  }

  return args;
}
