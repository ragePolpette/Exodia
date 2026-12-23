import test from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadConfig } from "../src/config/load-config.js";
import { renderDoctorReport, runDoctor } from "../src/doctor/doctor-service.js";
import { requiredToolsByAdapter } from "../src/doctor/mcp-checks.js";
import { checkExecutionPolicies, checkWorkspace } from "../src/doctor/workspace-checks.js";
import { ExecutionService } from "../src/execution/execution-service.js";
import { assertGitVersion } from "../src/process/run-git.js";
import { listServerTools } from "../src/mcp/list-server-tools.js";
import { withRunLock } from "../src/scheduling/run-lock.js";
import { atlassianSchemas, startFakeAtlassian } from "./helpers/fake-atlassian.js";
import { createFakeClaude, createTargetWorktree, git } from "./helpers/fake-claude.js";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const fakeServer = path.join(repositoryRoot, "tests", "fixtures", "mcp", "fake-mcp-server.mjs");

function find(result, name) {
  return result.checks.filter((check) => check.name === name);
}

async function writeConfig(config) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "exodia-doctor-"));
  const configPath = path.join(directory, "harness.config.json");
  await writeFile(configPath, JSON.stringify(config));
  return configPath;
}

async function claudeCodeConfig({ scenario, target, ...overrides } = {}) {
  const fake = await createFakeClaude(scenario);
  const workspaceRoot = target ?? (await createTargetWorktree());
  const configPath = await writeConfig({
    agentRuntime: {
      enabled: true,
      provider: "claude-code",
      workspaceRoot,
      providers: { "claude-code": { command: fake.command } }
    },
    execution: { workspaceRoot },
    ...overrides
  });
  return { config: await loadConfig(configPath), configPath, fake, workspaceRoot };
}

test("a healthy claude-code setup passes without any paid call", async () => {
  const { config, fake } = await claudeCodeConfig();
  const result = await runDoctor(config);
  assert.equal(result.status, "passed", renderDoctorReport(result));
  assert.match(find(result, "runtime")[0].detail, /2\.1\.355 supports every hardening flag/);
  assert.equal(find(result, "runtime:auth")[0].status, "pass");
  assert.equal((await fake.calls()).length, 0);
});

test("--probe makes exactly one read-only call", async () => {
  const { config, fake } = await claudeCodeConfig();
  const result = await runDoctor(config, { probe: true });
  assert.match(find(result, "runtime:probe")[0].detail, /cost \$0\.0100/);
  const calls = await fake.calls();
  assert.equal(calls.length, 1);
  assert.ok(calls[0].args.includes("Read,Grep,Glob"));
});

test("an old or signed-out CLI fails the runtime checks", async () => {
  const old = await claudeCodeConfig({ scenario: { version: "2.0.0", unsupportedFlags: ["--restricted"] } });
  const oldResult = await runDoctor(old.config);
  assert.equal(oldResult.status, "failed");
  assert.match(find(oldResult, "runtime")[0].detail, /does not support --restricted/);

  const signedOut = await claudeCodeConfig({ scenario: { loggedIn: false } });
  assert.equal(find(await runDoctor(signedOut.config), "runtime:auth")[0].status, "fail");
});

test("the workspace must be a separate, clean git worktree", async () => {
  const { config, workspaceRoot } = await claudeCodeConfig();
  const real = { ...config, execution: { ...config.execution, dryRun: false } };
  assert.equal((await checkWorkspace(config)).status, "pass");
  assert.match((await checkWorkspace(config, { repositoryRoot: workspaceRoot })).detail, /Exodia repository itself/);

  const bitbucket = (mcp) => ({ kind: "mcp", mcp: { workspaceId: "acme", repoId: "web", ...mcp } });
  await git(workspaceRoot, "remote", "add", "origin", "https://git.example.invalid/acme/web.git");
  const withRemote = { ...real, adapters: { ...config.adapters, bitbucket: bitbucket() } };
  assert.match((await checkWorkspace(withRemote)).detail, /git\.example\.invalid, not on bitbucket\.org/);
  assert.equal((await checkWorkspace(withRemote)).status, "fail");
  const allowed = { ...withRemote, adapters: { bitbucket: bitbucket({ allowedRemoteHosts: ["git.example.invalid"] }) } };
  assert.equal((await checkWorkspace(allowed)).status, "pass");

  await writeFile(path.join(workspaceRoot, "dirty.txt"), "x");
  assert.equal((await checkWorkspace(config)).status, "warn");
  assert.equal((await checkWorkspace(real)).status, "fail");

  const elsewhere = { ...real, agentRuntime: { ...config.agentRuntime, workspaceRoot: await createTargetWorktree() } };
  assert.match((await checkWorkspace(elsewhere)).detail, /different directories/);

  const noGit = await mkdtemp(path.join(os.tmpdir(), "exodia-no-git-"));
  const plain = { ...config, execution: { workspaceRoot: noGit }, agentRuntime: { ...config.agentRuntime, workspaceRoot: noGit } };
  assert.match((await checkWorkspace(plain)).detail, /not a readable git worktree/);
});

test("real execution without policies fails, line by line", async () => {
  const { config } = await claudeCodeConfig({
    execution: { enabled: true, dryRun: false },
    verification: { allowedCommandPrefixes: [] }
  });
  const result = await runDoctor(config);
  const problems = find(result, "policies").filter((check) => check.status === "fail").map((check) => check.detail).join("\n");
  assert.match(problems, /allowedPathPrefixesByRepo is empty/);
  assert.match(problems, /allowedCommandPrefixes is empty/);
  assert.match(problems, /allowRealPrs must be true/);
  assert.match(problems, /bitbucket\.kind/);
  const warnings = find(result, "policies").filter((check) => check.status === "warn").map((check) => check.detail).join("\n");
  assert.match(warnings, /followUp\.allowedReviewers is empty/);
  assert.equal(result.status, "failed");
});

test("the doctor warns about reviewers and approvers that are given by name", () => {
  const warningsFor = (names) =>
    checkExecutionPolicies({
      execution: { enabled: true, dryRun: false },
      interaction: { enabled: true, allowedResponders: names },
      followUp: { enabled: true, allowedReviewers: names }
    })
      .filter(({ detail }) => /that are no account id/.test(detail))
      .map(({ status }) => status);

  assert.deepEqual(warningsFor(["jane doe"]), ["warn", "warn"]);
  assert.deepEqual(warningsFor(["lead@example.invalid", "jane doe"]), ["warn", "warn"]);
  assert.deepEqual(warningsFor(["557058:00000000-0000-0000-0000-000000000000", "lead@example.invalid"]), ["warn"], "Bitbucket sends no address");
  assert.deepEqual(warningsFor(["557058:00000000-0000-0000-0000-000000000000"]), []);
});

test("the doctor compares the allowed targets with the configured ones, also for a dry run", () => {
  const problemsOf = (execution) =>
    checkExecutionPolicies({
      execution: { enabled: true, dryRun: true, baseBranch: "main", ...execution },
      adapters: { bitbucket: { kind: "mcp", mcp: { workspaceId: "acme", repoId: "web" } } }
    }).filter(({ status }) => status === "fail");

  assert.deepEqual(problemsOf({ allowedRepositories: ["web"], allowedBaseBranches: ["main"] }), []);
  const [repository, baseBranch] = problemsOf({ allowedRepositories: ["acme/web"], allowedBaseBranches: ["develop"] });
  assert.match(repository.detail, /allowedRepositories does not contain "web"/);
  assert.match(baseBranch.detail, /allowedBaseBranches does not contain "main"/);
  assert.equal(problemsOf({ dryRun: false, allowedRepositories: ["acme/web"] }).some(({ detail }) => /allowedRepositories/.test(detail)), true);
});

async function mcpConfig(registry, { envPassthrough = [], mode = "external", allowedActionsByServer = {}, ...overrides } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "exodia-doctor-mcp-"));
  const registryFile = path.join(directory, "servers.toml");
  await writeFile(registryFile, registry);
  return loadConfig(
    await writeConfig({
      adapters: {
        jira: { kind: "mcp", mcp: { server: "atlassian", cloudId: "site.example.invalid" } },
        llmMemory: { kind: "mcp", mcp: { server: "llm-memory" } },
        bitbucket: { kind: "mcp", mcp: { server: "atlassian", workspaceId: "acme", repoId: "web" } }
      },
      mcpBridge: { mode, command: "node", args: ["src/mcp/run-bridge.js", "--registry", registryFile], envPassthrough, allowedActionsByServer },
      ...overrides
    })
  );
}

async function startHttpServer(t, tools, bearer = "") {
  const child = spawn(process.execPath, [fakeServer, "http", tools.join(","), bearer], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => child.kill());
  const [chunk] = await once(child.stdout, "data");
  return `http://127.0.0.1:${`${chunk}`.trim()}/mcp`;
}

test("MCP servers are checked over stdio and HTTP for the tools Exodia calls", async (t) => {
  const url = await startHttpServer(t, requiredToolsByAdapter.llmMemory, "test-bearer");
  const { parentCommentId: _parentCommentId, ...properties } = atlassianSchemas.addBitbucketRepoPullRequestComment.properties;
  const atlassian = await startFakeAtlassian({}, {
    schemas: { ...atlassianSchemas, addBitbucketRepoPullRequestComment: { type: "object", properties } }
  });
  t.after(() => atlassian.close());
  const registry = [
    `[mcp_servers.atlassian]\nurl = "${atlassian.url}"`,
    `[mcp_servers.llm-memory]\nurl = "${url}"\nbearer_token_env_var = "MEMORY_TOKEN"`
  ].join("\n\n");
  const processEnv = { ...process.env, MEMORY_TOKEN: "test-bearer" };

  const result = await runDoctor(await mcpConfig(registry, { envPassthrough: ["MEMORY_TOKEN"] }), { processEnv });
  assert.equal(find(result, "mcp:jira")[0].status, "pass", renderDoctorReport(result));
  assert.equal(find(result, "mcp:llmMemory")[0].status, "pass", renderDoctorReport(result));
  assert.equal(find(result, "mcp:bitbucket")[0].status, "warn", "without answers the review still goes on");
  assert.match(find(result, "mcp:bitbucket")[0].detail, /addBitbucketRepoPullRequestComment does not take parentCommentId.*not answered/);
  assert.equal(atlassian.state.opened, 1, "Jira and Bitbucket are checked over one connection");
  assert.equal(atlassian.calls.length, 0, "the doctor calls no tool");
  assert.equal(result.status, "passed", renderDoctorReport(result));

  const hidden = await runDoctor(await mcpConfig(registry), { processEnv });
  assert.match(find(hidden, "mcp:llmMemory")[0].detail, /MEMORY_TOKEN to mcpBridge\.envPassthrough/);

  const wrongToken = { ...processEnv, MEMORY_TOKEN: "another-token" };
  const refused = await runDoctor(await mcpConfig(registry, { envPassthrough: ["MEMORY_TOKEN"] }), { processEnv: wrongToken });
  assert.match(find(refused, "mcp:llmMemory")[0].detail, /not reachable/);
  assert.doesNotMatch(JSON.stringify(refused), /another-token/);
});

test("unknown, unreachable and silent MCP servers are reported", async () => {
  const result = await runDoctor(
    await mcpConfig('[mcp_servers.llm-memory]\nurl = "http://127.0.0.1:9/mcp"')
  );
  assert.match(find(result, "mcp:jira")[0].detail, /not in the registry.*copy the entry from config\/codex\.mcp\.reference\.toml.*replaces atlassian-rovo-mcp/);
  assert.match(find(result, "mcp:bitbucket")[0].detail, /not in the registry/);
  assert.match(find(result, "mcp:llmMemory")[0].detail, /not reachable/);

  await assert.rejects(
    listServerTools({ command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"] }, { timeoutMs: 300 }),
    /no answer within 300ms/
  );

  const fixtures = await runDoctor(await mcpConfig("", { mode: "fixture" }));
  assert.equal(find(fixtures, "mcp")[0].status, "warn");
});

test("actions the bridge would refuse during the work are reported", async () => {
  const check = async (actions) =>
    (
      await runDoctor(
        await mcpConfig("", {
          allowedActionsByServer: { atlassian: actions },
          execution: { enabled: true, dryRun: false, allowRealPrs: true }
        })
      )
    ).checks.filter(({ detail }) => /allowedActionsByServer/.test(detail));

  const [jira, bitbucket] = await check(["searchTicketsByFilter", "findOpenPullRequest"]);
  assert.deepEqual([jira.name, jira.status, bitbucket.name, bitbucket.status], ["mcp:jira", "fail", "mcp:bitbucket", "fail"]);
  assert.match(jira.detail, /searchTicketsByJql/);
  assert.match(bitbucket.detail, /findClosedPullRequests, openPullRequest/);
  assert.doesNotMatch(bitbucket.detail, /findOpenPullRequest/);

  const example = JSON.parse(await readFile(path.join(repositoryRoot, "config", "harness.config.real.example.json"), "utf8"));
  assert.deepEqual(await check(example.mcpBridge.allowedActionsByServer.atlassian), [], "the example has the complete list");
});

test("the doctor command prints JSON and exits 1 on failure", async () => {
  const run = (configPath) =>
    new Promise((resolve) => {
      execFile(
        process.execPath,
        [path.join(repositoryRoot, "src", "cli.js"), "doctor", "--config", configPath, "--json"],
        (error, stdout) => resolve({ code: error?.code ?? 0, result: JSON.parse(stdout) })
      );
    });
  const healthy = await claudeCodeConfig();
  const broken = await claudeCodeConfig({ scenario: { loggedIn: false } });
  const [passed, failed] = await Promise.all([run(healthy.configPath), run(broken.configPath)]);
  assert.equal(passed.code, 0);
  assert.equal(passed.result.status, "passed");
  assert.equal(failed.code, 1);
  assert.equal(failed.result.status, "failed");
});

const withChecks = (command, extras = {}) => ({
  verification: {
    allowedPathPrefixesByRepo: { default: ["src"] },
    allowedCommandPrefixes: [["node"]],
    preflightCommands: [{ label: "tests", command: "node", args: ["-e", command] }],
    ...extras
  }
});

test("the doctor runs the configured checks on the clean worktree, and a failure is a warning", async () => {
  const passing = await runDoctor((await claudeCodeConfig(withChecks(""))).config);
  assert.equal(find(passing, "checks")[0].status, "pass");
  assert.match(find(passing, "checks")[0].detail, /^they pass without any change \(main at [0-9a-f]+\)$/);

  const { config, workspaceRoot } = await claudeCodeConfig(
    withChecks('require("fs").writeFileSync("report.txt", "x"); console.log("2 tests failed"); process.exit(1)')
  );
  const failing = await runDoctor(config);
  assert.equal(failing.status, "passed");
  const [problem, leftovers] = find(failing, "checks");
  assert.equal(problem.status, "warn");
  assert.match(problem.detail, /do not pass without any change \(main at [0-9a-f]+\).*2 tests failed/);
  assert.match(leftovers.detail, /leave 1 changed or new file/);
  assert.equal(await git(workspaceRoot, "status", "--porcelain"), "", "the next cycle finds a clean worktree");
});

test("the checks are not tried in a dirty worktree, nor while Exodia works in it", async () => {
  const { config, workspaceRoot } = await claudeCodeConfig(withChecks('require("fs").writeFileSync("ran.txt", "x")'));
  await withRunLock(config.scheduling.lockFile, async () => {
    assert.match(find(await runDoctor(config), "checks")[0].detail, /not tried: Exodia is at work/);
  });
  await writeFile(path.join(workspaceRoot, "mine.txt"), "x");
  assert.match(find(await runDoctor(config), "checks")[0].detail, /not tried: they need a clean worktree/);
  assert.equal(await git(workspaceRoot, "status", "--porcelain"), "?? mine.txt");
});

test("real execution without any check needs a setting that says so", async () => {
  const real = { execution: { enabled: true, dryRun: false } };
  const checks = async (verification) => {
    const { config, workspaceRoot } = await claudeCodeConfig({ verification });
    const execution = { ...config.execution, ...real.execution, workspaceRoot };
    return find(await runDoctor({ ...config, execution }), "checks")[0];
  };
  assert.match((await checks({})).detail, /preflightCommands is empty/);
  assert.equal((await checks({})).status, "fail");
  assert.equal((await checks({ preflightCommands: [{ command: "node", enabled: false }] })).status, "fail");
  assert.equal((await checks({ allowNoChecks: true })).status, "warn");

  const service = new ExecutionService();
  const resolve = (verificationConfig) =>
    service.resolveMode({
      executionConfig: { enabled: true, dryRun: false, trustLevel: "mcp-write", allowRealPrs: true },
      verificationConfig,
      bitbucketKind: "mcp",
      bitbucketAdapter: {}
    });
  assert.throws(() => resolve({ preflightCommands: [] }), /real execution needs at least one check/);
  assert.equal(resolve({ allowNoChecks: true }).mode, "real");
});

test("the doctor says when git does not know who commits", async (t) => {
  const { config, workspaceRoot } = await claudeCodeConfig();
  assert.equal(find(await runDoctor(config), "git:identity")[0].status, "pass");

  // A name git refuses hides the one of the user who runs the tests.
  await git(workspaceRoot, "config", "user.name", "<>");
  const names = ["GIT_AUTHOR_NAME", "GIT_COMMITTER_NAME"];
  const kept = names.map((name) => [name, process.env[name]]);
  names.forEach((name) => delete process.env[name]);
  t.after(() => kept.filter(([, value]) => value !== undefined).forEach(([name, value]) => (process.env[name] = value)));
  assert.equal(find(await runDoctor(config), "git:identity")[0].status, "warn");
  const real = { ...config, execution: { ...config.execution, dryRun: false } };
  assert.match(find(await runDoctor(real), "git:identity").find(({ status }) => status === "fail").detail, /does not know who commits/);
});

test("a git that would ignore the block of pushes is refused", () => {
  for (const version of ["git version 2.30.2", "git version 1.99.0", "something else"]) {
    assert.throws(() => assertGitVersion(version), /git 2\.31 or later is required/);
  }
  for (const version of ["git version 2.31.0", "git version 2.43.0.windows.1", "git version 3.0.0"]) {
    assert.doesNotThrow(() => assertGitVersion(version));
  }
});
