import test from "node:test";
import assert from "node:assert/strict";

import { createMemoryRecord, normalizeMemoryRecord } from "../src/contracts/memory-record.js";

const decision = {
  ticket_key: "SHOP-1",
  project_key: "SHOP",
  repo_target: "invoice-kit",
  status_decision: "feasible",
  confidence: 0.9
};

test("a record accepts the product targets of any configuration", () => {
  const record = createMemoryRecord({ ...decision, product_target: "invoice-kit" });
  assert.equal(record.product_target, "invoice-kit");
  assert.equal(normalizeMemoryRecord(record).product_target, "invoice-kit");
});

test("a record refuses a product target that is not a short line of text", () => {
  for (const target of ["", "two\nlines", "x".repeat(101), 7]) {
    assert.throws(() => createMemoryRecord({ ...decision, product_target: target }), /Invalid product target/);
  }
});
