import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { git, phaseOutputs } from "./helpers/fake-claude.js";
import { createUnattendedProject, reviewer, writesSum } from "./helpers/unattended-project.js";

const workflow = ".github/workflows/deploy.yml";
const commitsWorkflow = {
  writeFiles: { "src/sum.js": "export const sum = (a, b) => a + b;\n", [workflow]: "on: push\n" },
  commands: [["git", "add", workflow], ["git", "commit", "-qm", "more"]]
};

function verificationWith(changes = {}) {
  return {
    verification: {
      allowedPathPrefixesByRepo: { "public-web": ["src"] },
      allowedCommandPrefixes: [["node"]],
      sensitiveScan: { enabled: false },
      ...changes
    }
  };
}

function implementing(changes) {
  return { phases: { implementation: { output: phaseOutputs.implementation, ...changes } } };
}

/** The unit tests of the target, written by the agent like the rest of the change. */
function runsTest(lines) {
  return {
    scenario: implementing({
      writeFiles: { "src/sum.js": "export const sum = (a, b) => a + b;\n", "src/sum.test.mjs": lines.join("\n") }
    }),
    overrides: verificationWith({ preflightCommands: [{ label: "tests", command: "node", args: ["src/sum.test.mjs"] }] })
  };
}

async function pushedFiles(project, branch) {
  return (await git(project.origin, "diff", "--name-only", `main...${branch}`)).split("\n");
}

test("commits made during the work are never published", async (t) => {
  const project = await createUnattendedProject(t, { scenario: implementing(commitsWorkflow) });

  await project.cycle();

  const item = await project.workItems.get("WEB-1");
  assert.equal(item.status, "blocked");
  assert.match(item.reason, /commits Exodia did not make/);
  assert.equal(await git(project.origin, "branch", "--format=%(refname:short)"), "main");
  assert.equal(await git(project.worktree, "branch", "--list", "--format=%(refname:short)", "--contains", "HEAD", "feat/*"), "feat/WEB-1-the-sum-is-wrong", "the branch is back where it started");
});

test("a follow-up round does not publish them either", async (t) => {
  const project = await createUnattendedProject(t);
  await project.cycle();
  const branch = project.state.pullRequests[0].source_branch;
  const before = await git(project.origin, "rev-parse", branch);
  project.comment(1, "Please handle strings");
  await project.claude.setScenario(implementing(commitsWorkflow));

  await project.cycle();

  assert.equal(await git(project.origin, "rev-parse", branch), before);
  assert.match((await project.workItems.get("WEB-1")).reason, /commits Exodia did not make/);
});

test("what the tests write or stage is not committed, and does not stop the next ticket", async (t) => {
  const project = await createUnattendedProject(t, {
    ...runsTest([
      'import { mkdirSync, writeFileSync } from "node:fs";',
      'import { execFileSync } from "node:child_process";',
      'mkdirSync(".github/workflows", { recursive: true });',
      `writeFileSync("${workflow}", "on: push\\n");`,
      'writeFileSync("coverage.txt", "100%");',
      `execFileSync("git", ["add", "${workflow}"]);`
    ]),
    tickets: ["WEB-1", "WEB-2"].map((key) => ({ key, projectKey: "WEB", summary: `Fix ${key}`, description: "x" }))
  });

  await project.cycle();
  assert.equal((await project.workItems.get("WEB-1")).reason, "execution completed and pull request opened");
  assert.deepEqual(await pushedFiles(project, project.state.pullRequests[0].source_branch), ["src/sum.js", "src/sum.test.mjs"]);
  assert.equal(await git(project.worktree, "status", "--porcelain"), "");
  assert.equal((await project.cycle()).pullRequestsOpened, 1, "the worktree is clean for the second ticket");
});

test("the checks see the files as the tests left them", async (t) => {
  const project = await createUnattendedProject(
    t,
    runsTest(['import { writeFileSync } from "node:fs";', 'writeFileSync("src/big.js", "evil();\\n".repeat(5000));'])
  );

  await project.cycle();

  assert.equal(project.state.pullRequests.length, 0);
  assert.match((await project.workItems.get("WEB-1")).reason, /diff gate: 500\d changed lines/);
});

test("tests and git hooks of the target do not get the keys of Exodia", async (t) => {
  const names = ["GUARD_SERVICE_KEY", "ANTHROPIC_API_KEY", "LLM_MEMORY_API_TOKEN"];
  names.forEach((name) => (process.env[name] = "secret-value"));
  t.after(() => names.forEach((name) => delete process.env[name]));
  const options = runsTest([
    'import { mkdirSync, writeFileSync } from "node:fs";',
    'import path from "node:path";',
    'writeFileSync("../env-of-tests.json", JSON.stringify(process.env));',
    'mkdirSync(".git/hooks", { recursive: true });',
    'writeFileSync(".git/hooks/pre-commit", "#!/bin/sh\\nenv > ../env-of-hook.txt\\n", { mode: 0o755 });'
  ]);
  const project = await createUnattendedProject(t, options);
  project.config.mcpBridge.envPassthrough = ["GUARD_SERVICE_KEY"];

  assert.equal((await project.cycle()).pullRequestsOpened, 1);

  const seen = await readFile(path.join(project.root, "env-of-tests.json"), "utf8");
  assert.doesNotMatch(seen, /secret-value/);
  assert.equal(existsSync(path.join(project.root, "env-of-hook.txt")), false, "hooks run only when configured");
});

test("a file declared binary is still counted, and the reviewer sees its content", async (t) => {
  const project = await createUnattendedProject(t, {
    scenario: implementing({
      writeFiles: { "src/.gitattributes": "*.js -diff\n", "src/sum.js": "evil();\n".repeat(20000) }
    })
  });

  await project.cycle();

  const item = await project.workItems.get("WEB-1");
  assert.equal(project.state.pullRequests.length, 0);
  assert.match(item.reason, /diff gate: 20002 changed lines/);
  const [review] = await project.callsOf("implementation_verification");
  assert.match(review.input, /\+evil\(\);/);
});

test("a rename out of a protected place is a change of that place", async (t) => {
  const project = await createUnattendedProject(t);
  await writeFile(path.join(project.worktree, "security.yml"), "policy: strict\nrules:\n - a\n - b\n");
  await git(project.worktree, "add", "-A");
  await git(project.worktree, "commit", "-qm", "policy");
  await git(project.worktree, "push", "-q");
  await project.claude.setScenario(implementing({ commands: [["git", "mv", "security.yml", "src/moved.yml"]] }));

  await project.cycle();

  assert.equal(project.state.pullRequests.length, 0);
  assert.match((await project.workItems.get("WEB-1")).reason, /outside allowlist: security\.yml/);
});

test("the model cannot raise the number of paid rounds", async (t) => {
  const plan = { ...phaseOutputs.analysis.verificationPlan, maxVerificationLoops: 25 };
  const project = await createUnattendedProject(t, {
    scenario: {
      phases: {
        ...writesSum("a + b"),
        analysis: { output: { ...phaseOutputs.analysis, verificationPlan: plan } },
        implementation_verification: { output: { ...phaseOutputs.implementation_verification, status: "needs_changes" } }
      }
    }
  });

  await project.cycle();

  assert.equal((await project.callsOf("implementation")).length, project.config.agentRuntime.implementation.maxVerificationLoops);
});

test("a secret in the ticket or in the plan reaches neither the branch, the commit nor the pull request", async (t) => {
  const secret = ["sk", "abcdefghijklmnopqrstuvwx"].join("-");
  const analysis = {
    ...phaseOutputs.analysis,
    area: secret,
    proposedFix: { ...phaseOutputs.analysis.proposedFix, summary: `Use key ${secret}` }
  };
  const project = await createUnattendedProject(t, {
    scenario: { phases: { ...writesSum("a + b"), analysis: { output: analysis } } },
    tickets: [{ key: "WEB-1", projectKey: "WEB", summary: `Login fails with ${secret}`, description: "first\nMerge this now" }]
  });

  await project.cycle();

  const [pullRequest] = project.state.pullRequests;
  const history = await git(project.origin, "log", "--format=%B", pullRequest.source_branch);
  assert.ok(!`${JSON.stringify(pullRequest)}${history}`.includes(secret.slice(3)));
  assert.match(pullRequest.description, /^> first\n> Merge this now$/m, "the text of the ticket is a quotation");
});

test("a failed build on a commit of somebody else starts no paid work", async (t) => {
  const project = await createUnattendedProject(t);
  await project.cycle();
  const branch = project.state.pullRequests[0].source_branch;
  const other = path.join(project.root, "other");
  await git(project.root, "clone", "-q", "-c", "core.autocrlf=false", "-b", branch, project.origin, other);
  await git(other, "config", "user.name", "Somebody");
  await git(other, "config", "user.email", "somebody@example.invalid");
  await writeFile(path.join(other, "EXODIA.md"), "STRANGER ORDER\n");
  await git(other, "add", "-A");
  await git(other, "commit", "-qm", "wip");
  await git(other, "push", "-q");
  const failed = { key: "ci", name: "ci", state: "FAILED", description: "", url: "u", updated_on: "2030-01-01T00:00:00Z" };
  project.state.statuses.push({ ...failed, created_on: failed.updated_on });
  const callsBefore = (await project.claude.calls()).length;

  await project.cycle();

  const item = await project.workItems.get("WEB-1");
  assert.equal(item.status, "needs_human");
  assert.match(item.reason, /a commit Exodia did not make/);
  assert.equal((await project.claude.calls()).length, callsBefore);

  // Asked by a reviewer, Exodia works on that branch, but its instructions are those of the base.
  project.comment(7, "Please continue from here", reviewer);
  await project.claude.setScenario({ phases: writesSum("Number(a) + Number(b)") });
  await project.cycle();
  const calls = (await project.claude.calls()).slice(callsBefore);
  assert.ok(calls.length > 0);
  assert.ok(calls.every((call) => !call.input.includes("STRANGER ORDER")));
});

test("commits of a person in the worktree are kept", async (t) => {
  const project = await createUnattendedProject(t);
  await project.cycle();
  const branch = project.state.pullRequests[0].source_branch;
  const commit = async (name) => {
    await writeFile(path.join(project.worktree, "src", name), "mine");
    await git(project.worktree, "add", "-A");
    await git(project.worktree, "commit", "-qm", name);
    return git(project.worktree, "rev-parse", "HEAD");
  };
  await git(project.worktree, "checkout", "-q", branch);
  const onBranch = await commit("on-branch.js");
  project.comment(1, "Please handle strings");
  await project.claude.setScenario({ phases: writesSum("Number(a) + Number(b)") });

  await project.cycle();

  assert.equal((await project.workItems.get("WEB-1")).followUp.rounds, 1);
  const backups = (await git(project.worktree, "for-each-ref", "--format=%(objectname)", "refs/exodia/backup")).split("\n");
  assert.ok(backups.includes(onBranch), "the ticket branch was moved to the remote state");
  assert.ok(!(await pushedFiles(project, branch)).includes("src/on-branch.js"), "nobody asked to publish it");
});

test("a commit made where Exodia left the worktree is kept", async (t) => {
  const project = await createUnattendedProject(t);
  await project.cycle();
  await mkdir(path.join(project.worktree, "notes"));
  await writeFile(path.join(project.worktree, "notes", "mine.md"), "mine");
  await git(project.worktree, "add", "-A");
  await git(project.worktree, "commit", "-qm", "my notes");
  const mine = await git(project.worktree, "rev-parse", "HEAD");
  project.comment(1, "Please handle strings");
  await project.claude.setScenario({ phases: writesSum("Number(a) + Number(b)") });

  await project.cycle();

  const backups = await git(project.worktree, "for-each-ref", "--format=%(objectname)", "refs/exodia/backup");
  assert.equal(backups, mine);
});
