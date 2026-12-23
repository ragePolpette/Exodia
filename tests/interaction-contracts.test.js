import test from "node:test";
import assert from "node:assert/strict";

import {
  isAuthorizedResponder,
  normalizeInteractionResponse,
  parseInteractionCommand,
  resolveApprovalDecision
} from "../src/interaction/interaction-contracts.js";

test("approval decisions require an anchored explicit command", () => {
  assert.equal(resolveApprovalDecision("/exodia approve"), "approved");
  assert.equal(resolveApprovalDecision("  /Exodia   reject not now"), "rejected");
  assert.equal(resolveApprovalDecision("approve"), "approved");
  assert.equal(resolveApprovalDecision("Reject, wrong repository"), "rejected");
  assert.equal(resolveApprovalDecision("ok"), "");
  assert.equal(resolveApprovalDecision("go"), "");
  assert.equal(resolveApprovalDecision("yes"), "");
  assert.equal(resolveApprovalDecision("no"), "");
  assert.equal(resolveApprovalDecision("approved"), "");
  assert.equal(resolveApprovalDecision("I would approve this"), "");
  assert.equal(resolveApprovalDecision("please /exodia approve"), "");
  assert.equal(resolveApprovalDecision("/exodia answer approve"), "");
});

test("a command may be emphasized and follow one mention, but not a quote or other words", () => {
  for (const text of ["**/exodia approve**", "`/exodia approve`", "@exodia /exodia approve", "[~accountid:712020:abc] /exodia approve", "[@Exodia Bot](https://example.invalid/people/1), **/exodia approve**", "**approve**", "_approve_ thanks"]) {
    assert.equal(resolveApprovalDecision(text), "approved", text);
  }
  for (const text of ["> /exodia approve", "> **approve**", "@one @two /exodia approve", "@exodia approve", "he said /exodia approve", "/exodia approved", "**approved**"]) {
    assert.equal(resolveApprovalDecision(text), "", text);
  }
  assert.equal(parseInteractionCommand("**/exodia answer** use *core*").body, "use *core*");
  assert.equal(parseInteractionCommand("/exodia answer **core-app**").body, "**core-app**");
});

test("answer commands expose the body without the prefix", () => {
  assert.deepEqual(parseInteractionCommand("/exodia answer the repo is core-app"), {
    command: "answer",
    body: "the repo is core-app"
  });
  assert.equal(parseInteractionCommand("plain clarification").command, "");
});

test("responder authorization matches ids, a display name only outside tickets when nothing better is known, and denies by default", () => {
  const response = normalizeInteractionResponse(
    {
      text: "/exodia approve",
      author: { accountId: "557058:abc", emailAddress: "Lead@Example.invalid", displayName: "Team Lead" },
      created: "2099-01-01T00:00:00.000Z"
    },
    "ticket"
  );

  assert.equal(isAuthorizedResponder(response, []), false);
  assert.equal(isAuthorizedResponder(response, undefined), false);
  assert.equal(isAuthorizedResponder(response, ["557058:abc"]), true);
  assert.equal(isAuthorizedResponder(response, ["lead@example.invalid"]), true);
  assert.equal(isAuthorizedResponder(response, ["team lead"]), false, "anybody can call himself Team Lead");
  assert.equal(isAuthorizedResponder({ ...response, source: "slack" }, ["team lead"]), false, "the account decides");
  assert.equal(isAuthorizedResponder({ author: "Team Lead", source: "ticket" }, ["team lead"]), false, "never in a ticket");
  assert.equal(isAuthorizedResponder({ author: "Team Lead", source: "slack" }, ["team lead"]), true, "the source sends no account");
  assert.equal(isAuthorizedResponder({ author: "Team Lead" }, ["team lead"]), true, "the source sends no account");
  assert.equal(isAuthorizedResponder({ author: "lead@example.invalid" }, ["lead@example.invalid"]), false);
  assert.equal(isAuthorizedResponder({ author: "557058:0a1b2c3d" }, ["557058:0a1b2c3d"]), false);
  assert.equal(isAuthorizedResponder(response, ["someone-else"]), false);
});

test("unparsable response timestamps are not replaced with the current time", () => {
  const response = normalizeInteractionResponse({ text: "hello", respondedAt: "yesterday-ish" }, "ticket");
  assert.equal(response.respondedAt, "");
});

test("slack epoch timestamps are parsed instead of rejected", () => {
  const response = normalizeInteractionResponse({ text: "hello", ts: "1711533600.000100", user: "U123" }, "slack");
  assert.equal(response.respondedAt, "2024-03-27T10:00:00.000Z");
  assert.equal(response.author, "U123");
});
