import test from "node:test";
import assert from "node:assert/strict";

import { McpBitbucketAdapter } from "../src/adapters/bitbucket-mcp-adapter.js";
import { PublicationStore } from "../src/execution/publication-store.js";
import { toPublicItems } from "../src/orchestration/work-item-store.js";
import { git } from "./helpers/fake-claude.js";
import { createUnattendedProject, writesSum } from "./helpers/unattended-project.js";

const listTool = "listBitbucketRepoPullRequests";
const createTool = "createBitbucketRepoPullRequest";
const countCalls = async (project) => (await project.claude.calls()).length;
const lastEvent = (project, name) => project.events.filter(({ event }) => event === name).at(-1);

/** As if the waiting time of the ticket were over. */
async function endWaiting(project) {
  const { attempts } = await project.workItems.get("WEB-1");
  await project.workItems.update("WEB-1", { attempts: { ...attempts, retryAt: "" } });
}

test("an account without access to Bitbucket is found out before anything is paid for", async (t) => {
  const project = await createUnattendedProject(t);
  project.state.refused[listTool] = { status: 403 };
  for (let cycle = 0; cycle < 2; cycle += 1) {
    const result = await project.cycle();
    assert.equal(result.status, "failed");
    assert.match(result.error, /listBitbucketRepoPullRequests.*permission.*read:bitbucket:agent-interface/);
    assert.equal(lastEvent(project, "cycle.failed").reasonCode, "MCP_PERMISSION_DENIED");
  }
  project.state.refused[listTool] = { status: 404 };
  assert.match((await project.cycle()).error, /no ticket was started.*refused by the test/);
  const item = await project.workItems.get("WEB-1");
  assert.deepEqual([item.status, item.attempts.count], ["deferred_unavailable", 0]);
  assert.equal(await countCalls(project), 0);

  project.state.refused = {};
  assert.equal((await project.cycle()).pullRequestsOpened, 1);
});

test("paid work that is lost with the server is not paid for in every cycle", async (t) => {
  const project = await createUnattendedProject(t);
  // The first call checks the access, the second one comes after the analysis.
  const loseAccess = () => (project.state.refused = { [listTool]: { status: 401, after: 1 } });
  loseAccess();
  assert.equal((await project.cycle()).status, "completed");
  let item = await project.workItems.get("WEB-1");
  assert.deepEqual([item.status, item.attempts.count], ["deferred_unavailable", 1]);
  assert.match(item.reason, /deferred to the next run: .*sign/);
  assert.equal(lastEvent(project, "ticket.deferred").reasonCode, "MCP_SIGN_IN_REQUIRED");
  assert.ok(!project.eventNames().includes("ticket.failed"));
  assert.notEqual((await project.ticketRecord())?.last_outcome, "failed");

  const paid = await countCalls(project);
  assert.ok(paid > 0);
  assert.equal((await project.cycle()).intake, 0, "it waits");
  assert.equal(await countCalls(project), paid);

  for (let attempt = 2; attempt <= 3; attempt += 1) {
    await endWaiting(project);
    loseAccess();
    await project.cycle();
  }
  item = await project.workItems.get("WEB-1");
  assert.deepEqual([item.status, item.attempts.count], ["needs_human", 3]);
  assert.match(item.reason, /given up after 3 paid attempts/);
  assert.equal(lastEvent(project, "ticket.blocked").reasonCode, "MCP_SIGN_IN_REQUIRED");
  const total = await countCalls(project);
  await endWaiting(project);
  project.state.refused = {};
  assert.equal((await project.cycle()).intake, 0);
  assert.equal(await countCalls(project), total);
});

test("a pull request that could not be opened is opened later, without paying or pushing again", async (t) => {
  const tickets = ["WEB-1", "WEB-2"].map((key) => ({ key, projectKey: "WEB", summary: `Fix ${key}` }));
  const project = await createUnattendedProject(t, { tickets });
  project.state.refused[createTool] = { status: 403 };
  const first = await project.cycle();
  assert.deepEqual([first.status, first.pullRequestsOpened], ["completed", 0]);
  let item = await project.workItems.get("WEB-1");
  assert.equal(item.status, "deferred_unavailable");
  assert.match(item.reason, /^the branch .*WEB-1.* is pushed.*write:bitbucket:agent-interface/);
  const branch = item.branchName;
  const commit = await git(project.origin, "rev-parse", branch);
  const paid = await countCalls(project);

  const second = await project.cycle();
  assert.deepEqual([second.intake, second.reasonCode], [0, "pull_requests_not_opened"], "a new ticket would end the same way");
  assert.equal(await countCalls(project), paid);

  project.state.refused = {};
  project.events.length = 0;
  const third = await project.cycle();
  assert.deepEqual([third.pullRequestsOpened, third.intake], [2, 1]);
  const [opened] = project.state.pullRequests;
  assert.equal(opened.source_branch, branch);
  assert.match(opened.description, /## Implementation/);
  assert.equal(await git(project.origin, "rev-parse", branch), commit);
  assert.ok(project.eventNames().includes("pr.opened"));
  item = await project.workItems.get("WEB-1");
  assert.deepEqual([item.status, item.pullRequestId, item.followUp.state], ["pr_opened", opened.id, "open"]);
  const publications = new PublicationStore(project.config.unattended.publicationsFile);
  assert.deepEqual(await publications.listUnfinished("ticket"), []);
  assert.equal((await project.ticketRecord()).last_outcome, "pr_opened");

  project.comment(1, "Please also handle strings: Number(a) + Number(b)");
  await project.claude.setScenario({ phases: writesSum("Number(a) + Number(b)") });
  assert.equal((await project.cycle()).followUps, 1, "from here on it is a pull request like any other");
});

test("a pull request that stays refused is shown to a person, who may open it by hand", async (t) => {
  const project = await createUnattendedProject(t);
  project.state.refused[createTool] = { status: 400 };
  await project.cycle();
  assert.equal((await project.workItems.get("WEB-1")).status, "failed");
  const paid = await countCalls(project);
  for (let cycle = 0; cycle < 4; cycle += 1) {
    assert.equal((await project.cycle()).status, "completed");
  }
  const item = await project.workItems.get("WEB-1");
  assert.equal(item.status, "needs_human");
  assert.match(item.reason, /takes over a pull request that a person opens/);
  assert.equal(project.eventNames().filter((name) => name === "ticket.blocked").length, 1);

  project.state.pullRequests.push({
    id: 41, title: "By hand", description: "", state: "OPEN", source_branch: item.branchName, destination_branch: "main", link: "https://bitbucket.example.invalid/acme/web/pull-requests/41"
  });
  await project.cycle();
  assert.equal((await project.workItems.get("WEB-1")).followUp.state, "open");
  assert.equal(project.state.pullRequests.length, 1);
  assert.equal(await countCalls(project), paid);
});

test("reviews are answered while the pipelines cannot be read, and the item says so", async (t) => {
  const project = await createUnattendedProject(t);
  await project.cycle();
  for (const status of [500, 403]) {
    project.state.refused.listBitbucketRepoPipelines = { status };
    project.comment(status, "Please also handle strings: Number(a) + Number(b)");
    await project.claude.setScenario({ phases: writesSum(`Number(a) + Number(b) + ${status}`) });
    assert.equal((await project.cycle()).followUps, 1, `${status}`);
    const [shown] = toPublicItems(await project.workItems.list());
    assert.equal(shown.status, "in_review");
    assert.match(shown.reason, /the state of the builds is unknown/);
  }
  project.state.refused = {};
  await project.cycle();
  assert.doesNotMatch(toPublicItems(await project.workItems.list())[0].reason, /unknown/);

  project.state.refused.getBitbucketRepoPullRequest = { status: 500 };
  assert.equal((await project.cycle()).reasonCode, "pull_requests_unreadable");
  assert.match(toPublicItems(await project.workItems.list())[0].reason, /could not be read: .*refused by the test/);
});

test("a run that only triages does not need the tools of Bitbucket", async (t) => {
  const project = await createUnattendedProject(t, {
    atlassianOptions: { schemas: {} },
    overrides: { mode: "triage-only", followUp: { enabled: false } }
  });
  const result = await project.cycle();
  assert.deepEqual([result.status, result.intake], ["completed", 1], result.error);
});

test("a pull request whose creation got no answer is looked up with a second request", async () => {
  const actions = [];
  const failure = (code, toolCode) => Object.assign(new Error("no answer"), { code, toolCode });
  let error;
  let existing = { pullRequest: { id: 7, link: "https://bitbucket.org/acme/web/pull-requests/7" } };
  const adapter = new McpBitbucketAdapter({
    client: {
      request: async ({ action }) => {
        actions.push(action);
        if (action === "openPullRequest") {
          throw error;
        }
        return existing;
      }
    }
  });
  const open = () => adapter.openPullRequest({ key: "WEB-1", summary: "Fix" }, "fix/WEB-1", { commitSha: "a" });

  for (error of [failure("MCP_BRIDGE_TIMEOUT"), failure("MCP_TOOL_ERROR", "outcome_unknown")]) {
    assert.equal((await open()).id, 7);
  }
  existing = null;
  await assert.rejects(open(), /no answer/);
  actions.length = 0;
  error = failure("MCP_TOOL_ERROR", "http_400");
  await assert.rejects(open(), /no answer/);
  assert.deepEqual(actions, ["openPullRequest"], "a clear refusal needs no second look");
});
