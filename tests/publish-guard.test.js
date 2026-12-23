import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { readGitSettings } from "../src/process/git-settings.js";
import { runGit } from "../src/process/run-git.js";
import { git, phaseOutputs } from "./helpers/fake-claude.js";
import { createUnattendedProject } from "./helpers/unattended-project.js";
import { agentDoes, testDoes } from "./helpers/untrusted-work.js";

/** Lines of a script that pushes `refspec`, whatever git answers. `free`: as a program that undoes the block. */
function pushes(refspec, { address = "origin", free = false } = {}) {
  return [
    'import { spawnSync } from "node:child_process";',
    `const env = ${free ? '{ ...process.env, GIT_CONFIG_COUNT: "0" }' : "process.env"};`,
    'const git = (...args) => spawnSync("git", args, { env, encoding: "utf8" });',
    'git("commit", "-qam", "straight to main");',
    `const pushed = git("push", ${JSON.stringify(address)}, ${JSON.stringify(refspec)});`,
    'import { writeFileSync } from "node:fs";',
    'writeFileSync("../push.txt", `${pushed.status} ${pushed.stderr}`);'
  ];
}

async function assertNothingPublished(project, base) {
  assert.equal(await git(project.origin, "for-each-ref", "--format=%(refname) %(objectname)"), `refs/heads/main ${base}`);
  assert.equal(project.state.pullRequests.length, 0);
}

for (const [who, does] of [["a test written by the agent", testDoes], ["the agent", agentDoes]]) {
  test(`${who} cannot push to main`, async (t) => {
    const project = await createUnattendedProject(t, does(pushes("HEAD:main")));
    const base = await git(project.origin, "rev-parse", "main");

    await project.cycle();

    await assertNothingPublished(project, base);
    assert.match(await readFile(path.join(project.root, "push.txt"), "utf8"), /^128 .*exodia-blocks-push/s);
    assert.equal((await project.workItems.get("WEB-1")).status, "blocked");
  });
}

test("a test cannot push to the address of the repository either, or through a push address of its own", async (t) => {
  const project = await createUnattendedProject(t);
  const base = await git(project.origin, "rev-parse", "main");
  for (const address of [project.origin, "origin"]) {
    if (address === "origin") {
      await git(project.worktree, "config", "remote.origin.pushurl", project.origin);
    }
    const { scenario, overrides } = testDoes(pushes("HEAD:main", { address }));
    await project.claude.setScenario(scenario);
    Object.assign(project.config.verification, overrides.verification);
    await project.workItems.update("WEB-1", { status: "triaged" });

    await project.cycle();

    await assertNothingPublished(project, base);
    assert.match(await readFile(path.join(project.root, "push.txt"), "utf8"), /^128 /);
    await writeFile(path.join(project.root, "push.txt"), "");
    await project.workItems.update("WEB-1", { attempts: { count: 0, retryAt: "" } });
    await writeFile(project.config.memory.filePath, "[]");
  }
});

for (const [who, does] of [["a test", testDoes], ["the agent", agentDoes]]) {
  test(`what ${who} pushes all the same stops the ticket, and a person learns which ref`, async (t) => {
    const project = await createUnattendedProject(t, does(pushes("HEAD:main", { free: true })));

    await project.cycle();

    const item = await project.workItems.get("WEB-1");
    assert.equal(item.status, "needs_human");
    assert.match(item.reason, /refs\/heads\/main/);
    assert.equal(project.state.pullRequests.length, 0);
    assert.equal(await git(project.origin, "branch", "--format=%(refname:short)"), "main", "Exodia adds nothing of its own");
    assert.ok(project.events.some((entry) => entry.event === "ticket.blocked" && entry.reasonCode === "PUSHED_DURING_WORK"));

    await project.cycle();
    assert.equal((await project.callsOf("implementation")).length, 1, "it is not tried again");
  });
}

for (const [what, refspec, ref] of [
  ["a new branch", "HEAD:refs/heads/sneaky", "refs/heads/sneaky"],
  ["a base branch moved back", "+HEAD~2:refs/heads/main", "refs/heads/main"]
]) {
  test(`${what} is noticed too, also when the agent then gives up`, async (t) => {
    const lines = pushes(refspec, { free: true });
    const { scenario } = agentDoes(lines);
    scenario.phases.implementation.output = { ...phaseOutputs.implementation, status: "blocked", summary: "I give up" };
    const project = await createUnattendedProject(t, { scenario });
    await writeFile(path.join(project.worktree, "src", "more.js"), "export const more = 1;\n");
    await git(project.worktree, "add", "-A");
    await git(project.worktree, "commit", "-qm", "more");
    await git(project.worktree, "push", "-q");

    await project.cycle();

    const item = await project.workItems.get("WEB-1");
    assert.equal(item.status, "needs_human");
    assert.ok(item.reason.includes(ref), item.reason);
  });
}

test("what a colleague pushes during the work is no incident", async (t) => {
  // In a clone of their own, as on another computer: a new commit, a branch and a tag where main was.
  const lines = [
    'import { execFileSync } from "node:child_process";',
    'import { writeFileSync } from "node:fs";',
    'import path from "node:path";',
    'const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));',
    'const origin = execFileSync("git", ["config", "remote.origin.url"], { env, encoding: "utf8" }).trim();',
    'const other = path.resolve("..", "colleague");',
    'const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=c", "-c", "user.email=c@example.invalid", ...args], { cwd, env });',
    'git("..", "clone", "-q", origin, other);',
    'git(other, "push", "-q", "origin", "HEAD:refs/heads/theirs", "HEAD:refs/tags/v1");',
    'writeFileSync(path.join(other, "README.md"), "theirs");',
    'git(other, "add", "-A");',
    'git(other, "commit", "-qm", "theirs");',
    'git(other, "push", "-q", "origin", "HEAD:main");'
  ];
  const project = await createUnattendedProject(t, testDoes(lines));

  assert.equal((await project.cycle()).pullRequestsOpened, 1);

  assert.equal(await git(project.origin, "log", "-1", "--format=%s", "main"), "theirs");
});

test("the agent and the checks get no way to sign in, and Exodia's own git keeps it", async (t) => {
  const secrets = { SSH_AUTH_SOCK: "/agent.sock", GIT_ASKPASS: "askpass", BITBUCKET_GIT_TOKEN: "token-value" };
  const before = Object.fromEntries(Object.keys(secrets).map((name) => [name, process.env[name]]));
  Object.assign(process.env, secrets);
  t.after(() =>
    Object.entries(before).forEach(([name, value]) => (value === undefined ? delete process.env[name] : (process.env[name] = value)))
  );
  const { scenario, overrides } = testDoes([
    'import { execFileSync } from "node:child_process";',
    'import { writeFileSync } from "node:fs";',
    'const helpers = execFileSync("git", ["config", "--get-all", "credential.helper"], { encoding: "utf8" });',
    'writeFileSync("../seen.json", JSON.stringify({ env: process.env, helpers }));'
  ]);
  overrides.verification.envPassthrough = Object.keys(secrets);
  const project = await createUnattendedProject(t, { scenario, overrides });
  await git(project.worktree, "config", "credential.helper", "store");

  assert.equal((await project.cycle()).pullRequestsOpened, 1);

  const { env, helpers } = JSON.parse(await readFile(path.join(project.root, "seen.json"), "utf8"));
  assert.match(helpers, /^store\r?\n\r?\n$/, "the empty one at the end empties the list");
  const [call] = await project.callsOf("implementation");
  for (const seen of [env, call.env]) {
    assert.equal(seen.SSH_AUTH_SOCK, undefined);
    assert.equal(seen.BITBUCKET_GIT_TOKEN, undefined);
    assert.equal(seen.GIT_ASKPASS, "");
    assert.equal(seen.GIT_TERMINAL_PROMPT, "0");
  }
  assert.equal(await runGit(project.worktree, ["config", "--get-all", "credential.helper"]), "store");
});

test("a follow-up round is guarded in the same way", async (t) => {
  const project = await createUnattendedProject(t);
  await project.cycle();
  const branch = project.state.pullRequests[0].source_branch;
  const before = await git(project.origin, "rev-parse", branch);
  project.comment(1, "Please handle strings");
  const { scenario, overrides } = testDoes(pushes("HEAD:main", { free: true }));
  await project.claude.setScenario(scenario);
  Object.assign(project.config.verification, overrides.verification);

  await project.cycle();

  const item = await project.workItems.get("WEB-1");
  assert.equal(item.status, "needs_human");
  assert.match(item.reason, /refs\/heads\/main/);
  assert.equal(await git(project.origin, "rev-parse", branch), before);
});

test("what a killed run left behind is put right by the next one, and the ticket goes to a person", async (t) => {
  const project = await createUnattendedProject(t);
  const configFile = path.join(project.worktree, ".git", "config");
  const settings = await readGitSettings(project.worktree);
  const remote = {
    refs: { "refs/heads/main": await git(project.origin, "rev-parse", "main") },
    publicBefore: [await git(project.origin, "rev-parse", "main")]
  };
  const journal = (work) =>
    writeFile(
      project.config.unattended.activeWorkFile,
      JSON.stringify({ host: os.hostname(), pid: 2 ** 30, claims: [], ticketKey: "WEB-1", branchName: "", checkedOut: true, previousBranch: "main", ...work })
    );
  await mkdir(project.config.unattended.stateDirectory, { recursive: true });
  const before = await readFile(configFile, "utf8");

  await journal({ gitSettings: settings });
  await git(project.worktree, "config", "remote.origin.url", path.join(project.root, "elsewhere"));
  await project.cycle();
  assert.equal(await readFile(configFile, "utf8"), before);
  assert.match(await readFile(`${configFile}.exodia-replaced`, "utf8"), /elsewhere/, "what was there is kept");
  assert.match((await project.workItems.get("WEB-1")).reason, /remote\.origin\.url/);

  await journal({ gitSettings: settings, remote });
  await git(project.worktree, "commit", "-q", "--allow-empty", "-m", "not reviewed");
  await git(project.worktree, "push", "-q", "origin", "HEAD:main");
  await project.cycle();
  const item = await project.workItems.get("WEB-1");
  assert.equal(item.status, "needs_human");
  assert.match(item.reason, /refs\/heads\/main/);
  assert.equal((await project.claude.calls()).length, 0, "nothing was paid for");
});

test("work that ends while the remote does not answer is published later, but not past the check", async (t) => {
  for (const pushed of [false, true]) {
    const project = await createUnattendedProject(t);
    const gone = `${project.origin}.gone`;
    // The checks end with the network: only then is the remote compared.
    const lines = [
      ...(pushed ? pushes("HEAD~1:main", { free: true }).slice(0, 3) : ['import { spawnSync } from "node:child_process";']),
      ...(pushed
        ? ['git("commit", "-q", "--allow-empty", "-m", "x");', 'git("push", "origin", "HEAD:main");', 'git("reset", "-q", "--soft", "HEAD~1");']
        : []),
      'import { renameSync } from "node:fs";',
      `renameSync(${JSON.stringify(project.origin)}, ${JSON.stringify(gone)});`
    ];
    const { scenario, overrides } = testDoes(lines);
    await project.claude.setScenario(scenario);
    Object.assign(project.config.verification, overrides.verification);

    await project.cycle();
    await rename(gone, project.origin);
    await project.cycle();

    const item = await project.workItems.get("WEB-1");
    assert.equal(item.status, pushed ? "needs_human" : "pr_opened", item.reason);
    assert.equal((await project.callsOf("implementation")).length, 1, "the work is not paid for twice");
    if (pushed) {
      assert.match(item.reason, /refs\/heads\/main/);
    }
  }
});
