const supportedAuthModes = ["subscription", "api-key"];
const supportedEfforts = ["", "low", "medium", "high", "xhigh", "max"];
const defaultMaxTurns = Object.freeze({
  analysis: 40,
  audit: 25,
  implementation: 80,
  implementation_verification: 30
});

// Basic process variables (PATH, HOME, ...) come from the shared runtime process policy.
const defaultEnvPassthrough = [
  "USER",
  "USERNAME",
  "LOGNAME",
  "LANG",
  "SystemDrive",
  "HOMEDRIVE",
  "HOMEPATH",
  "ProgramData",
  "ProgramFiles",
  "ProgramFiles(x86)",
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_CODE_GIT_BASH_PATH",
  // Opt-in of the CLI: hides its credentials from the commands it starts (needs bubblewrap on Linux).
  "CLAUDE_CODE_SUBPROCESS_ENV_SCRUB"
];

function text(value) {
  return `${value ?? ""}`.trim();
}

function textList(values) {
  return [...new Set((Array.isArray(values) ? values : []).map(text).filter(Boolean))];
}

function positiveInteger(value, fallback) {
  const numeric = Math.floor(Number(value));
  return Number.isFinite(numeric) && numeric > 0 ? numeric : fallback;
}

function requireChoice(value, choices, name) {
  if (!choices.includes(value)) {
    throw new Error(
      `Unsupported agentRuntime.providers["claude-code"].${name}: ${value} (expected ${choices.filter(Boolean).join(", ")})`
    );
  }
  return value;
}

function requireLauncherArgs(values) {
  const args = textList(values);
  const option = args.find((arg) => arg.startsWith("-"));
  if (option) {
    throw new Error(
      `agentRuntime.providers["claude-code"].args accepts launcher arguments only (for example a script path), not CLI options: ${option}`
    );
  }
  return args;
}

export function normalizeClaudeCodeConfig(config = {}, fallbackModel = "") {
  const maxBudgetUsd = Number(config?.maxBudgetUsd ?? 0);
  return {
    command: text(config?.command) || "claude",
    args: requireLauncherArgs(config?.args),
    model: text(config?.model) || text(fallbackModel),
    phaseModels: Object.fromEntries(
      Object.keys(defaultMaxTurns).map((phase) => [phase, text(config?.phaseModels?.[phase])])
    ),
    effort: requireChoice(text(config?.effort), supportedEfforts, "effort"),
    maxTurns: Object.fromEntries(
      Object.entries(defaultMaxTurns).map(([phase, fallback]) => [
        phase,
        positiveInteger(config?.maxTurns?.[phase], fallback)
      ])
    ),
    maxBudgetUsd: Number.isFinite(maxBudgetUsd) && maxBudgetUsd > 0 ? maxBudgetUsd : 0,
    timeoutMs: Math.max(1000, positiveInteger(config?.timeoutMs, 900000)),
    allowCommands: config?.allowCommands ?? true,
    auth: requireChoice(text(config?.auth) || "subscription", supportedAuthModes, "auth"),
    envPassthrough: textList([...defaultEnvPassthrough, ...(Array.isArray(config?.envPassthrough) ? config.envPassthrough : [])])
  };
}
