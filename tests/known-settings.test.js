import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { loadConfig } from "../src/config/load-config.js";

const root = path.resolve(import.meta.dirname, "..");

async function load(config) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "exodia-settings-"));
  const file = path.join(directory, "harness.json");
  await writeFile(file, typeof config === "string" ? config : JSON.stringify(config));
  return loadConfig(file);
}

for (const [name, config, message] of [
  ["a mistyped limit", { unattended: { maxOpenPullRequest: 1 } }, /: unattended\.maxOpenPullRequest; did you mean "maxOpenPullRequests"\?$/],
  ["a mistyped section", { verifcation: {} }, /: verifcation; did you mean "verification"\?$/],
  ["a setting in the wrong section", { maxUsdPerRun: 5 }, /: maxUsdPerRun; did you mean agentRuntime\.budget\.maxUsdPerRun\?$/],
  [
    "a mistyped provider setting",
    { agentRuntime: { providers: { "claude-code": { maxBudgetUSD: 2 } } } },
    /: agentRuntime\.providers\["claude-code"\]\.maxBudgetUSD; did you mean "maxBudgetUsd"\?$/
  ],
  ["a mistyped phase", { agentRuntime: { providers: { "claude-code": { phaseModels: { audits: "x" } } } } }, /phaseModels\.audits; did you mean "audit"/],
  ["a rule in a list", { targeting: { rules: [{ target: "a" }, { target: "b", repo: "b" }] } }, /: targeting\.rules\[1\]\.repo; did you mean "repoTarget"\?$/],
  ["a check", { verification: { preflightCommands: [{ command: "npm", arg: ["test"] }] } }, /preflightCommands\[0\]\.arg; did you mean "args"\?$/],
  ["a name of every object", { execution: { constructor: 1 } }, /: execution\.constructor$/],
  ["two of them", { foo: 1, execution: { zzz: 1 } }, /: Unknown settings in the configuration: foo, execution\.zzz$/],
  ["a value that would switch approvals off", { workflow: { humanApprovalPolicy: "allways" } }, /did you mean "always"\?/]
]) {
  test(`${name} stops the start and is named`, async () => {
    await assert.rejects(load(config), message);
  });
}

test("free names stay free", async () => {
  await load({
    verification: { allowedPathPrefixesByRepo: { "any-repository": ["src"] } },
    mcpBridge: { allowedActionsByServer: { "any-server": ["x"] }, fixtures: { "any.action": {} }, env: { ANY: "1" } },
    scheduling: { profiles: { nightly: { command: "triage" } } },
    interaction: { transports: { slack: { channelsByPhase: { triage: "#a" } } } },
    adapters: { llmContext: { anything: 1 }, jira: "mock" },
    mockTickets: [{ key: "A-1", whatever: 1 }]
  });
});

test("settings that were replaced keep their own message", async () => {
  await assert.rejects(
    load({ adapters: { bitbucket: { kind: "mcp", mcp: { server: "atlassian", repository: "a/b" } } } }),
    /MCP servers Exodia no longer uses \(adapters\.bitbucket\.mcp\.repository\)/
  );
});

test("the comment on a stopped ticket can be switched off in the file", async () => {
  assert.equal((await load({})).workflow.commentOnStop, true);
  assert.equal((await load({ workflow: { commentOnStop: false } })).workflow.commentOnStop, false);
});

test("every configuration of this repository and of its documents is accepted", async () => {
  const files = [
    ...(await readdir(path.join(root, "config"))).filter((name) => name.endsWith(".example.json")).map((name) => path.join("config", name)),
    path.join("examples", "gestione-ordini", "exodia.config.json"),
    path.join("deploy", "container", "harness.config.example.json")
  ];
  assert.ok(files.length > 5);
  for (const file of files) {
    await loadConfig(path.join(root, file));
  }
  const blocks = (await readFile(path.join(root, "docs", "CONFIGURATION.md"), "utf8")).match(/(?<=```json\r?\n)[\s\S]*?(?=```)/g);
  assert.ok(blocks.length >= 2);
  for (const block of blocks) {
    await load(block);
  }
});
