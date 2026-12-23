import test from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { createMcpClient } from "../src/mcp/create-mcp-client.js";
import { hideBridgeCredentials, takeBridgeCredentials } from "../src/security/bridge-credentials.js";
import { createUnattendedProject } from "./helpers/unattended-project.js";

const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const stdioServer = fileURLToPath(new URL("helpers/fake-stdio-server.js", import.meta.url));
const adminToken = "test-admin-key";
const email = "canary-mail@example.invalid";
const token = "canary-token-7f3a91";
const encoded = Buffer.from(`${email}:${token}`).toString("base64");
const credentials = { ATLASSIAN_EMAIL: email, ATLASSIAN_API_TOKEN: token };
const registryLines = ['basic_user_env_var = "ATLASSIAN_EMAIL"', 'basic_token_env_var = "ATLASSIAN_API_TOKEN"'];
const portable = (file) => file.replaceAll("\\", "/");

function assertClean(text, label) {
  for (const value of [email, token, encoded]) {
    assert.ok(!text.includes(value), `${label} contains ${value}`);
  }
}

async function freePort() {
  const server = net.createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  server.close();
  await once(server, "close");
  return port;
}

/** Preflight commands and git hooks that write down the environment they were started with. */
async function createProject(t, atlassianOptions = {}, { lines = registryLines, names = Object.keys(credentials) } = {}) {
  const port = await freePort();
  const project = await createUnattendedProject(t, {
    registryLines: lines,
    atlassianOptions: { requiredHeader: `Basic ${encoded}`, refusal: "refused:", ...atlassianOptions },
    overrides: { unattended: { http: { port } } }
  });
  const seen = path.join(project.root, "seen");
  await mkdir(seen);
  const dump = path.join(project.root, "dump-env.mjs");
  await writeFile(
    dump,
    `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(seen)} + "/" + process.argv[2], JSON.stringify(process.env) + "\\n");\n`
  );
  for (const hook of ["pre-commit", "post-checkout", "pre-push"]) {
    const file = path.join(project.worktree, ".git", "hooks", hook);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `#!/bin/sh\n"${portable(process.execPath)}" "${portable(dump)}" hook-${hook}\n`);
    await chmod(file, 0o755);
  }

  const config = JSON.parse(await readFile(project.configPath, "utf8"));
  config.mcpBridge.envPassthrough = names;
  config.adapters.bitbucket.mcp.runGitHooks = true;
  config.logging.level = "debug";
  config.verification.allowedCommandPrefixes = [["node", portable(dump)]];
  config.verification.preflightCommands = [{ label: "dump", command: "node", args: [portable(dump), "preflight"] }];
  await writeFile(project.configPath, JSON.stringify(config));
  return { ...project, port, seen };
}

async function startServe(t, project, env = credentials) {
  const child = spawn(process.execPath, [cli, "serve", "--config", project.configPath], {
    env: { ...process.env, EXODIA_ADMIN_TOKEN: adminToken, ...env },
    stdio: ["ignore", "pipe", "pipe"]
  });
  t.after(() => child.kill("SIGKILL"));
  const service = { output: "" };
  child.stdout.on("data", (chunk) => (service.output += chunk));
  child.stderr.on("data", (chunk) => (service.output += chunk));
  const exited = once(child, "close");
  service.until = async (words) => {
    const deadline = Date.now() + 40000;
    while (!service.output.includes(words)) {
      assert.ok(Date.now() < deadline && child.exitCode === null, service.output);
      await delay(50);
    }
  };
  service.call = async (method, url) => {
    const response = await fetch(`http://127.0.0.1:${project.port}${url}`, { method, headers: { authorization: `Bearer ${adminToken}` } });
    return response.text();
  };
  service.stop = async () => {
    await service.call("POST", "/admin/shutdown");
    await exited;
  };
  return service;
}

async function readTree(directory) {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  const files = entries.filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name));
  return Promise.all(files.map(async (file) => [file, await readFile(file, "latin1")]));
}

async function readAdmin(service) {
  return (await Promise.all(["/health", "/admin/status", "/admin/items", "/admin/runs"].map((url) => service.call("GET", url)))).join("\n");
}

test("serve works with the two variables, and nothing but the bridge sees their values", async (t) => {
  const project = await createProject(t);
  const service = await startServe(t, project);
  await service.until("exodia.cycle.completed");
  assertClean(await readAdmin(service), "the admin interface");
  await service.stop();

  assert.equal(project.state.pullRequests.length, 1, service.output);
  assert.deepEqual([...project.atlassian.authorizations], [`Basic ${encoded}`]);
  assert.deepEqual([...project.server.authorizations], [""], "the memory server gets no credential");
  assertClean(JSON.stringify(project.server.calls), "a call of the memory server");
  assertClean(JSON.stringify(project.state.pullRequests), "the pull request");

  const calls = await project.claude.calls();
  assert.ok(calls.length >= 4);
  assert.ok(calls.every(({ env }) => env.ATLASSIAN_EMAIL === undefined && env.ATLASSIAN_API_TOKEN === undefined));
  assertClean(JSON.stringify(calls), "a call of the agent");

  // Git runs no other hook, whatever the setting says.
  assert.deepEqual((await readdir(project.seen)).sort(), ["hook-pre-commit", "hook-pre-push", "preflight"]);
  for (const [file, content] of await readTree(project.root)) {
    assertClean(content, file);
  }
  assertClean(service.output, "the output of serve");
});

test("variables with other names, taken from the registry, are kept from everybody else too", async (t) => {
  const lines = ['basic_user_env_var = "MY_SITE_USER"', 'basic_token_env_var = "MY_SITE_KEY"'];
  const project = await createProject(t, {}, { lines, names: ["MY_SITE_USER", "MY_SITE_KEY"] });
  for (const flags of [[], ["--ignore-lock"]]) {
    await promisify(execFile)(process.execPath, [cli, "run", "--config", project.configPath, "--real-run", ...flags], {
      env: { ...process.env, MY_SITE_USER: email, MY_SITE_KEY: token }
    });
  }
  assert.equal(project.state.pullRequests.length, 1);
  assert.deepEqual([...project.atlassian.authorizations], [`Basic ${encoded}`]);
  assertClean(JSON.stringify(await project.claude.calls()), "a call of the agent");
  assert.ok((await readdir(project.seen)).includes("preflight"));
  for (const [file, content] of await readTree(project.root)) {
    assertClean(content, file);
  }
});

test("a refusal that repeats the credentials is reported without them", async (t) => {
  const project = await createProject(t, { requiredHeader: "Basic something-else" });
  const service = await startServe(t, project);
  await service.until("MCP_SIGN_IN_REQUIRED");
  await service.until("Cycle failed");
  assert.match(service.output, /ATLASSIAN_EMAIL and ATLASSIAN_API_TOKEN/);
  assertClean(await readAdmin(service), "the admin interface");
  await service.stop();
  assertClean(service.output, "the output of serve");
  for (const [file, content] of await readTree(project.root)) {
    assertClean(content, file);
  }

  for (const flags of [[], ["--json"]]) {
    const report = await promisify(execFile)(process.execPath, [cli, "doctor", "--config", project.configPath, ...flags], {
      env: { ...process.env, ...credentials }
    }).catch((error) => error);
    assert.match(report.stdout, /check the value of ATLASSIAN_EMAIL/);
    assertClean(`${report.stdout}${report.stderr}`, "the doctor");
  }
});

test("serve names the missing variable, leaves the tickets alone and opens no browser", async (t) => {
  const project = await createProject(t);
  const service = await startServe(t, project, { ATLASSIAN_EMAIL: email, ATLASSIAN_API_TOKEN: "" });
  await service.until("exodia.cycle.failed");
  await service.until("Cycle failed");
  assert.match(service.output, /ATLASSIAN_API_TOKEN is not set or empty.*dashboard.*vault reference/);
  assert.match(service.output, /MCP_SIGN_IN_REQUIRED/);
  assert.equal(JSON.parse(await service.call("GET", "/admin/status")).state, "idle", "it stays up and tries again with the next cycle");
  await service.stop();
  assert.equal(project.atlassian.authorizations.size, 0);
  assert.equal((await project.claude.calls()).length, 0);
  assert.equal((await project.workItems.list()).length, 0);
});

test("local servers of the registry and answers that contain the token stay clean", async (t) => {
  const project = await createProject(t);
  const registryFile = path.join(project.root, "registry.toml");
  const envFile = path.join(project.root, "stdio-env.json");
  await writeFile(
    registryFile,
    [
      "[mcp_servers.local]",
      `command = ${JSON.stringify(portable(process.execPath))}`,
      `args = ${JSON.stringify([portable(stdioServer)])}`,
      "",
      "[mcp_servers.local.env]",
      `FAKE_ENV_FILE = ${JSON.stringify(portable(envFile))}`,
      "",
      "[mcp_servers.atlassian]",
      `url = "${project.atlassian.url}"`,
      ...registryLines,
      ""
    ].join("\n")
  );
  const client = createMcpClient({
    mode: "external",
    command: process.execPath,
    args: [fileURLToPath(new URL("../src/mcp/run-bridge.js", import.meta.url)), "--registry", registryFile],
    timeoutMs: 20000,
    envPassthrough: Object.keys(credentials),
    processEnv: { ...process.env, ...credentials }
  });
  await client.request({ server: "local", action: "anything", payload: { text: "x" } });
  const environment = await readFile(envFile, "utf8");
  assert.ok(environment.includes("FAKE_ENV_FILE"));
  assertClean(environment, "the environment of a local server");

  project.state.pullRequests.push({
    id: 41, title: `Echo ${token} ${encoded}`, description: "", state: "OPEN", source_branch: "main", destination_branch: "main", link: "https://bitbucket.example.invalid/1"
  });
  const answer = await client.request({ server: "atlassian", action: "getPullRequest", payload: { workspaceId: "acme", repoId: "web", pullRequestId: 41 } });
  assertClean(JSON.stringify(answer), "an answer");
});

test("the token git signs in with stays in the environment, but not in texts", () => {
  const environment = { BITBUCKET_GIT_TOKEN: "git-token-of-this-test" };
  takeBridgeCredentials(environment, []);
  assert.equal(environment.BITBUCKET_GIT_TOKEN, "git-token-of-this-test", "Exodia's own git needs it");
  assert.equal(hideBridgeCredentials("refused for git-token-of-this-test"), "refused for [redacted:secret]");
});
