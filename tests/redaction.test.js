import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";

import { redactText } from "../src/security/redaction.js";
import { buildRuntimeDiagnostics } from "../src/agent-runtime/runtime-diagnostics.js";
import { resolveSensitiveScanConfig, scanWorkspace } from "../src/security/public-hygiene.js";

const fakeOpenAiKey = ["sk", "proj", "A1b2C3d4E5f6G7h8I9j0K1l2"].join("-");
const fakeAwsKey = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
const fakeAtlassianToken = ["ATATT", "3xFfGF0abcdefghijklmnopqrstuvwxyz0123456789"].join("");
const fakeBitbucketToken = ["ATBB", "abcdefghijklmnopqrstuvwxyz012345"].join("");

test("redaction covers API keys, bearer tokens, cloud keys, Atlassian tokens and emails", () => {
  const input = [
    `OPENAI_API_KEY=${fakeOpenAiKey}`,
    "Authorization: Bearer abc.def.ghi-jkl_mno",
    `aws=${fakeAwsKey}`,
    `jira=${fakeAtlassianToken}`,
    `bitbucket=${fakeBitbucketToken}`,
    "owner=jane.doe@example.com"
  ].join("\n");

  const output = redactText(input);

  for (const secret of [fakeOpenAiKey, "abc.def.ghi-jkl_mno", fakeAwsKey, fakeAtlassianToken, fakeBitbucketToken, "jane.doe@example.com"]) {
    assert.ok(!output.includes(secret), `${secret} leaked`);
  }
  assert.match(output, /Authorization: Bearer \[redacted:secret\]/);
  assert.match(output, /owner=\[redacted:email\]/);
});

test("the decimals of a computed number are not a phone number", () => {
  const text = "3 x 0.1 is 0.30000000000000004, -1.2000000000000002 before";
  assert.equal(redactText(text), text);

  for (const phone of ["+39 333 1234567", "02.123456789", "3331234567", "0039 0212345678", "00390212345678901"]) {
    assert.match(redactText(`call ${phone} now`), /\[redacted:phone\]/);
  }
});

test("digits in a path, an identifier or a date are not a phone number", () => {
  for (const text of [
    "/var/exodia/data/runs/20261223101010/summary.json",
    "C:\\work\\20261223101010\\summary.json",
    "data/logs/2026-12-23/run-20261223-101010.jsonl",
    "exodia-00000000-0000-4000-8000-000000000001",
    "refs/exodia/backup/20261223101010-feat/WEB-123456789",
    "src/12345678901/a.js",
    "finished on 2026-12-23 10:10",
    "build_1234567890"
  ]) {
    assert.equal(redactText(text), text);
  }
  for (const text of ["Tel/3331234567", "tel.3331234567", "phone=3331234567", "cell:+39-333-1234567", "333/1234567890", "(3331234567)", "IT12345678901", "P.IVA 12345678901"]) {
    assert.match(redactText(text), /\[redacted:(?:phone|tax-id)\]/, text);
  }
});

test("runtime diagnostics redact stdout and stderr tails before they reach artifacts", () => {
  const diagnostics = buildRuntimeDiagnostics({
    message: `failed with key ${fakeOpenAiKey}`,
    args: ["--token", fakeAtlassianToken],
    stdout: `${"x".repeat(5000)} leaked ${fakeOpenAiKey}`,
    stderr: `Authorization: Bearer supersecretvalue123 for ops@example.com`
  });

  const serialized = JSON.stringify(diagnostics);
  assert.ok(!serialized.includes(fakeOpenAiKey));
  assert.ok(!serialized.includes(fakeAtlassianToken));
  assert.ok(!serialized.includes("supersecretvalue123"));
  assert.ok(!serialized.includes("ops@example.com"));
  assert.ok(diagnostics.stdoutTail.length <= 4000);
});

test("public hygiene scan keeps secret patterns even when config passes empty lists", async () => {
  assert.ok(resolveSensitiveScanConfig({ forbiddenRegexPatterns: [] }).forbiddenRegexPatterns.length > 0);

  const workspace = await mkdtemp(path.join(os.tmpdir(), "exodia-hygiene-defaults-"));
  await mkdir(path.join(workspace, "src"));
  await writeFile(path.join(workspace, "src", "config.js"), `export const key = "${fakeAwsKey}";\n`);

  const result = await scanWorkspace(workspace, {
    enabled: true,
    includePaths: ["src"],
    forbiddenRegexPatterns: [],
    exampleFiles: [{ path: "missing.json", jsonFieldPolicies: [] }]
  });

  assert.ok(result.issues.some((issue) => issue.type === "forbidden_pattern" && issue.filePath === "src/config.js"));
});

test("pull request descriptions redact runtime evidence lists", async () => {
  const { ExecutionAgent } = await import("../src/agents/execution-agent.js");
  const agent = new ExecutionAgent({
    bitbucketAdapter: {},
    executionConfig: {},
    verificationConfig: {},
    securityConfig: {},
    runtimePromptConfig: {}
  });

  const description = agent.buildPullRequestDescription({
    scopedTicket: { key: "GEN-1", summary: "Leak check" },
    analysisArtifact: { proposedFix: { steps: [`export KEY=${fakeOpenAiKey}`] } },
    implementationExtras: {
      changedFiles: ["src/app.js"],
      verificationResults: ["curl -H 'Authorization: Bearer abcdefghijklmnop' failed"]
    }
  });

  assert.ok(!description.includes(fakeOpenAiKey));
  assert.ok(!description.includes("abcdefghijklmnop"));
});
