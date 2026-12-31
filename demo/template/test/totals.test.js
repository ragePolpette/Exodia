import test from "node:test";
import assert from "node:assert/strict";

import { invoiceTotal } from "../src/index.js";

test("adds up the lines of an invoice", () => {
  assert.equal(invoiceTotal([{ unitPrice: 10, quantity: 2 }, { unitPrice: 5, quantity: 1 }]), 25);
});

test("an empty invoice is zero", () => {
  assert.equal(invoiceTotal([]), 0);
});
