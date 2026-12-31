import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { InteractionService } from "../src/interaction/interaction-service.js";
import { InteractionStore } from "../src/interaction/interaction-store.js";

const ticket = { key: "WEB-1", projectKey: "WEB", summary: "Broken" };
// Exodia and its reviewer use the same account: only the text tells their comments apart.
const accountId = "712020:ann";

/** A ticket whose comments are kept in memory; `failure` is thrown instead of, or after, posting. */
async function createTicket() {
  const comments = [];
  const jira = { failure: null, isLost: false };
  const post = (text) => {
    const id = `${comments.length + 1}`;
    comments.push({ source: "ticket", externalId: id, text, authorId: accountId, respondedAt: new Date(Date.now() + comments.length).toISOString() });
    return { commentId: id, sentAt: comments.at(-1).respondedAt, ticketKey: ticket.key };
  };
  const directory = await mkdtemp(path.join(os.tmpdir(), "exodia-ticket-"));
  const store = new InteractionStore(path.join(directory, "interactions.json"));
  const service = new InteractionService({
    config: { enabled: true, destinations: ["ticket"], allowedResponders: [accountId], maxQuestionsPerTicket: 3 },
    store,
    jiraAdapter: {
      postInteractionQuestion: async (_ticket, _interaction, body) => {
        if (jira.failure && jira.isLost) {
          throw jira.failure;
        }
        const state = post(body);
        if (jira.failure) {
          throw jira.failure;
        }
        return state;
      },
      listInteractionResponses: async () => {
        if (jira.isUnreadable) {
          throw new Error("not readable");
        }
        return comments;
      }
    }
  });
  const ask = () => service.requestClarification({ phase: "candidate_approval", ticket, question: "Approve?", reason: "test" });
  return { comments, jira, post, store, service, ask, prepare: () => service.prepareTickets([ticket]) };
}

const unclear = () => Object.assign(new Error("no answer"), { code: "MCP_TOOL_ERROR", toolCode: "outcome_unknown" });
const questions = (comments) => comments.filter(({ text }) => text.includes("Clarification required"));

test("Exodia's own comments are never the answer, not even one that lost its marker", async () => {
  const { comments, post, ask, prepare } = await createTicket();
  await ask();
  comments[0].text = "approve";
  post("[Exodia][Interaction another-one] approve");
  post("[Exodia] approve");
  assert.equal((await prepare()).pending.length, 1);
  post("**/exodia approve**");
  assert.equal((await prepare()).resolved[0].response.externalId, "4");
});

test("a question that may not have arrived is looked up, and asked once", async () => {
  const arrived = await createTicket();
  arrived.jira.failure = unclear();
  const asked = await arrived.ask();
  assert.equal(asked.transportState.ticket.commentId, "1");
  assert.equal(asked.transportState.ticket.unconfirmed, undefined);

  const lost = await createTicket();
  Object.assign(lost.jira, { failure: unclear(), isLost: true, isUnreadable: true });
  const { id } = await lost.ask();
  assert.equal((await lost.prepare()).pending.length, 1);
  assert.equal((await lost.store.list())[0].transportState.ticket.unconfirmed, true);
  Object.assign(lost.jira, { failure: null, isLost: false, isUnreadable: false });
  lost.service.dryRun = true;
  await lost.prepare();
  assert.equal(questions(lost.comments).length, 0, "a dry run writes nothing");
  lost.service.dryRun = false;
  await lost.prepare();
  await lost.prepare();
  assert.equal(questions(lost.comments).length, 1);
  assert.ok(lost.comments[0].text.includes(`[Interaction ${id}]`), "under the same id");
  lost.post("/exodia approve");
  assert.equal((await lost.prepare()).resolved.length, 1);

  const refused = await createTicket();
  Object.assign(refused.jira, { failure: Object.assign(new Error("no"), { code: "MCP_TOOL_ERROR", toolCode: "http_400" }), isLost: true });
  assert.equal(await refused.ask(), null, "a clear refusal is no question");
});
