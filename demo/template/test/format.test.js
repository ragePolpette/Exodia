import test from "node:test";
import assert from "node:assert/strict";

import { formatAmount } from "../src/index.js";

test("prints two decimals", () => {
  assert.equal(formatAmount(12.5), "EUR 12.50");
});
