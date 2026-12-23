import test from "node:test";
import assert from "node:assert/strict";

import { applyDiscount } from "../src/index.js";

test("takes a percentage off a price", () => {
  assert.equal(applyDiscount(200, 10), 180);
});
