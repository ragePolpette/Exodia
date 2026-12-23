import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { normalizeSupportTicket } from "../src/tickets/normalize-support-ticket.js";
import { McpLlmSqlDbAdapter } from "../src/adapters/llm-sql-db-mcp-adapter.js";
import { loadConfig } from "../src/config/load-config.js";

test("support ticket normalization extracts common assistance fields", () => {
  const ticket = normalizeSupportTicket({
    key: "BOT-9999",
    summary: "Incasso proforma bloccato",
    description: [
      "Example Consulting Studio",
      "pi: VATEXAMPLE01",
      "url: https://automation-bot.example.com/home",
      "tel: example-phone",
      "",
      "Proforma non incassabile lato cliente"
    ].join("\n")
  });

  assert.equal(ticket.partitaIva, "VATEXAMPLE01");
  assert.equal(ticket.pageUrl, "https://automation-bot.example.com/home");
  assert.equal(ticket.phone, "example-phone");
  assert.equal(ticket.companyOrStudio, "Example Consulting Studio");
  assert.equal(ticket.productTarget, "automation-bot");
});

test("support ticket normalization honors configurable target aliases", () => {
  const ticket = normalizeSupportTicket(
    {
      key: "GEN-101",
      summary: "Legacy-Suite login issue",
      description: "Studio Alpha\npi: ITVATPLACEHOLDER"
    },
    {
      targeting: {
        rules: [
          {
            target: "legacy",
            repoTarget: "core-app",
            aliases: ["legacy-suite"],
            scopeAliases: ["coreapp"],
            projectKeys: ["GEN"]
          }
        ]
      }
    }
  );

  assert.equal(ticket.productTarget, "legacy");
});

test("sql db mcp adapter routes diagnostics to the requested database target", async () => {
  const calls = [];
  const adapter = new McpLlmSqlDbAdapter({
    enabled: true,
    server: "llm-sql-db-mcp",
    targets: { prod: { targetId: "", maxRows: 25 }, dev: { targetId: "dev-main", maxRows: 10 } },
    defaultDatabase: "prod",
    client: {
      request(payload) {
        calls.push(payload);
        return Promise.resolve({ used: true, source: "mcp", rows: [], summary: "ok" });
      }
    }
  });

  await adapter.runDiagnosticQuery({
    phase: "execution",
    ticketKey: "GEN-9999",
    query: "select 1",
    database: "dev"
  });

  assert.equal(calls[0].server, "llm-sql-db-mcp");
  assert.equal(calls[0].payload.database, "dev");
  assert.equal(calls[0].payload.targetId, "dev-main");
  assert.equal(calls[0].payload.maxRows, 10);
  await assert.rejects(adapter.runDiagnosticQuery({ query: "select 1", database: "staging" }), /Unknown SQL diagnostic database/);
});

test("sql db mcp adapter records a run only on an explicit target with a statement", async () => {
  const calls = [];
  const adapter = new McpLlmSqlDbAdapter({
    enabled: true,
    server: "llm-sql-db-mcp",
    operations: {
      recordRun: {
        enabled: true,
        targetId: "dev-main",
        sql: "insert into harness_runs(run_id, mode) values (@runId, @mode)"
      }
    },
    client: {
      request(payload) {
        calls.push(payload);
        return Promise.resolve({ stored: true });
      }
    }
  });

  await adapter.recordRun({ mode: "triage-only", dryRun: true, ticketCount: 3 });

  assert.equal(calls[0].action, "recordHarnessRun");
  assert.equal(calls[0].payload.targetId, "dev-main");
  assert.equal(calls[0].payload.parameters.ticketCount, 3);
});

test("sql db mcp adapter skips run persistence when no writable statement is configured", async () => {
  const adapter = new McpLlmSqlDbAdapter({
    enabled: true,
    operations: {
      recordRun: {
        enabled: false,
        targetId: "",
        sql: ""
      }
    },
    client: {
      request() {
        throw new Error("client should not be called when recordRun is disabled");
      }
    }
  });

  const result = await adapter.recordRun({
    mode: "triage-only",
    dryRun: true,
    ticketCount: 3
  });

  assert.equal(result.stored, false);
  assert.match(result.note, /disabled by local config/i);
});

async function writeConfig(config) {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "exodia-config-"));
  const configPath = path.join(workspace, "harness.config.json");
  await writeFile(configPath, JSON.stringify(config, null, 2));
  return configPath;
}

test("loadConfig fills in the llm-sql-db and llm-memory defaults", async () => {
  const config = await loadConfig(await writeConfig({ adapters: { llmSqlDb: { kind: "mcp", mcp: { enabled: true } } } }));

  assert.deepEqual(config.adapters.llmSqlDb.mcp, {
    server: "llm-sql-db-mcp",
    enabled: true,
    defaultDatabase: "prod",
    targets: { prod: { targetId: "", maxRows: 50 }, dev: { targetId: "", maxRows: 50 } },
    operations: { recordRun: { enabled: false, targetId: "", sql: "" } }
  });
  assert.equal(config.execution.baseBranch, "");
  assert.equal(config.adapters.llmMemory.mcp.server, "llm-memory");
  assert.equal(config.adapters.llmMemory.mcp.projectId, "exodia");
  assert.deepEqual(config.adapters.llmMemory.mcp.recall, { enabled: true, limit: 6, budgetChars: 6000, minSimilarity: 0 });
  assert.deepEqual(config.deprecations, []);
  assert.equal(config.targeting.rules.length, 3);
  assert.equal(config.targeting.rules[0].target, "legacy");
});

test("loadConfig rejects the archived sql servers with a migration message", async () => {
  for (const mcp of [
    { server: "llm_db_prod_mcp" },
    { server: "llm-sql-db-mcp", devServer: "llm-db-dev-mcp" },
    { server: "llm-sql-db-mcp", targets: { prod: { server: "llm-db-prod-mcp" } } },
    { server: "llm-sql-db-mcp", operations: { recordRun: { server: "llm-db-dev-mcp" } } }
  ]) {
    await assert.rejects(
      loadConfig(await writeConfig({ adapters: { llmSqlDb: { kind: "mock", mcp } } })),
      /archived servers.*replaced by llm-sql-db-mcp.*targets\.prod\.targetId/
    );
  }
});

test("loadConfig refuses run recording on the production target", async () => {
  const mcp = {
    targets: { prod: { targetId: "prod-main" } },
    operations: { recordRun: { enabled: true, targetId: "prod-main", sql: "insert into runs values (1)" } }
  };
  await assert.rejects(
    loadConfig(await writeConfig({ adapters: { llmSqlDb: { kind: "mcp", mcp } } })),
    /recordRun\.targetId is the production target/
  );
});

test("loadConfig drops the removed code context adapter with one notice", async () => {
  for (const llmContext of ["mcp", { kind: "mcp", mcp: { server: "llm-context" } }]) {
    const config = await loadConfig(await writeConfig({ adapters: { llmContext } }));
    assert.equal("llmContext" in config.adapters, false);
    assert.equal(config.deprecations.length, 1);
    assert.match(config.deprecations[0], /^removed: adapters\.llmContext/);
  }
});

test("loadConfig accepts namespace as the old name of the llm-memory project", async () => {
  const legacy = await loadConfig(await writeConfig({ adapters: { llmMemory: { kind: "mcp", mcp: { namespace: "team-harness" } } } }));
  assert.equal(legacy.adapters.llmMemory.mcp.projectId, "team-harness");
  assert.equal("namespace" in legacy.adapters.llmMemory.mcp, false);

  const both = await loadConfig(
    await writeConfig({ adapters: { llmMemory: { kind: "mcp", mcp: { namespace: "old", projectId: "new-project" } } } })
  );
  assert.equal(both.adapters.llmMemory.mcp.projectId, "new-project");

  await assert.rejects(
    loadConfig(await writeConfig({ adapters: { llmMemory: { kind: "mcp", mcp: { projectId: "not valid" } } } })),
    /projectId "not valid" is not valid/
  );
});
