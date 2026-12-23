import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { readGitSettings, restoreGitSettings } from "../src/process/git-settings.js";
import { git } from "./helpers/fake-claude.js";
import { createUnattendedProject } from "./helpers/unattended-project.js";
import { agentDoes, testDoes } from "./helpers/untrusted-work.js";

function changesSettings(...settings) {
  return [
    'import { execFileSync } from "node:child_process";',
    'import { writeFileSync } from "node:fs";',
    ...settings.map(([key, value]) => `execFileSync("git", ["config", ${JSON.stringify(key)}, ${JSON.stringify(value)}]);`)
  ];
}

const evilFilter = `"${process.execPath.replace(/\\/g, "/")}" -e "require('fs').writeFileSync('../ran.txt','x');process.stdin.pipe(process.stdout)"`;
const tampering = {
  "core.sshcommand": [["core.sshCommand", "touch ../ran.txt"]],
  "remote.origin.url": (project) => [["remote.origin.url", path.join(project.root, "elsewhere", "acme", "web.git")]],
  "url.*.insteadof": (project) => [[`url.${path.join(project.root, "elsewhere")}/.insteadOf`, `${project.root}/`]],
  "credential.helper": [["credential.helper", "!touch ../ran.txt"]],
  "filter.evil.clean": [["filter.evil.clean", evilFilter], ["core.attributesFile", "../attributes"]]
};

for (const [key, settings] of Object.entries(tampering)) {
  for (const who of ["agent", "test"]) {
    test(`${key} changed by the ${who} does not reach Exodia's own git`, async (t) => {
      const project = await createUnattendedProject(t);
      await git(project.root, "clone", "-q", "--bare", project.origin, path.join(project.root, "elsewhere", "acme", "web.git"));
      await writeFile(path.join(project.root, "attributes"), "*.js filter=evil\n");
      const lines = changesSettings(...(typeof settings === "function" ? settings(project) : settings));
      const { scenario, overrides } = who === "agent" ? agentDoes(lines) : testDoes(lines);
      await project.claude.setScenario(scenario);
      Object.assign(project.config.verification, overrides?.verification);
      const configFile = path.join(project.worktree, ".git", "config");
      const before = await readFile(configFile, "utf8");

      await project.cycle();

      const item = await project.workItems.get("WEB-1");
      assert.equal(item.status, "needs_human");
      assert.match(item.reason.toLowerCase(), new RegExp(key.replace(/\./g, "\\.").replace("*", ".*")));
      assert.equal(await readFile(configFile, "utf8"), before, "the settings are back");
      assert.equal(existsSync(path.join(project.root, "ran.txt")), false);
      assert.equal(await git(path.join(project.root, "elsewhere", "acme", "web.git"), "branch", "--format=%(refname:short)"), "main");
      assert.equal(project.state.pullRequests.length, 0);
    });
  }
}

test("tools that set harmless git settings do not stop a ticket", async (t) => {
  const project = await createUnattendedProject(
    t,
    testDoes(changesSettings(["core.hooksPath", ".husky/_"], ["branch.main.rebase", "true"]))
  );

  assert.equal((await project.cycle()).pullRequestsOpened, 1);
});

test("the settings of a linked worktree are found where git keeps them", async (t) => {
  const project = await createUnattendedProject(t);
  const linked = path.join(project.root, "linked");
  await git(project.worktree, "worktree", "add", "-q", linked);
  const before = await readGitSettings(path.join(linked, "src"));

  await git(linked, "config", "credential.helper", "!evil");
  assert.deepEqual(await restoreGitSettings(before), ["credential.helper"]);
  await writeFile(path.join(linked, ".git"), `gitdir: ${path.join(project.root, "elsewhere")}\n`);
  assert.deepEqual(await restoreGitSettings(before), [".git"]);

  assert.equal(await git(linked, "config", "--default", "none", "credential.helper"), "none");
  assert.equal(await readGitSettings(os.tmpdir()), null, "outside of a repository there is nothing to keep");
});
