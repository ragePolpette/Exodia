import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createMcpClient } from "../src/mcp/create-mcp-client.js";
import { envelopes, startFakeMcpServer } from "./helpers/fake-mcp-server.js";

const bridgeScript = path.resolve("src", "mcp", "run-bridge.js");

async function connect(t, serverName, tools, { registryLines = [], serverOptions, clientOptions } = {}) {
  const server = await startFakeMcpServer(tools, serverOptions);
  t.after(() => server.close());
  const workspace = await mkdtemp(path.join(os.tmpdir(), "exodia-bridge-http-"));
  const registryFile = path.join(workspace, "registry.toml");
  await writeFile(registryFile, [`[mcp_servers.${serverName}]`, `url = "${server.url}"`, ...registryLines, ""].join("\n"));
  const client = createMcpClient({
    mode: "external",
    command: process.execPath,
    args: [bridgeScript, "--registry", registryFile],
    timeoutMs: 20000,
    ...clientOptions
  });
  return {
    server,
    request: (action, payload = {}) => client.request({ server: serverName, action, payload })
  };
}

function toolError(toolCode, message) {
  return (error) => {
    assert.equal(error.code, "MCP_TOOL_ERROR");
    assert.equal(error.toolCode, toolCode);
    assert.match(error.message, message);
    return true;
  };
}

test("bridge reaches a server over streamable http and closes its session", async (t) => {
  const { server, request } = await connect(t, "llm-memory", {
    "memory.note": () => envelopes.memory({ id: "ep-1", kind: "episode", expires_at: "2030-01-01", seen_before: 0 })
  });

  const response = await request("recordNote", {
    projectId: "exodia",
    agentId: "exodia",
    content: "GEN-1 triage => feasible",
    eventType: "ticket_triage",
    tags: ["triage", "public app"],
    metadata: { status: "feasible" }
  });

  assert.deepEqual(response, { stored: true, source: "mcp", id: "ep-1", seenBefore: 0, expiresAt: "2030-01-01" });
  assert.deepEqual(server.calls, [
    {
      name: "memory.note",
      args: {
        project_id: "exodia",
        agent_id: "exodia",
        content: "GEN-1 triage => feasible",
        event_type: "ticket_triage",
        tags: ["triage", "public-app"],
        metadata: { status: "feasible" }
      }
    }
  ]);
  assert.deepEqual(server.state, { opened: 1, closed: 1 });
});

test("a refused tool call is an error, never a stored result", async (t) => {
  const { server, request } = await connect(t, "llm-memory", {
    "memory.note": () => envelopes.memoryError("secret_rejected", "content looks like a secret"),
    "memory.save": () => ({ content: [{ type: "text", text: "{}" }] })
  });

  await assert.rejects(request("recordNote", { content: "x" }), toolError("secret_rejected", /looks like a secret/));
  await assert.rejects(request("saveMemory", { statement: "x" }), toolError("invalid_response", /did not confirm/));
  await assert.rejects(request("recall", { query: "x" }), toolError("unknown_tool", /memory\.recall/));
  await assert.rejects(request("listTicketMemoryRecords"), (error) => error.code === "MCP_BRIDGE_FAILED");
  assert.equal(server.state.opened, server.state.closed);
});

test("an unreachable server is reported as unavailable, not as a tool failure", async (t) => {
  const { server, request } = await connect(t, "llm-memory", {});
  await server.close();
  t.mock.method(server, "close", async () => {});

  await assert.rejects(request("recall", { query: "x" }), (error) => {
    assert.equal(error.code, "MCP_BRIDGE_FAILED");
    assert.equal(error.toolCode, undefined);
    return true;
  });
});

test("the bearer token comes from the named variable and only when it is passed through", async (t) => {
  const token = ["fake", "token", "for", "tests"].join("-");
  const options = {
    registryLines: ['bearer_token_env_var = "EXODIA_TEST_MCP_TOKEN"'],
    serverOptions: { requiredToken: token }
  };
  const tools = { "memory.release": () => envelopes.memory({ released: true, claim: null }) };
  const processEnv = { ...process.env, EXODIA_TEST_MCP_TOKEN: token };

  const allowed = await connect(t, "llm-memory", tools, {
    ...options,
    clientOptions: { processEnv, envPassthrough: ["EXODIA_TEST_MCP_TOKEN"] }
  });
  assert.deepEqual(await allowed.request("releaseWorktree", { worktree: "app/core-app" }), { released: true });

  const missing = await connect(t, "llm-memory", tools, { ...options, clientOptions: { processEnv } });
  await assert.rejects(missing.request("releaseWorktree", { worktree: "app/core-app" }), (error) => {
    assert.match(error.message, /EXODIA_TEST_MCP_TOKEN.*envPassthrough/);
    assert.equal(error.message.includes(token), false);
    return true;
  });
  assert.equal(missing.server.calls.length, 0);
});

test("a server that never answers is abandoned after its tool timeout", async (t) => {
  const { request } = await connect(
    t,
    "llm-memory",
    { "memory.recall": () => new Promise(() => {}) },
    { registryLines: ["tool_timeout_sec = 0.3"] }
  );
  const startedAt = Date.now();
  await assert.rejects(request("recall", { query: "x" }), (error) => error.code === "MCP_BRIDGE_FAILED" && /timed out/i.test(error.message));
  assert.ok(Date.now() - startedAt < 10000);
});

test("ensureProject creates a missing project only when allowed", async (t) => {
  const { server, request } = await connect(t, "llm-memory", {
    "memory.projects": (args) =>
      args.action === "list"
        ? envelopes.memory({ projects: [{ project_id: "known" }] })
        : envelopes.memory({ project: { project_id: args.project_id }, created: true })
  });

  assert.deepEqual(await request("ensureProject", { projectId: "known", agentId: "exodia" }), { projectId: "known", created: false });
  await assert.rejects(request("ensureProject", { projectId: "fresh", create: false }), toolError("not_found", /autoCreateProject/));
  assert.deepEqual(server.calls.map((call) => call.args.action), ["list", "list"]);
  assert.deepEqual(await request("ensureProject", { projectId: "fresh", agentId: "exodia" }), { projectId: "fresh", created: true });
  assert.equal(server.state.opened, 3);
});

test("recall, digest and forFiles map the llm-memory items", async (t) => {
  const { request } = await connect(t, "llm-memory", {
    "memory.recall": () =>
      envelopes.memory({
        items: [
          { id: "m1", kind: "memory", type: "lesson", title: "Import order", text: "Load rows first\nWhy: the job is async\nHow: await it", similarity: 0.8, paths: ["src/import.js"] },
          { id: "e1", kind: "episode", event_type: "pr_opened", text: "GEN-1 done", similarity: null }
        ],
        mode: "hybrid",
        degraded: null,
        truncated: false,
        best_similarity: 0.8
      }),
    "memory.digest": () =>
      envelopes.memory({ items: [{ id: "m2", type: "constraint", impact: "high", title: "No new tables", paths: [] }], truncated: false }),
    "memory.for_files": () =>
      envelopes.memory({ items: [{ id: "m3", type: "decision", title: "Dates", statement: "Use UTC", paths: ["src/*.js"], matched_paths: ["src/a.js"] }], count: 1, truncated: false })
  });

  const recall = await request("recall", { query: "import" });
  assert.deepEqual(recall.items[0], {
    id: "m1", kind: "memory", type: "lesson", title: "Import order",
    text: "Load rows first\nHow: await it", why: "the job is async", similarity: 0.8, paths: ["src/import.js"]
  });
  assert.equal(recall.items[1].type, "pr_opened");
  assert.equal(recall.bestSimilarity, 0.8);
  assert.equal((await request("digest")).items[0].id, "m2");
  assert.equal((await request("forFiles", { paths: ["src\\a.js"] })).items[0].text, "Use UTC");
  assert.deepEqual(await request("forFiles", { paths: ["C:\\abs\\a.js", "../up.js"] }), { items: [], truncated: false });
});

test("sql diagnostics use the llm-sql-db-mcp contract and report its blockers", async (t) => {
  const summary = {
    target_id: "prod-main", database_target: "prod", ticket_key: "GEN-7", row_count: 3, truncated: false,
    anonymization_applied: true, column_names: ["id"], sample_rows: [], duration_ms: 4
  };
  const { server, request } = await connect(t, "llm-sql-db-mcp", {
    run_diagnostic_query: (args) => {
      if (args.query.startsWith("delete")) {
        return envelopes.sqlError("SQL_POLICY_VIOLATION", "Only read statements are allowed.");
      }
      return envelopes.structured({
        used: { database_target: "prod", target_id: "prod-main", ticket_key: "GEN-7", tool_name: "db_read" },
        rows: [{ id: 1 }, { id: 2 }, { id: 3 }],
        summary,
        blockers: args.query.includes("blocked") ? ["anonymizer unavailable\n{ \"target_id\": \"prod-main\" }"] : []
      });
    }
  });

  const result = await request("runDiagnosticQuery", {
    database: "prod", targetId: "", ticketKey: "GEN-7", phase: "triage", query: "select id from t where k = @k", parameters: { k: "GEN-7" }, maxRows: 2
  });
  assert.deepEqual(server.calls[0].args, {
    database_target: "prod", ticket_key: "GEN-7", query: "select id from t where k = @k", parameters: { k: "GEN-7" }
  });
  assert.equal(result.used, true);
  assert.equal(result.rows.length, 2);
  assert.equal(result.truncated, true);
  assert.equal(result.summary, "query on prod (prod-main) returned 3 rows (truncated, anonymized)");

  const blocked = await request("runDiagnosticQuery", { query: "select blocked", maxRows: 50 });
  assert.deepEqual(blocked.blockers, ["anonymizer unavailable"]);
  await assert.rejects(request("runDiagnosticQuery", { query: "delete from t" }), toolError("SQL_POLICY_VIOLATION", /read statements/));
  assert.equal((await request("runDiagnosticQuery", { query: " " })).used, false);
});

test("run recording writes only to a target the server declares as non-production", async (t) => {
  const { server, request } = await connect(t, "llm-sql-db-mcp", {
    db_target_info: (args) => envelopes.structured({ target_id: args.target_id, environment: args.target_id === "dev-main" ? "dev" : "prod" }),
    db_write: () => envelopes.structured({ rows_affected: 1 })
  });
  const payload = { runId: "run-1", mode: "triage-only", sql: "insert into runs values (@runId)", parameters: { runId: "run-1" } };

  const stored = await request("recordHarnessRun", { ...payload, targetId: "dev-main" });
  assert.equal(stored.stored, true);
  assert.equal(stored.rowsAffected, 1);
  assert.deepEqual(server.calls.at(-1), {
    name: "db_write",
    args: { target_id: "dev-main", sql: payload.sql, parameters: { runId: "run-1" } }
  });

  await assert.rejects(request("recordHarnessRun", { ...payload, targetId: "live" }), toolError("production_target_rejected", /"prod"/));
  assert.equal((await request("recordHarnessRun", { ...payload, targetId: "" })).stored, false);
  assert.equal(server.calls.filter((call) => call.name === "db_write").length, 1);
});

test("pull request actions use the llm-bitbucket-mcp contract", async (t) => {
  const pullRequest = { id: 12, title: "[GEN-1] Fix", state: "OPEN", source_branch: "fix/GEN-1", destination_branch: "main", link: "https://example.invalid/pr/12" };
  const { server, request } = await connect(t, "llm-bitbucket-mcp", {
    find_open_pull_request: (args) => {
      if (args.repository_id === "missing") {
        return envelopes.jsonError("Repository not configured or disabled: missing", 400);
      }
      const found = args.source_branch === "fix/GEN-1";
      return envelopes.json({ pull_request: found ? pullRequest : null, truncated: args.source_branch === "fix/GEN-3" });
    },
    create_pull_request: (args) => envelopes.json({ ...pullRequest, id: 13, title: args.title, source_branch: args.source_branch })
  });
  const payload = { repository: "core-app", project: "GEN", sourceBranch: "fix/GEN-1", targetBranch: "main" };

  const found = await request("findOpenPullRequest", payload);
  assert.equal(found.pullRequest.id, 12);
  assert.deepEqual(server.calls[0].args, { repository_id: "core-app", source_branch: "fix/GEN-1", destination_branch: "main" });
  assert.equal(await request("findOpenPullRequest", { ...payload, sourceBranch: "fix/GEN-2" }), null);
  await assert.rejects(request("findOpenPullRequest", { ...payload, sourceBranch: "fix/GEN-3" }), toolError("scan_truncated", /too many open/));
  await assert.rejects(
    request("findOpenPullRequest", { ...payload, repositoryId: "missing" }),
    toolError("repository_not_configured", /adapters\.bitbucket\.mcp\.repositoryId/)
  );

  const created = await request("openPullRequest", { ...payload, title: "t".repeat(300), description: "d".repeat(12000) });
  assert.equal(created.id, 13);
  assert.equal(created.link, pullRequest.link);
  const { args } = server.calls.at(-1);
  assert.deepEqual(Object.keys(args).sort(), ["description", "destination_branch", "repository_id", "source_branch", "title"]);
  assert.equal(args.title.length, 200);
  assert.equal(args.description.length, 10000);
  assert.match(args.description, /description truncated by Exodia\]$/);
});

test("stdio servers keep working next to url servers", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "exodia-bridge-stdio-"));
  const registryFile = path.join(workspace, "registry.toml");
  const script = path.resolve("tests", "helpers", "fake-stdio-server.js");
  await writeFile(
    registryFile,
    [
      "[mcp_servers.local-tool]",
      `command = ${JSON.stringify(process.execPath)}`,
      `args = [${JSON.stringify(script)}]`,
      "[mcp_servers.local-tool.env]",
      'FAKE_MARKER = "from registry"'
    ].join("\n")
  );
  const client = createMcpClient({
    mode: "external",
    command: process.execPath,
    args: [bridgeScript, "--registry", registryFile],
    timeoutMs: 20000
  });

  assert.deepEqual(await client.request({ server: "local_tool", action: "echo", payload: { value: 1 } }), {
    echo: { value: 1 },
    marker: "from registry"
  });
  await assert.rejects(client.request({ server: "local_tool", action: "fail", payload: {} }), (error) => error.code === "MCP_TOOL_ERROR");
});
