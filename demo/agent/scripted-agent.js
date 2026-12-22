#!/usr/bin/env node
// NOT a model: a deterministic program with the command line of `claude -p`, so that the demo runs
// the real claude-code provider without credentials and without spending anything.
// Usage: scripted-agent.js <call log> [the options of the CLI]
import { appendFileSync, readFileSync } from "node:fs";
import { answer } from "./script.js";

const agentName = "scripted-demo-agent";
const supportedFlags = [
  "--print",
  "--output-format",
  "--json-schema",
  "--restricted",
  "--strict-mcp-config",
  "--permission-prompts",
  "--permission-mode (dontAsk)",
  "--no-session-persistence",
  "--disable-slash-commands",
  "--tools",
  "--allowedTools",
  "--disallowedTools",
  "--max-budget-usd",
  "--model",
  "--effort"
];

const [callLog, ...args] = process.argv.slice(2);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);

function phaseOf(schema) {
  const fields = Object.keys(schema.properties);
  if (fields.includes("verdict")) {
    return "audit";
  }
  if (fields.includes("feasibility")) {
    return "analysis";
  }
  return fields.includes("changedFiles") ? "implementation" : "implementation_verification";
}

function readInput(prompt) {
  const [open, close] = ["\n<exodia_untrusted_input>\n", "\n</exodia_untrusted_input>"];
  return JSON.parse(prompt.slice(prompt.lastIndexOf(open) + open.length, prompt.lastIndexOf(close)));
}

function run() {
  if (args[0] === "--version") {
    console.log(`0.0.0 (${agentName}, no model)`);
    return;
  }
  if (args[0] === "--help") {
    console.log(supportedFlags.join("\n"));
    return;
  }
  if (args[0] === "auth") {
    console.log(JSON.stringify({ loggedIn: true, authMethod: "none, scripted" }));
    return;
  }
  if (Number.isNaN(Number(option("--max-turns")))) {
    console.error("--max-turns must be a number");
    process.exitCode = 1;
    return;
  }

  const startedAt = Date.now();
  const prompt = readFileSync(0, "utf8");
  const phase = phaseOf(JSON.parse(option("--json-schema")));
  appendFileSync(callLog, `${JSON.stringify({ phase, tools: option("--tools"), prompt })}\n`);
  console.log(
    JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      num_turns: 1,
      duration_ms: Date.now() - startedAt,
      total_cost_usd: 0,
      permission_denials: [],
      modelUsage: { [agentName]: { inputTokens: 0, outputTokens: 0, costUSD: 0 } },
      structured_output: answer(phase, readInput(prompt))
    })
  );
}

run();
