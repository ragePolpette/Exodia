import os from "node:os";
import { documentedFlags } from "./claude-code-args.js";
import { runProcess } from "../process/run-process.js";

export const verifiedClaudeCodeVersion = "2.1.355";

const probeTimeoutMs = 30000;
const cachedProbes = new Map();

function listMissingFlags(helpText) {
  return documentedFlags.filter((flag) => !new RegExp(`(?:^|[\\s,])${flag}(?=[\\s,]|$)`, "m").test(helpText));
}

async function probe(launcher, env) {
  const run = (args) =>
    runProcess({
      command: launcher.command,
      args: [...launcher.prefixArgs, ...args],
      cwd: os.tmpdir(),
      env,
      timeoutMs: probeTimeoutMs
    });
  // A non-numeric value makes the CLI reject the option before any request is sent.
  const [version, help, maxTurns] = await Promise.all([
    run(["--version"]),
    run(["--help"]),
    run(["--print", "--max-turns", "exodia-probe"])
  ]);

  if (version.spawnError || help.spawnError) {
    throw version.spawnError ?? help.spawnError;
  }
  if (help.exitCode !== 0) {
    throw new Error(`claude --help failed: ${(help.stderr || help.stdout).trim().slice(0, 300) || "no output"}`);
  }

  const missingFlags = listMissingFlags(help.stdout);
  if (!help.stdout.includes("dontAsk")) {
    missingFlags.push("--permission-mode dontAsk");
  }
  if (!/max-turns/.test(maxTurns.stderr + maxTurns.stdout) || /unknown option/i.test(maxTurns.stderr)) {
    missingFlags.push("--max-turns");
  }

  return {
    version: version.stdout.match(/\d+\.\d+\.\d+\S*/)?.[0] ?? "unknown",
    missingFlags
  };
}

/** Free check of the installed CLI, executed once per process and per launcher. */
export function probeClaudeCodeCapabilities({ launcher, env }) {
  const key = JSON.stringify([launcher.command, launcher.prefixArgs]);
  if (!cachedProbes.has(key)) {
    const pending = probe(launcher, env);
    cachedProbes.set(key, pending);
    pending.catch(() => cachedProbes.delete(key));
  }
  return cachedProbes.get(key);
}

export function describeMissingFlags({ version, missingFlags }) {
  return [
    `Claude Code ${version} does not support ${missingFlags.join(", ")}.`,
    "Exodia never runs the CLI without its hardening flags.",
    `Update it with "claude update" (verified with ${verifiedClaudeCodeVersion}).`
  ].join(" ");
}
