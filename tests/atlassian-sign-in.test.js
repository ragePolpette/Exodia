import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadConfig } from "../src/config/load-config.js";
import { checkMcpServers } from "../src/doctor/mcp-checks.js";
import { checkExecutionPolicies } from "../src/doctor/workspace-checks.js";
import { createMcpClient } from "../src/mcp/create-mcp-client.js";
import { parseServerRegistryToml } from "../src/mcp/server-registry.js";
import { McpToolError } from "../src/mcp/tool-call.js";
import { createAtlassianSession } from "../src/mcp/servers/atlassian.js";
import { atlassianEndpoint } from "../src/mcp/servers/atlassian-contract.js";
import { explainRefusal, findBrowserRisk, findMcpRemoteVersion, testedMcpRemoteVersion, withoutBrowser } from "../src/mcp/servers/atlassian-sign-in.js";
import { startFakeAtlassian } from "./helpers/fake-atlassian.js";
import { isAlive } from "./helpers/is-alive.js";
import { createUnattendedProject } from "./helpers/unattended-project.js";

const bridgeScript = path.resolve("src", "mcp", "run-bridge.js");
const fakeNpx = fileURLToPath(new URL("fixtures/mcp/fake-npx.mjs", import.meta.url));
const fakeRemote = fileURLToPath(new URL("fixtures/mcp/fake-mcp-remote.mjs", import.meta.url));
const names = { ATLASSIAN_EMAIL: "bot@example.invalid", ATLASSIAN_API_TOKEN: "test-api-token" };
const basicHeader = `Basic ${Buffer.from("bot@example.invalid:test-api-token").toString("base64")}`;
const tokenLines = ['basic_user_env_var = "ATLASSIAN_EMAIL"', 'basic_token_env_var = "ATLASSIAN_API_TOKEN"'];

async function createRegistry(lines) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "exodia-sign-in-"));
  const registryFile = path.join(directory, "registry.toml");
  await writeFile(registryFile, ["[mcp_servers.atlassian]", ...lines, ""].join("\n"));
  return { directory, registryFile };
}

async function createRemote(mode, { version = testedMcpRemoteVersion, startupTimeout = 10 } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "exodia-remote-"));
  const logFile = path.join(directory, "starts.jsonl");
  const pidFile = path.join(directory, "pids.json");
  const { registryFile } = await createRegistry([
    `command = ${JSON.stringify(process.execPath)}`,
    `args = ${JSON.stringify([fakeNpx, pidFile, fakeRemote, logFile, mode, `mcp-remote@${version}`, atlassianEndpoint, "--transport", "http-only"])}`,
    `startup_timeout_sec = ${startupTimeout}`
  ]);
  const assertEnded = async () => {
    for (const pid of JSON.parse(await readFile(pidFile, "utf8"))) {
      assert.equal(isAlive(pid), false, "a process of the server was left behind");
    }
  };
  return { registryFile, assertEnded, starts: async () => (await readFile(logFile, "utf8")).trim().split("\n").map((line) => JSON.parse(line)) };
}

function createClient(registryFile, options = {}) {
  return createMcpClient({
    mode: "external",
    command: process.execPath,
    args: [bridgeScript, "--registry", registryFile],
    timeoutMs: 30000,
    retries: 1,
    retryDelayMs: 1,
    ...options
  });
}

const check = (client) => client.request({ server: "atlassian", action: "checkTools", payload: { adapters: ["jira", "bitbucket"] } });

function configFor(registryFile, mcpBridge = {}) {
  return {
    adapters: { jira: { kind: "mcp", mcp: { server: "atlassian" } }, bitbucket: { kind: "mcp", mcp: { server: "atlassian" } } },
    mcpBridge: { mode: "external", args: ["--registry", registryFile], ...mcpBridge }
  };
}

for (const mode of ["no-device-grant", "device-grant"]) {
  test(`nobody signed in through the browser (${mode}): a clear reason at once, and no browser`, async () => {
    const { registryFile, starts, assertEnded } = await createRemote(mode);
    const startedAt = Date.now();
    await assert.rejects(check(createClient(registryFile)), (error) => {
      assert.equal(error.code, "MCP_SIGN_IN_REQUIRED", error.message);
      assert.match(error.message, /run .*mcp-remote@0\.19\.0 "https:\/\/mcp\.atlassian\.com\/v2\/mcp\?tools=all" .* in a terminal/);
      assert.doesNotMatch(error.message, /--device-code/, "the command a person runs must be able to open the browser");
      return true;
    });
    assert.ok(Date.now() - startedAt < 9000, "it does not wait for the time limit");
    const started = await starts();
    assert.equal(started.length, 1, "a missing sign-in is not tried again");
    assert.ok(started[0].includes("--device-code"));
    await assertEnded();
  });
}

test("a server that says nothing is given up after the start limit", async () => {
  const { registryFile, assertEnded } = await createRemote("silent", { startupTimeout: 1 });
  await assert.rejects(check(createClient(registryFile, { retries: 0 })), (error) => {
    assert.equal(error.code, "MCP_SERVER_UNAVAILABLE");
    return /timed out after 1000ms/.test(error.message);
  });
  await assertEnded();
});

test("mcp-remote is kept from the browser unless the registry chose another way to sign in", () => {
  const entry = (...args) => ({ command: "npx", args: ["-y", ...args] });
  assert.deepEqual(withoutBrowser(entry("mcp-remote@0.19.0", atlassianEndpoint)).args.at(-1), "--device-code");
  assert.deepEqual(withoutBrowser(entry("mcp-remote@0.19.0", atlassianEndpoint, "--no-oauth")).args.at(-1), "--no-oauth");
  assert.deepEqual(withoutBrowser({ url: atlassianEndpoint }), { url: atlassianEndpoint });
  assert.equal(findMcpRemoteVersion(entry("mcp-remote@latest")), "");
  assert.equal(findMcpRemoteVersion(entry("other")), null);

  const risk = (command, ...args) => findBrowserRisk({ command, args });
  assert.equal(risk("npx", "-y", "mcp-remote@0.19.0", atlassianEndpoint), "");
  assert.equal(risk("cmd", "/c", "npx", "-y", "mcp-remote@0.20.1", atlassianEndpoint), "");
  assert.match(risk("npx", "-y", "mcp-remote@0.1.38", atlassianEndpoint), /0\.1\.38 may open a browser/);
  for (const started of [["npx", "mcp-remote@latest"], ["mcp-remote"], ["C:\\npm\\mcp-remote.cmd"], ["node", "/opt/node_modules/mcp-remote/dist/proxy.js"], ["npx", "mcp-remote@^0.19.0"]]) {
    assert.match(risk(...started, atlassianEndpoint), /does not say which version/, started.join(" "));
  }
  assert.match(risk("another-bridge", atlassianEndpoint), /a program Exodia does not know/);
  assert.match(risk("sh", "-c", `npx mcp-remote@0.19.0 ${atlassianEndpoint}`), /a program Exodia does not know/);
  assert.equal(risk("another-server"), "");
  assert.equal(findBrowserRisk({ url: atlassianEndpoint }), "");
});

test("a program that could open a browser is not even started", async () => {
  for (const version of ["latest", "0.1.38"]) {
    const { registryFile, starts } = await createRemote("silent", { version });
    await assert.rejects(check(createClient(registryFile)), (error) => {
      assert.equal(error.code, "MCP_SIGN_IN_REQUIRED", error.message);
      return /was not started.*npx -y mcp-remote@0\.19\.0/.test(error.message);
    });
    await assert.rejects(starts(), /ENOENT/);
  }
});

test("a refused HTTP request is a lost sign-in or a missing permission, never a failure of the ticket", () => {
  const explain = (error) => explainRefusal(error, { url: atlassianEndpoint }, "listBitbucketRepoPullRequests")?.code;
  assert.equal(explain(Object.assign(new Error("x"), { code: 401 })), "MCP_SIGN_IN_REQUIRED");
  assert.equal(explain(Object.assign(new Error("x"), { code: 403 })), "MCP_PERMISSION_DENIED");
  assert.equal(explain(new McpToolError("http_403", "x")), "MCP_PERMISSION_DENIED");
  assert.equal(explain(new McpToolError("http_404", "branch 403 not found")), undefined);
  assert.equal(explain(Object.assign(new Error("x"), { code: 500 })), undefined);
});

test("email and token sign in, and a refused, missing or unresolved one is named", async (t) => {
  const server = await startFakeAtlassian({}, { requiredHeader: basicHeader, refusal: "refused:" });
  t.after(() => server.close());
  const { registryFile } = await createRegistry([`url = "${server.url}"`, ...tokenLines]);
  const envPassthrough = Object.keys(names);
  const connect = (processEnv) => check(createClient(registryFile, { envPassthrough, processEnv: { ...process.env, ...processEnv } }));

  assert.deepEqual(await connect(names), { checked: 11, warnings: [] });
  assert.deepEqual([...server.authorizations], [basicHeader]);

  await assert.rejects(connect({ ...names, ATLASSIAN_API_TOKEN: "expired-token-value" }), (error) => {
    assert.equal(error.code, "MCP_SIGN_IN_REQUIRED");
    assert.match(error.message, /check the value of ATLASSIAN_EMAIL and ATLASSIAN_API_TOKEN/);
    const encoded = Buffer.from("bot@example.invalid:expired-token-value").toString("base64");
    assert.ok(!error.message.includes("expired-token-value") && !error.message.includes(encoded));
    return true;
  });

  const missing = async (processEnv, message) => {
    const opened = server.authorizations.size;
    await assert.rejects(connect(processEnv), (error) => {
      assert.equal(error.code, "MCP_SIGN_IN_REQUIRED");
      assert.match(error.message, message);
      assert.match(error.message, /dashboard.*vault reference/);
      return true;
    });
    assert.equal(server.authorizations.size, opened, "nothing is sent without both values");
  };
  await missing({ ...names, ATLASSIAN_API_TOKEN: " " }, /: ATLASSIAN_API_TOKEN is not set or empty/);
  await missing({ ...names, ATLASSIAN_EMAIL: "" }, /: ATLASSIAN_EMAIL is not set or empty/);
  await missing({}, /ATLASSIAN_EMAIL and ATLASSIAN_API_TOKEN are not set or empty/);
  await missing({ ...names, ATLASSIAN_API_TOKEN: "vault://atlassian/token" }, /ATLASSIAN_API_TOKEN still holds a vault reference/);
});

test("the key of a service account is sent as a bearer token, and nothing leaves without encryption", async (t) => {
  const server = await startFakeAtlassian({}, { requiredToken: "service-key-value" });
  t.after(() => server.close());
  const processEnv = { ...names, KEY: "service-key-value" };
  const open = (definition) => {
    const session = createAtlassianSession(definition, { processEnv });
    t.after(() => session.close());
    return session.requireTools(["searchJiraIssuesUsingJql"]);
  };
  assert.ok((await open({ url: server.url, bearer_token_env_var: "KEY" })).size > 0);
  const basic = { basic_user_env_var: "ATLASSIAN_EMAIL", basic_token_env_var: "ATLASSIAN_API_TOKEN" };
  await assert.rejects(open({ url: "http://atlassian.example.invalid/mcp", ...basic }), /without encryption/);
  await assert.rejects(open({ url: server.url, bearer_token_env_var: "KEY", ...basic }), /keep one/);
});

test("the doctor says how to sign in, with either way", async (t) => {
  const details = async (config, processEnv = {}) =>
    (await checkMcpServers(config, { cwd: process.cwd(), processEnv: { ...process.env, ...processEnv } })).map(({ status, name, detail }) => `${status} ${name} ${detail}`);

  const unpinned = await createRemote("no-device-grant", { version: "latest" });
  assert.match((await details(configFor(unpinned.registryFile)))[0], /^fail mcp:jira .*does not say which version.*npx -y mcp-remote@0\.19\.0/);

  const remote = await createRemote("no-device-grant", { version: "0.20.0" });
  const signedOut = await details(configFor(remote.registryFile));
  assert.match(signedOut[0], /^warn mcp:atlassian .*tested with mcp-remote@0\.19\.0, the entry asks for 0\.20\.0/);
  assert.match(signedOut[1], /^fail mcp:jira atlassian: not signed in to Atlassian; sign in once: run /);
  assert.match(signedOut[2], /^fail mcp:bitbucket/);
  assert.equal((await remote.starts()).length, 1, "one connection for both adapters");

  const server = await startFakeAtlassian({}, { requiredHeader: basicHeader });
  t.after(() => server.close());
  const { registryFile } = await createRegistry([`url = "${server.url}"`, ...tokenLines]);
  const hidden = await details(configFor(registryFile), names);
  assert.match(hidden[0], /^fail mcp:jira .*add ATLASSIAN_EMAIL, ATLASSIAN_API_TOKEN to mcpBridge\.envPassthrough/);
  const visible = configFor(registryFile, { envPassthrough: Object.keys(names) });
  assert.match((await details(visible, { ...names, ATLASSIAN_API_TOKEN: "" }))[0], /ATLASSIAN_API_TOKEN is not set or empty.*vault reference/);
  const passed = await details(visible, names);
  assert.deepEqual(passed.map((line) => line.split(" ").slice(0, 2).join(" ")), ["pass mcp:jira", "pass mcp:bitbucket"]);
});

test("the reference registry signs in with the two variables and pins the alternative", async () => {
  const raw = await readFile(path.resolve("config", "codex.mcp.reference.toml"), "utf8");
  assert.deepEqual(parseServerRegistryToml(raw).atlassian, {
    url: atlassianEndpoint,
    basic_user_env_var: "ATLASSIAN_EMAIL",
    basic_token_env_var: "ATLASSIAN_API_TOKEN"
  });
  const alternative = raw.slice(raw.indexOf("# Alternative")).replace(/^# (?=\[|command|args|startup)/gm, "");
  const { atlassian } = parseServerRegistryToml(alternative);
  assert.equal(findMcpRemoteVersion(atlassian), testedMcpRemoteVersion);
  assert.ok(atlassian.args.includes(atlassianEndpoint));
  for (const file of ["mcp", "real", "triage.codex-local"]) {
    const { mcpBridge } = await loadConfig(path.resolve("config", `harness.config.${file}.example.json`));
    assert.ok(Object.keys(names).every((name) => mcpBridge.envPassthrough.includes(name)), file);
  }
});

test("a lost sign-in defers the work: no ticket fails, no attempt counts, no paid call is made", async (t) => {
  const project = await createUnattendedProject(t);
  await project.cycle();
  const calls = (await project.claude.calls()).length;
  const before = JSON.stringify(await project.workItems.get("WEB-1"));
  const registryFile = project.config.mcpBridge.args.at(-1);
  const registry = await readFile(registryFile, "utf8");
  const remote = await createRemote("no-device-grant");
  const signedOut = (await readFile(remote.registryFile, "utf8")).trimEnd();
  await writeFile(registryFile, registry.replace(/\[mcp_servers\.atlassian\][\s\S]*$/, `${signedOut}\n`));

  project.comment(1, "Please rename the function");
  const result = await project.cycle();
  assert.deepEqual([result.status, result.reasonCode, result.intake, result.followUps], ["failed", "", 0, 0]);
  assert.match(result.error, /not signed in to Atlassian/);
  assert.equal(project.events.at(-1).reasonCode, "MCP_SIGN_IN_REQUIRED");
  assert.ok(!project.eventNames().includes("ticket.failed"));
  assert.equal(JSON.stringify(await project.workItems.get("WEB-1")), before);
  assert.equal((await project.claude.calls()).length, calls);

  await writeFile(registryFile, registry);
  assert.equal((await project.cycle()).followUps, 1, "the next cycle takes the work up again");
});

test("a configuration for the old servers is refused with the way to change it", async () => {
  const load = async (config) => {
    const { directory } = await createRegistry([]);
    const file = path.join(directory, "harness.config.json");
    await writeFile(file, JSON.stringify({ mcpBridge: { mode: "external" }, ...config }));
    return loadConfig(file);
  };
  const bitbucket = (mcp) => ({ adapters: { bitbucket: { kind: "mcp", mcp } } });
  const jira = (mcp) => ({ adapters: { jira: { kind: "mcp", mcp } } });
  const migration = (setting) => (error) => {
    assert.ok(error.message.includes(setting), error.message);
    return /set the server of both adapters to "atlassian".*workspaceId and repoId.*allowedActionsByServer/.test(error.message);
  };

  await assert.rejects(load(bitbucket({ server: "llm_bitbucket_mcp", repository: "web" })), migration("adapters.bitbucket.mcp.server=llm_bitbucket_mcp"));
  await assert.rejects(load(bitbucket({ repositoryId: "web" })), migration("adapters.bitbucket.mcp.repositoryId"));
  await assert.rejects(load(jira({ server: "atlassian-rovo-mcp" })), migration("adapters.jira.mcp.server=atlassian-rovo-mcp"));
  await assert.rejects(
    load({ ...jira({ cloudId: "site" }), mcpBridge: { mode: "external", allowedActionsByServer: { atlassian_rovo_mcp: ["searchTicketsByJql"] } } }),
    migration("mcpBridge.allowedActionsByServer.atlassian_rovo_mcp")
  );
  await assert.rejects(load(bitbucket({ workspaceId: "acme" })), /repoId is missing/);
  await assert.rejects(load(bitbucket({ workspaceId: "acme/web", repoId: "web" })), /workspaceId "acme\/web" is not valid/);
  await assert.rejects(load(jira({})), /cloudId is missing/);
  const { adapters } = await load(bitbucket({ workspaceId: " acme ", repoId: "web" }));
  assert.deepEqual([adapters.bitbucket.mcp.server, adapters.bitbucket.mcp.workspaceId], ["atlassian", "acme"]);
});

test("the doctor points out reviewers and responders written as names", () => {
  const reviewers = ["ann rossi", "ann@example.invalid", "712020:00000000-0000-4000-8000-000000000001", "5b10a2844c20165700ede21g"];
  const warnings = checkExecutionPolicies({
    execution: { enabled: true, dryRun: false },
    followUp: { enabled: true, allowedReviewers: reviewers },
    interaction: { enabled: true, allowedResponders: [...reviewers, "U012ABCDEF"] }
  }).map(({ detail }) => detail);
  assert.ok(warnings.some((detail) => /allowedReviewers contains 2 value\(s\) that are no account id/.test(detail)), warnings.join("\n"));
  assert.ok(warnings.some((detail) => /allowedResponders contains 1 value\(s\).*nobody is recognized by name/.test(detail)), warnings.join("\n"));
});
