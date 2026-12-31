// Stand-in for the Claude Code CLI. It reads scenario.json from its own directory and logs every
// call to calls.jsonl, so tests need neither a shell nor environment variables.
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const directory = path.dirname(fileURLToPath(import.meta.url));
const scenario = JSON.parse(readFileSync(path.join(directory, "scenario.json"), "utf8"));
const args = process.argv.slice(2);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);

function phaseOf(schema) {
  const names = Object.keys(schema.properties ?? {});
  if (names.includes("verdict")) return "audit";
  if (names.includes("feasibility")) return "analysis";
  return names.includes("changedFiles") ? "implementation" : "implementation_verification";
}

function main() {
  if (args[0] === "--version") {
    console.log(`${scenario.version ?? "2.1.355"} (Claude Code)`);
    return;
  }
  if (args[0] === "--help") {
    const flags = [
      "--print", "--output-format <format>", "--json-schema <schema>", "--restricted", "--strict-mcp-config",
      "--permission-prompts <target>", "--no-session-persistence", "--disable-slash-commands", "--tools <tools...>",
      "--allowedTools, --allowed-tools <tools...>", "--disallowedTools, --disallowed-tools <tools...>", "--max-budget-usd <amount>", "--model <model>", "--effort <level>",
      '--permission-mode <mode> (choices: "acceptEdits", "dontAsk", "plan")'
    ];
    console.log(flags.filter((flag) => !(scenario.unsupportedFlags ?? []).some((name) => flag.startsWith(name))).join("\n"));
    return;
  }
  if (option("--max-turns") === "exodia-probe") {
    console.error(
      (scenario.unsupportedFlags ?? []).includes("--max-turns")
        ? "error: unknown option '--max-turns'"
        : "error: option '--max-turns <turns>' argument 'exodia-probe' is invalid. must be a number"
    );
    process.exitCode = 1;
    return;
  }
  if (args[0] === "auth") {
    console.log(JSON.stringify({ loggedIn: scenario.loggedIn ?? true, authMethod: "oauth_token" }));
    process.exitCode = (scenario.loggedIn ?? true) ? 0 : 1;
    return;
  }

  const input = readFileSync(0, "utf8");
  const phase = phaseOf(JSON.parse(option("--json-schema")));
  const callsFile = path.join(directory, "calls.jsonl");
  const callIndex = existsSync(callsFile) ? readFileSync(callsFile, "utf8").trim().split("\n").length : 0;
  appendFileSync(callsFile, `${JSON.stringify({ phase, args, input, cwd: process.cwd(), env: process.env })}\n`);

  const response = scenario.responses?.[callIndex] ?? scenario.phases?.[phase] ?? {};
  for (const [file, content] of Object.entries(response.writeFiles ?? {})) {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  for (const [command, ...commandArgs] of response.commands ?? []) {
    execFileSync(command, commandArgs, { stdio: "ignore" });
  }
  if (response.grandchildPidFile) {
    // A test command started by the agent: in its own session, deaf to SIGTERM.
    const script = "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);";
    const child = spawn(process.execPath, ["-e", script], { detached: true, stdio: "ignore" });
    child.unref();
    writeFileSync(response.grandchildPidFile, `${child.pid}`);
  }
  if (response.hangMs) {
    setTimeout(() => {}, response.hangMs);
    return;
  }
  if (response.stderr) {
    console.error(response.stderr);
  }
  if (response.stdout !== undefined) {
    console.log(response.stdout);
  } else {
    console.log(
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        num_turns: 3,
        duration_ms: 1200,
        total_cost_usd: response.costUsd ?? 0.01,
        permission_denials: [],
        modelUsage: {
          "claude-main": {
            inputTokens: 10,
            cacheCreationInputTokens: 90,
            cacheReadInputTokens: 500,
            outputTokens: 40,
            costUSD: response.costUsd ?? 0.01
          }
        },
        structured_output: response.output,
        ...response.envelope
      })
    );
  }
  process.exitCode = response.exitCode ?? 0;
}

main();
