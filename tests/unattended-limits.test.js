import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { JiraAdapter } from "../src/adapters/jira-adapter.js";
import { buildWorktreeKey } from "../src/memory/worktree-claim.js";
import { git, phaseOutputs } from "./helpers/fake-claude.js";
import { createUnattendedProject, reviewer, writesSum } from "./helpers/unattended-project.js";

const twoTickets = ["WEB-1", "WEB-2"].map((key) => ({ key, projectKey: "WEB", summary: `Fix ${key}`, description: "x" }));
const asksPeople = { enabled: true, destinations: ["ticket"], storeFile: "./data/interactions.json", allowedResponders: [reviewer] };

function apiError(status, result, costUsd = 0) {
  return { envelope: { is_error: true, subtype: "success", api_error_status: status, result, structured_output: null }, costUsd };
}

test("a ticket that exceeds the run budget waits, lets others go first and is given up in the end", async (t) => {
  const project = await createUnattendedProject(t, { tickets: twoTickets });
  project.config.agentRuntime.budget = { maxUsdPerRun: 1 };
  await project.claude.setScenario({ phases: { analysis: { output: phaseOutputs.analysis, costUsd: 0.6 } } });

  await project.cycle();
  const first = await project.workItems.get("WEB-1");
  assert.equal(first.status, "deferred_budget");
  assert.ok(Date.parse(first.attempts.retryAt) > Date.now());
  await project.cycle();
  assert.equal((await project.workItems.get("WEB-2")).status, "deferred_budget", "the other ticket had its turn");
  assert.equal((await project.cycle()).costUsd, 0, "both wait");

  for (let round = 0; round < 6; round += 1) {
    await project.elapse("WEB-1");
    await project.elapse("WEB-2");
    await project.cycle();
  }
  for (const key of ["WEB-1", "WEB-2"]) {
    const item = await project.workItems.get(key);
    assert.equal(item.status, "needs_human");
    assert.match(item.reason, /given up after 3 paid attempts/);
  }
  assert.ok((await project.cycles.read()).spentTotalUsd < 7.5);
});

test("a follow-up round that was paid for counts, also when the budget ends it", async (t) => {
  const project = await createUnattendedProject(t);
  await project.cycle();
  project.config.agentRuntime.budget = { maxUsdPerRun: 1 };
  project.comment(1, "Please rework");
  const phases = writesSum("b + a", { costUsd: 1.2 });
  await project.claude.setScenario({ phases });

  for (let round = 0; round < 5; round += 1) {
    await project.cycle();
  }

  const item = await project.workItems.get("WEB-1");
  const { maxRoundsPerPullRequest } = project.config.followUp;
  assert.deepEqual([item.followUp.state, item.followUp.rounds], ["needs_human", maxRoundsPerPullRequest]);
  assert.equal((await project.callsOf("implementation")).length, 1 + maxRoundsPerPullRequest);
});

test("a claimed worktree is noticed before anything is paid", async (t) => {
  const project = await createUnattendedProject(t);
  const key = buildWorktreeKey({ workspaceRoot: project.worktree, repoTarget: "public-web" });
  project.state.claims.set(key, "a-person");

  await project.cycle();
  await project.cycle();

  assert.equal((await project.claude.calls()).length, 0);
  assert.equal((await project.workItems.get("WEB-1")).status, "triaged");
  const blocked = project.events.filter(({ event }) => event === "ticket.blocked");
  assert.deepEqual(blocked.map(({ reasonCode }) => reasonCode), ["worktree_claimed"], "told once, then it waits");
  assert.equal(await project.state.claims.get(key), "a-person");
});

test("merged pull requests make room for new tickets, also with the follow-up switched off", async (t) => {
  const project = await createUnattendedProject(t, {
    tickets: twoTickets,
    overrides: { followUp: { enabled: false }, unattended: { maxOpenPullRequests: 1 } }
  });
  await project.cycle();
  assert.equal((await project.cycle()).reasonCode, "max_open_pull_requests");

  project.state.pullRequests[0].state = "MERGED";
  assert.equal((await project.cycle()).pullRequestsOpened, 1);
  assert.equal((await project.workItems.get("WEB-1")).status, "merged");
});

test("with the follow-up switched off, comments start no work", async (t) => {
  const project = await createUnattendedProject(t, { overrides: { followUp: { enabled: false } } });
  await project.cycle();
  project.comment(1, "Please rework");
  const callsBefore = (await project.claude.calls()).length;

  await project.cycle();

  assert.equal((await project.claude.calls()).length, callsBefore);
});

test("an approval question that was not delivered is asked again", async (t) => {
  const project = await createUnattendedProject(t, {
    overrides: {
      workflow: { enabled: true, stateFile: "./data/workflow.json", humanApprovalPolicy: "always" },
      interaction: asksPeople
    }
  });
  const post = t.mock.method(JiraAdapter.prototype, "postInteractionQuestion");
  post.mock.mockImplementationOnce(() => {
    throw new Error("503");
  });

  await project.cycle();
  assert.equal((await project.workItems.get("WEB-1")).status, "needs_human");
  assert.equal(project.events.find(({ event }) => event === "ticket.blocked").reasonCode, "approval_not_delivered");

  await project.elapse();
  await project.cycle();
  assert.equal(post.mock.callCount(), 2);
  assert.equal((await project.workItems.get("WEB-1")).status, "awaiting_response");
  assert.equal((await project.cycle()).intake, 0, "now it waits for the person");
});

test("a request the API refuses counts against the ticket, an outage does not", async (t) => {
  const project = await createUnattendedProject(t);
  await project.claude.setScenario({ phases: { implementation: apiError(400, "Prompt is too long", 0.5) } });
  await project.cycle();
  assert.equal((await project.workItems.get("WEB-1")).attempts.count, 1);

  await project.elapse();
  await project.claude.setScenario({ phases: { implementation: apiError(529, "Overloaded") } });
  await project.cycle();
  const { attempts } = await project.workItems.get("WEB-1");
  assert.deepEqual([attempts.count, attempts.postponed], [1, 1]);
});

test("a triage that could not reach the model is not finished", async (t) => {
  const project = await createUnattendedProject(t);
  const config = { ...project.config, mode: "triage-only" };
  await project.claude.setScenario({ phases: { analysis: apiError(401, "Not logged in") } });
  await project.cycle({ config });
  const item = await project.workItems.get("WEB-1");
  assert.deepEqual([item.status, item.attempts.count], ["failed", 0]);

  await project.elapse();
  await project.claude.setScenario({});
  await project.cycle({ config });
  assert.equal((await project.workItems.get("WEB-1")).status, "triaged");
  assert.equal((await project.callsOf("analysis")).length, 2);
});

test("new conditions give a ticket its attempts back once, not in every cycle", async (t) => {
  const [ticket] = twoTickets;
  const project = await createUnattendedProject(t, { tickets: [{ ...ticket, recheckConditions: ["answered"] }] });
  project.config.agentRuntime.fallbackToHeuristics = false;
  const record = {
    ticket_key: "WEB-1", project_key: "WEB", product_target: "public-app", repo_target: "public-web",
    status_decision: "blocked", last_outcome: "awaiting_input", recheck_conditions: []
  };
  await mkdir(path.dirname(project.config.memory.filePath), { recursive: true });
  await writeFile(project.config.memory.filePath, JSON.stringify([record]));
  await project.claude.setScenario({
    phases: { analysis: { envelope: { subtype: "error_max_turns", is_error: true, structured_output: null }, costUsd: 1 } }
  });

  assert.equal((await project.cycle()).status, "failed");
  assert.equal((await project.cycle()).costUsd, 0, "it has to wait like any other");
  for (let round = 0; round < 5; round += 1) {
    await project.elapse();
    await project.cycle();
  }
  assert.equal((await project.cycles.read()).spentTotalUsd, project.config.unattended.maxAttemptsPerTicket);

  project.config.mockTickets[0].recheckConditions.push("answered again");
  assert.equal((await project.cycle()).costUsd, 1);
});

test("a dry cycle writes no note and asks nobody, and the real one starts over", async (t) => {
  const project = await createUnattendedProject(t, { overrides: { interaction: asksPeople } });
  const post = t.mock.method(JiraAdapter.prototype, "postInteractionQuestion");
  const unsure = { ...phaseOutputs.analysis, status: "needs_human", questions: [{ question: "Which?", reason: "r", blocking: true }] };
  await project.claude.setScenario({ phases: { analysis: { output: unsure } } });
  const dry = { ...project.config, execution: { ...project.config.execution, trustLevel: "mcp-readonly" } };

  await project.cycle({ config: dry, dryRunOverride: true });
  assert.equal(post.mock.callCount(), 0);
  const written = ["memory.note", "memory.save", "memory.claim", "create_pull_request"];
  assert.deepEqual(project.server.calls.map(({ name }) => name).filter((name) => written.includes(name)), []);

  await project.claude.setScenario({ phases: writesSum("a + b") });
  assert.equal((await project.cycle()).pullRequestsOpened, 1);
});

test("a ticket planned with mock adapters is executed after the switch to real ones", async (t) => {
  const project = await createUnattendedProject(t);
  const mock = structuredClone(project.config);
  mock.adapters.bitbucket.kind = "mock";
  mock.execution.trustLevel = "mock";
  await project.cycle({ config: mock, dryRunOverride: true });
  assert.match((await project.ticketRecord()).pr_url, /^mock:/);

  assert.equal((await project.cycle()).pullRequestsOpened, 1);
  assert.match((await project.ticketRecord()).pr_url, /^https:/);
});

test("tests that run out of time are tried again", async (t) => {
  const project = await createUnattendedProject(t);
  const { verification } = project.config;
  verification.allowedCommandPrefixes = [["node"]];
  const [command, args] = ["node", ["-e", "setTimeout(() => {}, 9000)"]];
  verification.preflightCommands = [{ label: "tests", command, args, timeoutMs: 500 }];
  await project.cycle();
  const item = await project.workItems.get("WEB-1");
  assert.deepEqual([item.status, item.attempts.count], ["failed", 1]);

  verification.preflightCommands = [];
  await project.elapse();
  assert.equal((await project.cycle()).pullRequestsOpened, 1);
});

test("the analysis of a ticket reads the base branch as it is now, not the branch of the ticket before", async (t) => {
  const project = await createUnattendedProject(t, { tickets: twoTickets });
  await project.cycle();
  const seen = path.join(project.root, "seen.txt").replaceAll("\\", "/");
  const analysis = { output: phaseOutputs.analysis, commands: [["git", "log", "-1", "--format=%s", `--output=${seen}`]] };
  await project.claude.setScenario({ phases: { ...writesSum("a + b"), analysis } });
  const people = path.join(project.root, "people");
  await git(project.root, "clone", "-q", project.origin, people);
  await git(people, "commit", "-q", "--allow-empty", "-m", "Merged in the meantime");
  await git(people, "push", "-q", "origin", "HEAD:main");

  await project.cycle();

  assert.equal((await readFile(seen, "utf8")).trim(), "Merged in the meantime");
});
