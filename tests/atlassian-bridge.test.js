import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createMcpClient } from "../src/mcp/create-mcp-client.js";
import { atlassianTools } from "../src/mcp/servers/atlassian-contract.js";
import { createAtlassianSession } from "../src/mcp/servers/atlassian.js";
import {
  atlassianSchemas,
  comment,
  forbiddenTools,
  page,
  pipeline,
  pullRequest,
  startFakeAtlassian
} from "./helpers/fake-atlassian.js";
import { envelopes } from "./helpers/fake-mcp-server.js";

const bridgeScript = path.resolve("src", "mcp", "run-bridge.js");
const repository = { workspaceId: "acme", repoId: "web" };
const head = "abcdef0123456789abcdef0123456789abcdef01";

async function connect(t, handlers, { serverOptions, clientOptions, registryLines = [], serverName = "atlassian" } = {}) {
  const server = await startFakeAtlassian(handlers, serverOptions);
  t.after(() => server.close());
  const workspace = await mkdtemp(path.join(os.tmpdir(), "exodia-atlassian-"));
  const registryFile = path.join(workspace, "registry.toml");
  await writeFile(registryFile, [`[mcp_servers.${serverName}]`, `url = "${server.url}"`, ...registryLines, ""].join("\n"));
  const client = createMcpClient({
    mode: "external",
    command: process.execPath,
    args: [bridgeScript, "--registry", registryFile],
    timeoutMs: 20000,
    ...clientOptions
  });
  return { server, request: (action, payload = {}) => client.request({ server: serverName, action, payload }) };
}

function fails(code, message, toolCode) {
  return (error) => {
    assert.equal(error.code, code, error.message);
    assert.match(error.message, message);
    if (toolCode) {
      assert.equal(error.toolCode, toolCode);
    }
    return true;
  };
}

const unknownShape = (message) => fails("MCP_TOOL_ERROR", message, "unknown_response_shape");

test("an existing pull request is found on a later page, and only in the configured repository", async (t) => {
  const others = Array.from({ length: 3 }, (_, index) => pullRequest({ id: index + 1, branch: `other-${index}` }));
  const fork = pullRequest({ id: 8, branch: "fix/WEB-1" });
  fork.source.repository.full_name = "stranger/web";
  const { server, request } = await connect(t, {
    // The filter is ignored on purpose: Exodia must not rely on it.
    listBitbucketRepoPullRequests: ({ page: number }) =>
      number === 2
        ? page([pullRequest({ id: 9, branch: "fix/WEB-1" })])
        : page([...others, fork], { next: "https://api.example.invalid/pullrequests?pagelen=50&page=2" })
  });
  const payload = { ...repository, sourceBranch: "fix/WEB-1", targetBranch: "main" };

  const { pullRequest: found } = await request("findOpenPullRequest", payload);
  assert.deepEqual(found, {
    id: 9,
    title: "Pull request 9",
    link: "https://bitbucket.example.invalid/acme/web/pull-requests/9",
    state: "OPEN",
    sourceBranch: "fix/WEB-1",
    targetBranch: "main",
    description: ""
  });
  assert.deepEqual(server.calls[0], {
    name: "listBitbucketRepoPullRequests",
    args: { ...repository, state: "OPEN", q: 'source.branch.name = "fix/WEB-1" AND state = "OPEN"', pagelen: 50 }
  });
  assert.equal(server.calls[1].args.page, 2);
  assert.equal(await request("findOpenPullRequest", { ...payload, targetBranch: "develop" }), null);
  await assert.rejects(
    request("findOpenPullRequest", { ...payload, workspaceId: "" }),
    fails("MCP_TOOL_ERROR", /adapters\.bitbucket\.mcp\.workspaceId/, "repository_not_configured")
  );
});

test("a pull request is created with clamped texts and nothing that was not asked for", async (t) => {
  const { server, request } = await connect(t, {
    createBitbucketRepoPullRequest: () => {
      const created = pullRequest({ id: 13, branch: "fix/WEB-1" });
      delete created.links;
      return envelopes.json(created);
    }
  });
  const created = await request("openPullRequest", {
    ...repository, sourceBranch: "fix/WEB-1", targetBranch: "main", title: "t".repeat(300), description: "d".repeat(12000)
  });
  assert.equal(created.link, "https://bitbucket.org/acme/web/pull-requests/13");
  const { args } = server.calls[0];
  assert.deepEqual(Object.keys(args).sort(), ["description", "repoId", "sourceBranch", "targetBranch", "title", "workspaceId"]);
  assert.equal(args.title.length, 200);
  assert.equal(args.description.length, 10000);
  assert.match(args.description, /description truncated by Exodia\]$/);
});

test("a pull request whose creation was not understood is looked up instead of opened twice", async (t) => {
  const { request } = await connect(t, {
    createBitbucketRepoPullRequest: () => envelopes.json({ result: "created" }),
    listBitbucketRepoPullRequests: () => page([pullRequest({ id: 14, branch: "fix/WEB-1" })])
  });
  const payload = { ...repository, targetBranch: "main", title: "Fix" };
  assert.equal((await request("openPullRequest", { ...payload, sourceBranch: "fix/WEB-1" })).id, 14);
  await assert.rejects(request("openPullRequest", { ...payload, sourceBranch: "fix/WEB-2" }), unknownShape(/id is missing.*fields received: result/));
});

test("comments are read to the last page, with the ids of their authors", async (t) => {
  const { server, request } = await connect(t, {
    listBitbucketRepoPullRequestComments: ({ page: number = 1 }) => {
      const pages = {
        1: [comment({ id: 1, text: "first", accountId: "712020:ann", uuid: "{ann}" }), comment({ id: 2, text: "gone", accountId: "x", deleted: true })],
        2: [comment({ id: 3, text: "answer", accountId: "712020:bob", parentId: 1, inline: { path: "src/a.js", to: 7 } })],
        3: [{ ...comment({ id: 4, text: "who was that?" }), user: null }]
      };
      return page(pages[number], number < 3 ? { next: `https://api.example.invalid/comments?page=${number + 1}` } : {});
    },
    addBitbucketRepoPullRequestComment: () => envelopes.json(comment({ id: 50, text: "done", accountId: "bot" }))
  });
  const { comments } = await request("listPullRequestComments", { ...repository, pullRequestId: 9 });
  assert.deepEqual(comments.map(({ id, authorIds, parentId }) => [id, authorIds, parentId]), [
    [1, ["712020:ann", "{ann}"], null],
    [3, ["712020:bob"], 1],
    [4, [], null]
  ]);
  assert.deepEqual([comments[1].filePath, comments[1].line, comments[1].text], ["src/a.js", 7, "answer"]);

  assert.deepEqual(await request("replyToPullRequestComment", { ...repository, pullRequestId: 9, commentId: 3, content: "[Exodia] done" }), { commentId: 50 });
  assert.deepEqual(server.calls.at(-1), {
    name: "addBitbucketRepoPullRequestComment",
    args: { ...repository, prId: 9, parentCommentId: 3, content: "[Exodia] done" }
  });
});

test("an answer in an unknown form is an error, never an empty list", async (t) => {
  let answer;
  const { request } = await connect(t, {
    listBitbucketRepoPullRequestComments: () => answer,
    getBitbucketRepoPullRequest: () => answer,
    searchJiraIssuesUsingJql: () => answer,
    listJiraIssueComments: () => answer
  });
  const pr = { ...repository, pullRequestId: 9 };
  const jira = { cloudId: "site", jql: "project = WEB", ticketKey: "WEB-1" };

  answer = envelopes.json({ comments: [] });
  await assert.rejects(request("listPullRequestComments", pr), unknownShape(/values is not a list \(fields received: comments\)/));
  answer = { content: [{ type: "text", text: "No comments found." }] };
  await assert.rejects(request("listPullRequestComments", pr), unknownShape(/JSON object was expected/));
  answer = page([{ id: 1, body: "secret words", user: { display_name: "Ann" } }]);
  await assert.rejects(request("listPullRequestComments", pr), (error) => {
    assert.doesNotMatch(error.message, /secret words/, "field names only, never their content");
    return unknownShape(/content\.raw/)(error);
  });
  answer = page([comment({ id: 1, text: "hi" })]);
  await assert.rejects(request("listPullRequestComments", pr), unknownShape(/neither account_id nor uuid/));
  answer = envelopes.json({ id: 9, status: "open" });
  await assert.rejects(request("getPullRequest", pr), unknownShape(/state is missing/));
  answer = envelopes.json({ total: 0 });
  await assert.rejects(request("searchTicketsByJql", jira), unknownShape(/issues is not a list/));
  await assert.rejects(request("listTicketComments", jira), unknownShape(/comments is not a list/));
});

test("a server that repeats a page, or has pages Exodia cannot ask for, ends with an error", async (t) => {
  const more = { next: "https://api.example.invalid/comments?page=2" };
  const handlers = { listBitbucketRepoPullRequestComments: () => page([comment({ id: 1, text: "again", accountId: "x" })], more) };
  const payload = { ...repository, pullRequestId: 9 };
  const repeating = await connect(t, handlers);
  await assert.rejects(repeating.request("listPullRequestComments", payload), fails("MCP_TOOL_ERROR", /same page twice/, "paging_broken"));

  const { page: _page, ...properties } = atlassianSchemas.listBitbucketRepoPullRequestComments.properties;
  const schemas = { ...atlassianSchemas, listBitbucketRepoPullRequestComments: { type: "object", properties } };
  const single = await connect(t, handlers, { serverOptions: { schemas } });
  await assert.rejects(single.request("listPullRequestComments", payload), fails("MCP_TOOL_ERROR", /more results/, "paging_unsupported"));
});

test("only the pipelines of the current commit count, and what is not visible is unknown", async (t) => {
  let pipelines = [];
  let refusal = null;
  const { server, request } = await connect(t, {
    getBitbucketRepoPullRequest: () => envelopes.json(pullRequest({ id: 9, branch: "fix/WEB-1", commit: head.slice(0, 12) })),
    listBitbucketRepoPipelines: () => refusal ?? page(pipelines),
    listBitbucketRepoPipelineSteps: () =>
      page([
        { uuid: "{ok}", name: "lint", state: { name: "COMPLETED", result: { name: "SUCCESSFUL" } } },
        { uuid: "{bad}", name: "test", state: { name: "COMPLETED", result: { name: "FAILED" } } }
      ]),
    getBitbucketRepoPipelineStepLog: () => ({ content: [{ type: "text", text: `${"x".repeat(9000)}5 !== 6` }] })
  });
  const payload = { ...repository, pullRequestId: 9 };
  const readStates = async () =>
    (await request("listPullRequestStatuses", payload)).statuses.map(({ key, state }) => `${key}=${state}`);
  const external = "external-builds=UNKNOWN";

  pipelines = [pipeline({ number: 1, commit: "f".repeat(40), result: "FAILED" })];
  assert.deepEqual(await readStates(), ["bitbucket-pipelines=UNKNOWN", external], "the failure of an older commit is not this one's");

  pipelines = [
    pipeline({ number: 5, commit: head, result: "SUCCESSFUL", createdOn: "2030-01-05T00:00:00Z" }),
    pipeline({ number: 4, commit: head, result: "FAILED", createdOn: "2030-01-04T00:00:00Z" }),
    pipeline({ number: 3, commit: head, result: "ERROR", selector: { type: "pull-requests", pattern: "**" } }),
    pipeline({ number: 2, commit: head, result: "RUNNING", selector: { type: "custom", pattern: "nightly" } })
  ];
  assert.deepEqual(await readStates(), [
    "bitbucket-pipelines:branches:**=SUCCESSFUL",
    "bitbucket-pipelines:pull-requests:**=FAILED",
    "bitbucket-pipelines:custom:nightly=INPROGRESS",
    external
  ]);
  const { steps } = await request("getPullRequestFailureOutput", payload);
  assert.deepEqual(steps.map(({ pipeline: number, step }) => [number, step]), [[3, "test"]]);
  assert.equal(steps[0].log.length, 6000);
  assert.match(steps[0].log, /5 !== 6$/);
  assert.equal(server.calls.find(({ name }) => name === "listBitbucketRepoPipelineSteps").args.pipelineId, pipelines[2].uuid);

  refusal = envelopes.jsonError("Pipelines is not enabled", 404);
  const { statuses } = await request("listPullRequestStatuses", payload);
  assert.deepEqual([statuses[0].state, statuses[0].description], ["UNKNOWN", "not readable: Pipelines is not enabled"]);
  refusal = envelopes.json({ values: [{ uuid: "{1}", state: { name: "COMPLETED" } }] });
  await assert.rejects(request("listPullRequestStatuses", payload), unknownShape(/target\.commit\.hash/));
});

test("Jira tickets are searched and their comments read page by page", async (t) => {
  const comments = Array.from({ length: 5 }, (_, index) => ({
    id: `${index + 1}`,
    body: index === 0 ? { type: "doc", content: [{ type: "text", text: "from ADF" }] } : `text ${index + 1}`,
    created: "2030-01-01T00:00:00Z",
    author: { displayName: "Ann", accountId: "712020:ann" }
  }));
  const issue = { key: "WEB-1", fields: { summary: "Broken", description: "It fails", project: { key: "WEB" }, labels: ["a"] } };
  let wrap = (issues) => ({ issues, isLast: true });
  const { server, request } = await connect(t, {
    searchJiraIssuesUsingJql: () => envelopes.json(wrap([issue])),
    // Smaller pages than asked for, and no total.
    listJiraIssueComments: ({ startAt }) => envelopes.json({ comments: comments.slice(startAt, startAt + 2) }),
    addOrEditJiraIssueComment: () => envelopes.json({ id: "77", created: "2030-01-02T00:00:00Z" })
  });

  const found = await request("searchTicketsByJql", { cloudId: "site", jql: "project = WEB", maxResults: 10 });
  assert.deepEqual([found.tickets[0].key, found.tickets[0].summary, found.tickets[0].projectKey], ["WEB-1", "Broken", "WEB"]);
  assert.deepEqual(server.calls[0].args.fields.slice(0, 2), ["summary", "description"]);
  wrap = (issues) => ({ issues: { nodes: issues } });
  assert.equal((await request("searchTicketsByFilter", { cloudId: "site", filterId: "10" })).tickets.length, 1);
  assert.equal(server.calls[1].args.jql, "filter = 10");

  const list = await request("listTicketComments", { cloudId: "site", ticketKey: "WEB-1" });
  assert.deepEqual(list.comments.map(({ text }) => text), ["from ADF", "text 2", "text 3", "text 4", "text 5"]);
  assert.equal(list.comments[0].authorId, "712020:ann");

  const added = await request("addTicketComment", { cloudId: "site", ticketKey: "WEB-1", body: "hello" });
  assert.deepEqual([added.commentId, added.createdAt], ["77", "2030-01-02T00:00:00Z"]);
  assert.deepEqual(server.calls.at(-1).args, { cloudId: "site", issueIdOrKey: "WEB-1", commentBody: "hello" });
  await assert.rejects(request("searchTicketsByJql", { jql: "x" }), fails("MCP_TOOL_ERROR", /cloudId/, "cloud_id_missing"));
});

test("tools that merge, approve, decline, commit, delete or start pipelines cannot be called", async (t) => {
  for (const name of Object.keys(atlassianTools)) {
    assert.doesNotMatch(name, /merge|approve|decline|requestChanges|commit|delete|^run|discover|execute/i);
  }

  const server = await startFakeAtlassian();
  t.after(() => server.close());
  const session = createAtlassianSession({ url: server.url });
  t.after(() => session.close());
  for (const name of [...forbiddenTools, "executeWrite", "toString"]) {
    await assert.rejects(session.callTool(name, {}), (error) => error.code === "tool_not_allowed");
  }
  assert.equal(server.state.opened, 0, "refused before anything is sent");

  // Under another name, too: the generic handler of the bridge would pass any tool on.
  const { request, server: bridged } = await connect(t);
  for (const name of [...forbiddenTools, "mergePullRequest"]) {
    await assert.rejects(request(name, repository), /Unsupported Bitbucket MCP action/);
  }
  assert.equal(bridged.calls.length, 0);
});

test("the tools are compared with their schema before a run and before every call", async (t) => {
  const check = async (schemas, extraTools) => {
    const { request, server } = await connect(t, {}, { serverOptions: { schemas, extraTools } });
    return { check: () => request("checkTools", { adapters: ["jira", "bitbucket"] }), request, server };
  };
  const mismatch = (message) => fails("MCP_CONTRACT_MISMATCH", message);
  const without = (names) => Object.fromEntries(Object.entries(atlassianSchemas).filter(([name]) => !names.test(name)));
  const change = (name, edit) => {
    const schemas = structuredClone(atlassianSchemas);
    edit(schemas[name]);
    return schemas;
  };

  const complete = await check(atlassianSchemas);
  assert.deepEqual(await complete.check(), { checked: 11 });
  assert.ok(complete.server.listed.pages > 1, "the list was read past its first page");
  assert.equal(complete.server.calls.length, 0);

  const primary = { searchJiraIssuesUsingJql: atlassianSchemas.searchJiraIssuesUsingJql };
  const noop = () => envelopes.json({});
  const discoverOnly = await check(primary, { discover: noop, executeRead: noop, executeWrite: noop });
  await assert.rejects(discoverOnly.check(), mismatch(/short list of primary tools: use the address https:\/\/mcp\.atlassian\.com\/v2\/mcp\?tools=all/));

  const jiraOnly = await check(without(/Bitbucket/));
  await assert.rejects(jiraOnly.check(), mismatch(/does not list listBitbucketRepoPullRequests.*linked to an Atlassian organization/));

  const renamed = await check(change("getBitbucketRepoPullRequest", (schema) => {
    schema.properties = { ...schema.properties, number: schema.properties.prId };
    delete schema.properties.prId;
    schema.required = ["workspaceId", "repoId", "number"];
  }));
  await assert.rejects(renamed.check(), mismatch(/getBitbucketRepoPullRequest does not take prId .*also requires number/));
  await assert.rejects(renamed.request("getPullRequest", { ...repository, pullRequestId: 9 }), mismatch(/does not take prId/));
  assert.equal(renamed.server.calls.length, 0, "nothing is sent on a guess");

  const retyped = await check(change("listBitbucketRepoPullRequests", (schema) => (schema.properties.state = { type: "array" })));
  await assert.rejects(retyped.check(), mismatch(/listBitbucketRepoPullRequests\.state is declared as array, Exodia sends text/));
});

test("ids are sent in the declared type, under the name the server declares", async (t) => {
  const schemas = structuredClone(atlassianSchemas);
  const rename = (tool, from, to, type) => {
    delete schemas[tool].properties[from];
    schemas[tool].properties[to] = { type };
    schemas[tool].required = schemas[tool].required.map((name) => (name === from ? to : name));
  };
  rename("getBitbucketRepoPullRequest", "prId", "pullRequestId", "string");
  rename("listBitbucketRepoPipelineSteps", "pipelineId", "pipelineUuid", "integer");
  const { server, request } = await connect(t, {
    getBitbucketRepoPullRequest: () => envelopes.json(pullRequest({ id: 9, branch: "fix/WEB-1", commit: head })),
    listBitbucketRepoPipelines: () => page([pipeline({ number: 3, commit: head, result: "FAILED" })]),
    listBitbucketRepoPipelineSteps: () => page([])
  }, { serverOptions: { schemas } });
  await request("getPullRequestFailureOutput", { ...repository, pullRequestId: 9 });
  assert.deepEqual(server.calls[0].args, { ...repository, pullRequestId: "9" });
  assert.deepEqual(server.calls.at(-1).args, { ...repository, pipelineUuid: 3, pagelen: 50 });
});

test("a server that hangs is given up in time, and a write without an answer is not reported as failed", async (t) => {
  const never = () => new Promise(() => {});
  const { request } = await connect(
    t,
    { getBitbucketRepoPullRequest: never, addBitbucketRepoPullRequestComment: never },
    { clientOptions: { timeoutMs: 8000 } }
  );
  const payload = { ...repository, pullRequestId: 9 };
  await assert.rejects(request("getPullRequest", payload), fails("MCP_SERVER_UNAVAILABLE", /no answer within 4800ms/));
  await assert.rejects(
    request("replyToPullRequestComment", { ...payload, commentId: 1, content: "x" }),
    fails("MCP_TOOL_ERROR", /carried out or not/, "outcome_unknown")
  );
});
