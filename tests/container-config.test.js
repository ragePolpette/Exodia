import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { findConfigProblems, runsElsewhere } from "../deploy/container/check-config.js";
import { loadConfig } from "../src/config/load-config.js";

const deploy = path.resolve(import.meta.dirname, "..", "deploy", "container");
const exampleFile = path.join(deploy, "harness.config.example.json");
const isForwarded = (program) => ["npm", "npx", "dotnet"].includes(program);
const readExample = async () => JSON.parse(await readFile(exampleFile, "utf8"));

test("the example for the container is accepted by Exodia and by the container", async () => {
  assert.deepEqual(findConfigProblems(await readExample(), { isForwarded }), []);
  const config = await loadConfig(exampleFile);
  assert.equal(config.execution.dryRun, true);
});

test("a command that would run next to the credentials stops the start", async () => {
  const example = await readExample();
  const withVerification = (verification) =>
    findConfigProblems({ ...example, verification: { ...example.verification, ...verification } }, { isForwarded }).join("\n");

  assert.match(withVerification({ allowedCommandPrefixes: [["npm", "test"], ["node", "--test"]] }), /"node" would run in this container/);
  assert.match(withVerification({ allowedCommandPrefixes: undefined }), /must be written out/);
  assert.match(withVerification({ allowedCommandPrefixes: [[]] }), /would run in this container/);
  assert.match(withVerification({ preflightCommands: [{ command: "/bin/sh" }] }), /preflightCommands: "\/bin\/sh"/);
});

test("git hooks of the target, another worktree and a missing way out stop the start", async () => {
  const change = async (edit) => {
    const config = await readExample();
    edit(config);
    return findConfigProblems(config, { isForwarded }).join("\n");
  };
  assert.match(await change((config) => (config.adapters.bitbucket.mcp.runGitHooks = true)), /hooks/);
  assert.match(await change((config) => (config.execution.workspaceRoot = "/elsewhere")), /execution\.workspaceRoot/);
  assert.match(await change((config) => (config.mcpBridge.envPassthrough = ["HTTPS_PROXY"])), /NODE_USE_ENV_PROXY/);
  assert.match(await change((config) => (config.agentRuntime.providers["claude-code"].envPassthrough = [])), /HTTPS_PROXY/);
});

test("only a name that leads to the client counts as running elsewhere", { skip: process.platform === "win32" }, async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "exodia-names-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await symlink(path.join(deploy, "check.js"), path.join(directory, "npm"));
  await writeFile(path.join(directory, "node"), "");
  const env = { PATH: directory };

  assert.equal(runsElsewhere("npm", { env }), true);
  assert.equal(runsElsewhere(path.join(directory, "npm"), { env }), true);
  for (const program of ["node", "missing", "", undefined]) {
    assert.equal(runsElsewhere(program, { env }), false, `${program}`);
  }
});

// The proof script shows it in a running container; this keeps a later edit from losing it silently.
test("every service of the compose file has the same restrictions", async () => {
  const compose = await readFile(path.join(deploy, "compose.yaml"), "utf8");
  const locked = compose.slice(compose.indexOf("x-locked:"), compose.indexOf("\nservices:"));
  for (const line of ["read_only: true", "cap_drop: [ALL]", 'security_opt: ["no-new-privileges:true"]', "user:"]) {
    assert.ok(locked.includes(line), line);
  }
  const services = compose.slice(compose.indexOf("\nservices:"), compose.indexOf("\nnetworks:")).split(/\n {2}(?=[a-z]+:\n)/).slice(1);
  assert.deepEqual(services.map((service) => service.split(":")[0]), ["exodia", "checks", "proxy"]);
  for (const service of services) {
    for (const line of ["<<: *locked", "mem_limit:", "memswap_limit:", "pids_limit:", "cpus:"]) {
      assert.ok(service.includes(line), `${service.split(":")[0]}: ${line}`);
    }
    assert.doesNotMatch(service, /privileged|cap_add|docker\.sock|read_only: false|network_mode: host|\bports:/);
  }
  const checks = services[1];
  assert.match(checks, /network_mode: none/);
  assert.match(checks, /target: \/source, read_only: true/);
  assert.doesNotMatch(checks, /env_file|\/exodia/);
});
