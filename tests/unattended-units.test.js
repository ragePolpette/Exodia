import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { buildClaudeCodeArgs } from "../src/agent-runtime/claude-code-args.js";
import { classifyApiFailure, isRuntimeUnavailableCode } from "../src/agent-runtime/runtime-diagnostics.js";
import { normalizeFollowUpConfig, normalizeUnattendedConfig } from "../src/config/unattended-config.js";
import { buildChangeNames } from "../src/execution/change-names.js";
import { selectFeedback } from "../src/followup/pull-request-feedback.js";
import { nextAttempt } from "../src/orchestration/intake.js";
import { selectIntakeTickets } from "../src/orchestration/select-intake.js";
import { createFollowUpState, summarizeQueue, toPublicItems } from "../src/orchestration/work-item-store.js";
import { findProgramOnPath } from "../src/process/find-program.js";
import { CycleScheduler } from "../src/serve/cycle-scheduler.js";
import { createEventEmitter } from "../src/serve/event-stream.js";
import { resolveNodeToolCommand } from "../src/verification/resolve-node-tool.js";

test("the admin interface binds to loopback only", () => {
  assert.equal(normalizeUnattendedConfig({}).http.host, "127.0.0.1");
  assert.equal(normalizeUnattendedConfig({ http: { host: "localhost" } }).http.host, "127.0.0.1");
  for (const host of ["0.0.0.0", "::", "192.168.1.10", "example.com", ""]) {
    assert.throws(() => normalizeUnattendedConfig({ http: { host } }), /loopback/);
  }
  assert.throws(() => normalizeUnattendedConfig({ intervalMinutes: 0 }), /intervalMinutes/);
});

test("reviewers default to the allowed responders, and nobody means nobody", () => {
  assert.deepEqual(normalizeFollowUpConfig({}, { allowedResponders: ["Ann"] }).allowedReviewers, ["ann"]);
  assert.deepEqual(normalizeFollowUpConfig({ allowedReviewers: [] }, { allowedResponders: ["Ann"] }).allowedReviewers, []);
  const comments = [{ id: 1, author: "Ann", authorIds: ["712020:ANN", "{0000-ann}"], text: "Please change this" }];
  assert.equal(selectFeedback({ comments, followUp: createFollowUpState(), allowedReviewers: [] }).actionable, false);
  const isWork = (allowedReviewers) => selectFeedback({ comments, followUp: createFollowUpState(), allowedReviewers }).actionable;
  assert.equal(isWork(["712020:ann"]), true, "account id");
  assert.equal(isWork(["0000-ann"]), true, "uuid, with or without braces");
  assert.equal(isWork(["ann"]), false, "a display name authorizes nobody");
});

test("only the latest result of each build counts", () => {
  const status = (state, createdAt) => ({ key: "ci", state, url: `https://ci/${createdAt}`, createdAt });
  const select = (statuses, handledFailures = []) =>
    selectFeedback({ statuses, followUp: { ...createFollowUpState(), handledFailures } });
  const failed = status("FAILED", "2030-01-01T00:00:00Z");
  const fixed = status("SUCCESSFUL", "2030-01-02T00:00:00Z");
  assert.equal(select([fixed, failed]).actionable, false);
  const first = select([failed]);
  assert.equal(first.actionable, true);
  assert.equal(select([failed], first.failureSignatures).actionable, false);
});

const select = (tickets, options = {}) =>
  selectIntakeTickets({
    tickets, records: [], limit: 10, maxAttempts: 3, dryRun: false, executes: true, ...options
  }).map((ticket) => ticket.key);

test("intake skips what is settled, waiting for a person or has just failed", () => {
  const tickets = ["A", "B", "C", "D", "E", "F", "G"].map((key) => ({ key }));
  tickets[1].interactionState = { status: "awaiting_response" };
  const future = new Date(Date.now() + 60000).toISOString();
  const past = new Date(Date.now() - 60000).toISOString();
  const options = {
    records: [
      { ticket_key: "A", last_outcome: "merged" },
      { ticket_key: "G", last_outcome: "triaged", status_decision: "feasible" }
    ],
    workflowRecords: [{ ticketKey: "C", state: "awaiting_human_approval", approval: { status: "awaiting_response", interactionId: "q-1" } }],
    items: [
      { ticketKey: "D", attempts: { count: 1, retryAt: future } },
      { ticketKey: "E", attempts: { count: 3, retryAt: past } },
      { ticketKey: "F", attempts: { count: 2, retryAt: past } }
    ]
  };

  assert.deepEqual(select(tickets, options), ["G", "F"], "fewer failures first");
  assert.deepEqual(select(tickets, { ...options, limit: 1 }), ["G"]);
  assert.deepEqual(select(tickets, { ...options, executes: false }), ["F"], "triage is all there is to do");
  const [asked] = options.workflowRecords;
  const nobodyAsked = { ...asked, approval: { status: "awaiting_response" } };
  assert.ok(select(tickets, { ...options, workflowRecords: [nobodyAsked] }).includes("C"), "the question reached nobody");
  tickets[0].recheckConditions = ["new information"];
  assert.ok(select(tickets, options).includes("A"), "new conditions reopen a settled ticket");
});

test("retries wait longer and longer, and an outage does not count as a failure", () => {
  const minutes = ({ retryAt }) => Math.round(Date.parse(retryAt) / 60000);
  assert.deepEqual([1, 2, 3].map((count) => minutes(nextAttempt({ count: count - 1 }, "failed", 0))), [30, 60, 120]);
  assert.equal(minutes(nextAttempt({ count: 50 }, "failed", 0)), 1440);
  assert.equal(nextAttempt({ count: 1 }, "later", 0).count, 1);
  assert.deepEqual(nextAttempt({ count: 2 }, "", 0), { count: 0, retryAt: "" });
});

test("published items are redacted and carry only safe links", () => {
  const item = {
    ticketKey: "A", summary: "mail ann@example.com", repoTarget: "web", phase: "execution", status: "pr_opened",
    reason: "see https://internal.example/x", branchName: "", costUsd: 1, memoryItems: 2, updatedAt: "2030-01-01",
    followUp: { ...createFollowUpState(), rounds: 2 }
  };
  const [view] = toPublicItems([{ ...item, pullRequestUrl: "https://user:pw@host/pull-requests/1?token=x#y" }]);
  assert.deepEqual(view, {
    ticketKey: "A", summary: "mail [redacted:email]", repoTarget: "web", phase: "execution", status: "pr_opened",
    reason: "see [redacted:url]", branchName: null, pullRequestUrl: "https://host/pull-requests/1", rounds: 2,
    costUsd: 1, memoryItems: 2, updatedAt: "2030-01-01"
  });
  for (const pullRequestUrl of ["mock://pull-request/A", "javascript:alert(1)", ""]) {
    assert.equal(toPublicItems([{ ...item, pullRequestUrl }])[0].pullRequestUrl, null);
  }
});

test("the queue tells work, waiting and help apart", () => {
  const item = (changes) => ({ followUp: { ...createFollowUpState(), ...changes } });
  assert.deepEqual(
    summarizeQueue([item({}), item({ actionable: true }), item({ state: "needs_human" }), item({ state: "merged" }), { followUp: null }]),
    { openPullRequests: 3, actionable: 1, waitingReview: 1, needsHuman: 1 }
  );
});

test("events carry known fields only", () => {
  const lines = [];
  createEventEmitter((line) => lines.push(line))("ticket.failed", {
    level: "ERROR", ticketKey: "A", reasonCode: "X", error: "secret text", summary: "ticket text", status: undefined
  });
  const { ts, ...event } = JSON.parse(lines[0]);
  assert.ok(Date.parse(ts));
  assert.deepEqual(event, { level: "ERROR", event: "exodia.ticket.failed", ticketKey: "A", reasonCode: "X" });
  assert.match(lines[0], /^[^\n]+\n$/);
});

test("npm is started without a shell on Windows", () => {
  const options = { platform: "win32", execPath: "C:\\node\\node.exe", exists: () => true };
  assert.deepEqual(resolveNodeToolCommand("npm", ["test"], options), {
    command: "C:\\node\\node.exe",
    args: ["C:\\node\\node_modules\\npm\\bin\\npm-cli.js", "test"]
  });
  // A bare name would be looked up in the worktree first.
  const env = { PATH: ".;C:\\sdk" };
  assert.deepEqual(resolveNodeToolCommand("dotnet", ["test"], { ...options, env }), {
    command: "C:\\sdk\\dotnet.exe",
    args: ["test"]
  });
  assert.equal(resolveNodeToolCommand("dotnet", [], { ...options, env: { PATH: "." } }).command, "");
  assert.deepEqual(resolveNodeToolCommand("npm", ["test"], { platform: "linux" }), { command: "npm", args: ["test"] });
});

test("the scheduler has one state at a time and keeps a pause over a restart", async (t) => {
  const pauseFile = path.join(await mkdtemp(path.join(os.tmpdir(), "exodia-scheduler-")), "paused");
  const events = [];
  let finish;
  const create = () =>
    new CycleScheduler({
      runCycle: () => new Promise((resolve) => { finish = resolve; }),
      intervalMs: 3600000,
      pauseFile,
      emit: (name) => events.push(name),
      onError: assert.fail
    });
  const scheduler = create();
  t.after(() => scheduler.stop());
  await scheduler.start(new Date().toISOString());
  assert.equal(scheduler.state, "idle");
  assert.ok(Date.parse(scheduler.nextCycleAt) > Date.now() + 3000000, "a restart does not bring the next cycle forward");

  assert.equal(scheduler.trigger(), true);
  assert.equal(scheduler.trigger(), false);
  await scheduler.pause();
  assert.equal(scheduler.state, "running", "a pause lets the running cycle end");
  finish();
  await scheduler.current;
  assert.deepEqual([scheduler.state, scheduler.trigger(), scheduler.nextCycleAt], ["paused", false, null]);

  const restarted = create();
  await restarted.start();
  assert.equal(restarted.state, "paused");
  await restarted.stop();

  await scheduler.resume();
  assert.equal(existsSync(pauseFile), false);
  assert.ok(scheduler.nextCycleAt);
  assert.deepEqual(events, ["paused", "resumed"]);
  await scheduler.stop();
  assert.deepEqual([scheduler.state, scheduler.trigger()], ["stopping", false]);
});

test("what is postponed waits longer each time, but not longer than a claim lasts", () => {
  const minutes = ({ retryAt }) => Math.round(Date.parse(retryAt) / 60000);
  const later = (attempts, options) => nextAttempt(attempts, "later", 0, options);
  assert.deepEqual([0, 1, 2, 9].map((postponed) => minutes(later({ count: 0, postponed }))), [30, 60, 120, 120]);
  assert.equal(minutes(later({ count: 0, postponed: 9 }, { paid: true })), 1440);
  assert.equal(minutes(later({ count: 0 }, { until: new Date(5 * 60000).toISOString() })), 5);
  assert.equal(later({ count: 0, paid: 1 }, { paid: true }).paid, 2);
});

test("only accounts, limits and outages make the runtime unavailable", () => {
  const codeOf = (status, message) => classifyApiFailure(status, message);
  for (const status of [401, 403, 429, 500, 529]) {
    assert.equal(codeOf(status, "x"), "AGENT_RUNTIME_API_ERROR", `${status}`);
  }
  assert.equal(codeOf(400, "Prompt is too long"), "AGENT_RUNTIME_REQUEST_REJECTED");
  assert.equal(codeOf(400, "Your credit balance is too low"), "AGENT_RUNTIME_API_ERROR");
  assert.equal(codeOf(undefined, "Prompt is too long"), "AGENT_RUNTIME_REQUEST_REJECTED");
  assert.equal(codeOf(undefined, "socket hang up"), "AGENT_RUNTIME_API_ERROR");
  assert.equal(isRuntimeUnavailableCode("AGENT_RUNTIME_REQUEST_REJECTED"), false);
});

test("names are cut after a sentence or a word, never in the middle", () => {
  const names = (summary) =>
    buildChangeNames({ key: "A-1", summary }, null, { maxCommitMessageLength: 60, maxPullRequestTitleLength: 60 }).pullRequestTitle;
  assert.equal(names("Add the missing check for empty input. Then rename the helper too."), "[A-1] Add the missing check for empty input.");
  assert.equal(names("Add the missing check for empty input and rename the helper too"), "[A-1] Add the missing check for empty input and rename...");
  assert.equal(names("Short"), "[A-1] Short");
});

test("the agent may neither read keys nor change git's own files", () => {
  const args = buildClaudeCodeArgs({ schema: {}, toolPolicy: { tools: ["Read"], allowedTools: [] } });
  const denied = args[args.indexOf("--disallowedTools") + 1].split(",");
  for (const rule of ["Read(**/.env)", "Read(**/.git/config)", "Edit(**/.git/**)", "Edit(**/EXODIA.md)"]) {
    assert.ok(denied.includes(rule), rule);
  }
});

test("programs are found on PATH only, never in the current directory", () => {
  const fileSystem = { existsSync: (file) => ["C:\\tools\\git.exe", "git.exe", ".\\git.exe"].includes(file) };
  const find = (PATH) => findProgramOnPath("git", { env: { PATH }, platform: "win32", fileSystem, extensions: [".exe"] });
  assert.equal(find(".;C:\\tools"), "C:\\tools\\git.exe");
  assert.equal(find("."), "");
});
