import test from "node:test";
import assert from "node:assert/strict";

import { extractPathHints } from "../src/targeting/path-hints.js";
import { TicketMapper } from "../src/targeting/ticket-mapper.js";

test("TicketMapper finds the product target from text, then from the project key", () => {
  const mapper = new TicketMapper();
  const cases = [
    [{ key: "X-1", summary: "Workflow bot registration issue" }, "automation-bot", "automation-suite"],
    [{ key: "X-2", summary: "Legacy suite profile issue" }, "legacy", "core-app"],
    [{ key: "X-3", summary: "Public portal invoice validation error" }, "public-app", "public-web"],
    [{ key: "WEB-10", projectKey: "WEB", summary: "Errore salvataggio documento" }, "public-app", "public-web"]
  ];
  for (const [ticket, productTarget, repoTarget] of cases) {
    const mapping = mapper.mapTicketToCodebase(ticket);
    assert.equal(mapping.productTarget, productTarget, ticket.summary);
    assert.equal(mapping.repoTarget, repoTarget, ticket.summary);
    assert.equal(mapping.inScope, true);
  }
});

test("a ticket that names no repository gets the one of its rule", () => {
  const ticket = { key: "WEB-10", projectKey: "WEB", summary: "Total is wrong", repoTarget: "UNKNOWN" };
  assert.equal(new TicketMapper().mapTicketToCodebase(ticket).repoTarget, "public-web");
});

test("TicketMapper leaves unmatched tickets out of scope", () => {
  const mapping = new TicketMapper().mapTicketToCodebase({ key: "ZZZ-1", summary: "Printer is jammed" });
  assert.equal(mapping.productTarget, "unknown");
  assert.equal(mapping.repoTarget, "UNKNOWN");
  assert.equal(mapping.inScope, false);
  assert.equal(mapping.confidence, 0.12);
});

test("TicketMapper gives explicit ticket fields precedence over the rules", () => {
  const targeting = {
    rules: [{ target: "legacy", repoTarget: "core-app", area: "core", inScope: true, feasibility: "feasible", projectKeys: ["GEN"] }]
  };
  const mapping = new TicketMapper({ targeting }).mapTicketToCodebase({
    key: "GEN-1",
    projectKey: "GEN",
    summary: "Import fails",
    repoTarget: "import-service",
    contextMapping: { area: "imports", confidence: 0.91, blockers: ["waiting for schema"] }
  });
  assert.equal(mapping.productTarget, "legacy");
  assert.equal(mapping.repoTarget, "import-service");
  assert.equal(mapping.area, "imports");
  assert.equal(mapping.confidence, 0.91);
  assert.deepEqual(mapping.blockers, ["waiting for schema"]);
});

test("extractPathHints recognizes repo-relative paths of any stack", () => {
  assert.deepEqual(
    extractPathHints([
      "Crash in src/billing/invoice.py, see also public-web\\api\\InvoiceController.cs",
      "app/Models/User.rb and main.go",
      42
    ]),
    ["src/billing/invoice.py", "public-web/api/InvoiceController.cs", "app/Models/User.rb", "main.go"]
  );
});

test("extractPathHints ignores prose, urls, absolute paths and traversal", () => {
  assert.deepEqual(
    extractPathHints([
      "read and/or write at 10/12/2025, version 1.2.3",
      "https://example.invalid/browse/file.js",
      "C:\\work\\app\\secret.cs and /etc/app/config.yml",
      "../../outside/file.js"
    ]),
    []
  );
});

test("extractPathHints removes duplicates and honors the limit", () => {
  const values = ["a/one.js a/one.js a/two.js a/three.js"];
  assert.deepEqual(extractPathHints(values, { limit: 2 }), ["a/one.js", "a/two.js"]);
});
