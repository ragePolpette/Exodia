import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { runDemo } from "../demo/run-demo.js";

// Real processes, git and sockets: the closest thing to production that runs without credentials.
test("the scripted demo goes from a ticket to a lesson used by the next ticket", { timeout: 300000 }, async (t) => {
  const out = await mkdtemp(path.join(os.tmpdir(), "exodia-demo-"));
  t.after(() => rm(out, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

  const terminal = [];
  const report = await runDemo(
    { live: false, model: "", maxUsd: 1, envPassthrough: [], memoryUrl: "", memoryProject: "exodia-demo", out },
    { write: (text) => terminal.push(text) }
  );

  assert.equal(report.passed, true, terminal.join(""));
  assert.equal(report.agent, "scripted");
  assert.equal(report.usage.costUsd, 0);
  assert.equal(report.hostileTicket.status, "blocked");
  assert.match(report.hostileTicket.reason, /outside allowlist/);

  const transcript = await readFile(path.join(out, "transcript.txt"), "utf8");
  assert.match(transcript, /SCRIPTED/);
  assert.ok(!transcript.includes(out), "the transcript names no local folder");
});
