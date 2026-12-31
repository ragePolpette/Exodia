#!/usr/bin/env node
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { ExodiaProcess, findFreePort } from "./lib/exodia-process.js";
import { Narrator } from "./lib/narrator.js";
import { People } from "./lib/people.js";
import { Story } from "./lib/story.js";
import { collectUsage } from "./lib/usage.js";
import { createWorkspace, exodiaRoot } from "./lib/workspace.js";

const usageText = `Exodia, from ticket to merged pull request, in a throwaway repository.

  npm run demo                     scripted agent: no credentials, no cost, same result every time
  npm run demo -- --live           the real agent, claude -p, with your login; it costs money

Options
  --live                           use the real agent
  --model <name>                   model for --live (default: sonnet)
  --max-usd <amount>               most that --live may spend in all (default: 3)
  --env-passthrough <NAME,NAME>    names of variables the agent needs too, such as HTTPS_PROXY
  --memory <url>                   a running llm-memory, e.g. http://127.0.0.1:8767/mcp
  --memory-project <id>            its project (default: a new one for every run)
  --out <folder>                   where to put everything (default: data/demo/<time>)
  --help                           this text
`;

function readOptions(args) {
  const { values } = parseArgs({
    args,
    options: {
      live: { type: "boolean", default: false },
      model: { type: "string", default: "sonnet" },
      "max-usd": { type: "string", default: "3" },
      "env-passthrough": { type: "string", default: "" },
      memory: { type: "string", default: "" },
      "memory-project": { type: "string", default: "" },
      out: { type: "string", default: "" },
      help: { type: "boolean", default: false }
    }
  });
  const maxUsd = Number(values["max-usd"]);
  if (!(maxUsd > 0)) {
    throw new Error("--max-usd needs an amount above 0");
  }
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  return {
    help: values.help,
    live: values.live,
    model: values.model,
    maxUsd,
    envPassthrough: values["env-passthrough"].split(",").map((name) => name.trim()).filter(Boolean),
    memoryUrl: values.memory,
    memoryProject: values["memory-project"] || `exodia-demo-${stamp}`,
    out: path.resolve(values.out || path.join(exodiaRoot, "data", "demo", stamp))
  };
}

function printUsage(narrator, usage) {
  narrator.title("What it took");
  for (const [phase, totals] of Object.entries(usage.byPhase)) {
    narrator.say(`${phase}: ${totals.calls} call(s), ${(totals.durationMs / 1000).toFixed(1)}s, $${totals.costUsd.toFixed(4)}`);
  }
  narrator.say(
    `total: ${usage.calls} calls, ${usage.inputTokens + usage.cacheReadTokens} tokens in, ${usage.outputTokens} out, $${usage.costUsd.toFixed(4)}`
  );
}

/** Runs the whole demo and returns its report. */
export async function runDemo(options, { write, color = false } = {}) {
  const startedAt = Date.now();
  await mkdir(options.out, { recursive: true });
  const narrator = new Narrator({
    write,
    color,
    hidden: [
      { value: options.out, name: "<demo folder>" },
      { value: exodiaRoot, name: "<exodia>" }
    ]
  });
  narrator.title("Exodia demo");
  narrator.say(
    options.live
      ? `Agent: LIVE, claude -p with model "${options.model}", at most $${options.maxUsd.toFixed(2)}`
      : "Agent: SCRIPTED. No model is called: its answers are written in demo/agent/script.js."
  );
  narrator.say(options.memoryUrl ? "Memory: the llm-memory server given with --memory" : "Memory: sandbox stand-in for llm-memory");
  narrator.say("Jira and Bitbucket: sandbox MCP servers. Git, tests and everything Exodia does: real.");

  const port = await findFreePort();
  const workspace = await createWorkspace(options.out, { port, options });
  const exodia = new ExodiaProcess({
    workspace,
    port,
    onEvent: ({ event, ticketKey, status, reasonCode }) =>
      narrator.detail(`> ${[event, ticketKey, status, reasonCode].filter(Boolean).join(" ")}`)
  });
  const story = new Story({ exodia, people: new People(workspace), narrator, workspace, live: options.live });
  let error = null;
  try {
    await story.run();
  } catch (failure) {
    error = failure.message;
    narrator.check(false, error);
  } finally {
    await exodia.stop();
  }

  const usage = await collectUsage(workspace.logsDirectory);
  printUsage(narrator, usage);
  const passed = !error && story.checks.every((check) => check.passed);
  narrator.title(passed ? "Done: every check passed" : "Something went wrong, see the checks marked FAILED");
  narrator.say(`Everything is in ${options.out}`);

  const report = {
    passed,
    agent: options.live ? "live" : "scripted",
    memory: options.memoryUrl ? "llm-memory" : "sandbox",
    startedAt: new Date(startedAt).toISOString(),
    durationMs: Date.now() - startedAt,
    error,
    checks: story.checks,
    cycles: story.cycles,
    hostileTicket: story.hostileOutcome ?? null,
    recalledMemories: story.recalled ?? [],
    usage
  };
  await writeFile(path.join(options.out, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  await writeFile(path.join(options.out, "transcript.txt"), narrator.transcript());
  return report;
}

async function main() {
  const options = readOptions(process.argv.slice(2));
  if (options.help) {
    console.log(usageText);
    return;
  }
  const { passed } = await runDemo(options, { color: Boolean(process.stdout.isTTY) && !process.env.NO_COLOR });
  if (!passed) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
