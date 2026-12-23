import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

import { JiraAdapter } from "../src/adapters/jira-adapter.js";
import { McpJiraAdapter } from "../src/adapters/jira-mcp-adapter.js";
import { runHarness } from "../src/orchestration/run-harness.js";
import { StopNotices } from "../src/orchestration/stop-notices.js";
import { buildStopComment } from "../src/tickets/stop-comment.js";
import { git, phaseOutputs } from "./helpers/fake-claude.js";
import { createUnattendedProject, reviewerId, writesSum } from "./helpers/unattended-project.js";

/** Every comment that would be written on a ticket, as [ticketKey, text]. `fail` may refuse one. */
function collectComments(t, fail = () => null) {
  const comments = [];
  t.mock.method(JiraAdapter.prototype, "postStopComment", async (ticket, stop) => {
    const error = fail();
    if (error) {
      throw error;
    }
    comments.push([ticket.key, buildStopComment(stop)]);
    return { commentId: `${comments.length}` };
  });
  return comments;
}

const answers = (phase, output) => ({ phases: { ...writesSum("a + b"), [phase]: { output: { ...phaseOutputs[phase], ...output } } } });
const summary = "The unit tables belong to another team.";

test("an analysis that says blocked ends the work before anything is planned or written", async (t) => {
  const project = await createUnattendedProject(t, { scenario: answers("analysis", { status: "blocked", summary }) });
  const comments = collectComments(t);

  await project.cycle();
  await project.cycle();

  const item = await project.workItems.get("WEB-1");
  assert.equal(item.status, "blocked");
  assert.match(item.reason, /The unit tables belong to another team\./);
  assert.deepEqual((await project.claude.calls()).map(({ phase }) => phase), ["analysis"]);
  assert.equal(project.state.pullRequests.length, 0);
  assert.equal(await git(project.origin, "branch", "--format=%(refname:short)"), "main");
  assert.equal(comments.length, 1);
  assert.match(comments[0][1], /^\[Exodia\] Stopped.*\nReason: .*another team\.$/);
});

for (const [what, phase, output, status, reason] of [
  ["an analysis that is not feasible", "analysis", { feasibility: "not_feasible", summary }, "blocked", /another team/],
  [
    "an analysis with an open question",
    "analysis",
    { status: "needs_human", summary: "Unclear.", questions: [{ reason: "r", question: "Which rounding applies?", blocking: true }] },
    "needs_human",
    /Unclear\. Which rounding applies\?/
  ],
  ["an audit that blocks", "audit", { verdict: "blocked", summary }, "blocked", /another team/],
  ["an implementation that gives up", "implementation", { status: "blocked", summary }, "blocked", /another team/]
]) {
  test(`${what} is reported with its own words`, async (t) => {
    const project = await createUnattendedProject(t, { scenario: answers(phase, output) });
    const comments = collectComments(t);
    await project.cycle();
    const item = await project.workItems.get("WEB-1");
    assert.equal(item.status, status);
    assert.match(item.reason, reason);
    assert.equal(comments.length, 1);
    assert.match(comments[0][1], reason);
  });
}

test("a failed check is reported with the end of its output, where the reason is", async (t) => {
  const script = 'console.log("setup ".repeat(500)); console.log("AssertionError: 5 !== 6"); process.exit(1);';
  const project = await createUnattendedProject(t, {
    overrides: {
      verification: {
        allowedPathPrefixesByRepo: { "public-web": ["src"] },
        allowedCommandPrefixes: [["node"]],
        preflightCommands: [{ label: "tests", command: "node", args: ["-e", script] }]
      }
    }
  });
  const comments = collectComments(t);
  await project.cycle();
  const { reason } = await project.workItems.get("WEB-1");
  assert.match(reason, /preflight command failed \(tests\): .*AssertionError: 5 !== 6$/s);
  assert.match(comments[0][1], /AssertionError: 5 !== 6/);
});

test("nothing is written on a ticket in a dry run, or with the setting off", async (t) => {
  const scenario = answers("analysis", { status: "blocked", summary });
  for (const settle of [(config) => (config.execution.dryRun = true), (config) => (config.workflow.commentOnStop = false)]) {
    const project = await createUnattendedProject(t, { scenario });
    const comments = collectComments(t);
    settle(project.config);
    await project.cycle();
    assert.equal((await project.workItems.get("WEB-1")).status, "blocked");
    assert.deepEqual(comments, []);
    t.mock.restoreAll();
  }
});

test("a comment is tried again when it was refused, and not when it may have arrived", async (t) => {
  let failure = Object.assign(new Error("not now"), { code: "MCP_TOOL_ERROR", toolCode: "http_400" });
  const project = await createUnattendedProject(t, { scenario: answers("analysis", { status: "blocked", summary }) });
  const comments = collectComments(t, () => failure);
  await project.cycle();
  failure = Object.assign(new Error("no answer"), { code: "MCP_BRIDGE_TIMEOUT" });
  await project.cycle();
  failure = null;
  await project.cycle();
  assert.deepEqual(comments, []);
  assert.equal((await readFile(project.config.unattended.stopNoticesFile, "utf8")).includes('"pending": null'), true);

  const second = await createUnattendedProject(t, { scenario: answers("analysis", { status: "blocked", summary }) });
  failure = Object.assign(new Error("down"), { code: "MCP_SERVER_UNAVAILABLE" });
  await second.cycle();
  assert.deepEqual(comments, []);
  failure = null;
  await second.cycle();
  assert.equal(comments.length, 1);
});

test("the same reason is not written twice, another one is", async (t) => {
  const project = await createUnattendedProject(t);
  const comments = collectComments(t);
  const notices = new StopNotices({
    config: project.config,
    jiraAdapter: new JiraAdapter(),
    executionAgent: { resolvePolicy: async () => ({ mode: "real" }) },
    logger: { warn() {} }
  });
  const stop = (reason, extras = {}) => notices.report([{ ticketKey: "WEB-1", status: "needs_human", reason, ...extras }]);
  await stop("given up after 3 attempts at 1a2b3c4d");
  await stop("given up after 4 attempts at 99ffee11");
  await stop("the push was refused");
  await stop("given up after 3 attempts at 1a2b3c4d");
  await stop("in progress", { status: "running" });
  await stop("failed once", { status: "failed", attempts: { count: 1 } });
  assert.deepEqual(comments.map(([, text]) => text.split("\n")[1]), [
    "Reason: given up after 3 attempts at 1a2b3c4d",
    "Reason: the push was refused"
  ]);
  await stop("failed for good", { status: "failed", attempts: { count: 3 } });
  assert.equal(comments.length, 3);
});

test("a question on the ticket is enough: no second comment says that it stopped", async (t) => {
  const project = await createUnattendedProject(t, {
    scenario: answers("analysis", { status: "needs_human", questions: [{ reason: "r", question: "Which rounding?", blocking: true }] }),
    overrides: { interaction: { enabled: true, storeFile: "./data/interactions.json", allowedResponders: [reviewerId] } }
  });
  const comments = collectComments(t);
  await project.cycle();
  assert.equal((await project.workItems.get("WEB-1")).status, "awaiting_response");
  assert.deepEqual(comments, []);
});

test("a round of changes that stops is reported on the ticket too, with its pull request", async (t) => {
  const project = await createUnattendedProject(t);
  const comments = collectComments(t);
  await project.cycle();
  assert.deepEqual(comments, []);
  project.config.followUp.allowedReviewers = [reviewerId];
  await project.claude.setScenario(answers("implementation", { status: "needs_human", summary: "Both wishes exclude each other." }));
  project.comment(7, "please round up and also round down");
  await project.cycle();
  await project.cycle();
  assert.equal(comments.length, 1);
  assert.match(comments[0][1], /Both wishes exclude each other\.\nPull request: https:/);
});

test("a run that a person starts says it too", async (t) => {
  const project = await createUnattendedProject(t, { scenario: answers("analysis", { status: "blocked", summary }) });
  const comments = collectComments(t);
  await runHarness({ configPath: project.configPath });
  await runHarness({ configPath: project.configPath });
  assert.equal(comments.length, 1);
  assert.match(comments[0][1], /another team/);
});

test("the comment goes through the action that writes comments, short and on one line", async () => {
  const requests = [];
  const adapter = new McpJiraAdapter({
    server: "atlassian",
    cloudId: "c",
    client: { request: async (request) => requests.push(request) && { commentId: "5" } }
  });
  await adapter.postStopComment({ key: "WEB-1" }, { reason: `a\nb ${"x".repeat(900)}` });
  const [{ action, payload }] = requests;
  assert.equal(action, "addTicketComment");
  assert.equal(payload.ticketKey, "WEB-1");
  assert.ok(payload.body.length < 700);
  assert.match(payload.body, /\nReason: a b x+\.\.\.$/);
});
