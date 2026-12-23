#!/usr/bin/env node
// Runs before Exodia starts in the container. The separation holds only if no command that the
// configuration allows is executed here, next to the credentials. If one would be, nothing starts.
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findProgramOnPath } from "../../src/process/find-program.js";

const client = fileURLToPath(new URL("./check.js", import.meta.url));
const needsProxy = ["HTTPS_PROXY", "NODE_USE_ENV_PROXY"];

/** True when the program is a name of check.js, which passes the command on to the container for checks. */
export function runsElsewhere(program, { env = process.env } = {}) {
  const file = path.isAbsolute(`${program}`) ? program : findProgramOnPath(`${program ?? ""}`, { env });
  try {
    return Boolean(file) && realpathSync(file) === realpathSync(client);
  } catch {
    return false;
  }
}

export function findConfigProblems(config, { worktree = "/work", isForwarded = runsElsewhere } = {}) {
  const problems = [];
  const { allowedCommandPrefixes, preflightCommands = [] } = config.verification ?? {};
  if (!Array.isArray(allowedCommandPrefixes)) {
    problems.push('verification.allowedCommandPrefixes must be written out, for example [["npm", "test"]]: the default allows node, which runs here');
  }
  const commands = [
    ...(allowedCommandPrefixes ?? []).map((prefix) => ["verification.allowedCommandPrefixes", prefix?.[0]]),
    ...preflightCommands.map((command) => ["verification.preflightCommands", command?.command])
  ];
  for (const [setting, program] of commands.filter(([, name]) => !isForwarded(name))) {
    problems.push(`${setting}: "${program}" would run in this container, next to the credentials; use a program listed in CHECK_PROGRAMS`);
  }

  const bitbucket = config.adapters?.bitbucket?.mcp ?? {};
  if (bitbucket.runGitHooks) {
    problems.push("adapters.bitbucket.mcp.runGitHooks: hooks of the target would run in this container, next to the credentials");
  }
  for (const [setting, folder] of [
    ["agentRuntime.workspaceRoot", config.agentRuntime?.workspaceRoot],
    ["execution.workspaceRoot", config.execution?.workspaceRoot],
    ["adapters.bitbucket.mcp.workspaceRoot", bitbucket.workspaceRoot]
  ]) {
    if (folder !== undefined && folder !== worktree) {
      problems.push(`${setting}: the worktree is ${worktree} in this container`);
    }
  }

  const runtime = config.agentRuntime ?? {};
  const agentVariables = runtime.providers?.["claude-code"]?.envPassthrough ?? [];
  if (runtime.enabled && runtime.provider === "claude-code" && !agentVariables.includes("HTTPS_PROXY")) {
    problems.push('agentRuntime.providers["claude-code"].envPassthrough needs HTTPS_PROXY: there is no other way out');
  }
  const missing = needsProxy.filter((name) => !(config.mcpBridge?.envPassthrough ?? []).includes(name));
  if (config.mcpBridge?.mode === "external" && missing.length > 0) {
    problems.push(`mcpBridge.envPassthrough needs ${missing.join(" and ")}: there is no other way out`);
  }
  return problems;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const problems = findConfigProblems(JSON.parse(readFileSync(process.argv[2], "utf8")));
    problems.forEach((problem) => console.error(`container: ${problem}`));
    process.exitCode = problems.length > 0 ? 2 : 0;
  } catch (error) {
    console.error(`container: ${process.argv[2]} cannot be read: ${error.message}`);
    process.exitCode = 2;
  }
}
