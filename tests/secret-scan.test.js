import test from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";

import { readAddedLines } from "../src/process/read-change.js";
import { findSecrets } from "../src/security/secret-scan.js";
import { createTargetWorktree, git } from "./helpers/fake-claude.js";
import { createUnattendedProject, reviewerId } from "./helpers/unattended-project.js";
import { agentDoes, testDoes } from "./helpers/untrusted-work.js";

// The key AWS uses in its documentation, and values in pieces: this repository is scanned as well.
const exampleKey = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
const random = ["q7Rk2", "ZpX9v", "Lm4Tw", "8sNc1"].join("");

const scan = (text, file = "src/a.js", options = {}) => findSecrets([{ path: file, line: 1, text }], options);

test("secrets are found by their form or by the name and the look of the value", () => {
  for (const [text, file] of [
    [`export const accessKey = "${exampleKey}";`],
    [["-----BEGIN RSA", "PRIVATE KEY-----"].join(" ")],
    [`const url = "postgres://app:${random}@db.example.invalid/x";`],
    [`"Server=db;User Id=app;Password=${random};"`],
    [`  "apiKey": "${random}",`],
    [`password => '${random}'`, "a.php"],
    [`private const string ClientSecret = @"${random}";`, "A.cs"],
    [`DB_PASSWORD=${random}`, ".env.production"],
    [`  password: ${random}  # main database`, "deploy/values.yaml"],
    [`const jwtSecret = "Tr0ub4dor&3";`]
  ]) {
    assert.equal(scan(text, file).length, 1, text.replace(random, "<random>"));
  }
});

test("names, placeholders and values that come from elsewhere are no secrets", () => {
  for (const [text, file] of [
    ["const accessKey = process.env.ACCESS_KEY;"],
    ['const token = "refresh";'],
    ['label: "Enter your password",'],
    ['passwordField: "login.form.password2"'],
    ['const API_KEY = "your-api-key-1234567890";'],
    ["const secret = `${process.env.SECRET}-1A`;"],
    ["DB_PASSWORD=${DB_PASSWORD}", ".env"],
    ["  password: {{ .Values.password }}", "a.yaml"],
    ["const tokenHeader = readToken(request, 1234567890);"],
    ["  token = readTokenFrom9Files()", "src/a.js"],
    ['const password = "https://example.invalid/reset?step=2";'],
    ["postgres://user:password@localhost/x".replace("password", "<password>")]
  ]) {
    assert.deepEqual(scan(text, file), [], text);
  }
});

test("a value that is known to be harmless can be allowed, and only that one", () => {
  const text = `const accessKey = "${exampleKey}";`;
  assert.deepEqual(scan(text, "src/a.js", { allowedValues: [exampleKey] }), []);
  assert.equal(scan(text, "src/a.js", { allowedValues: ["AKIA"] }).length, 1);
});

test("only added lines count, with their number, also in new files and in files with unusual names", async () => {
  const directory = await createTargetWorktree();
  const file = path.join(directory, "src", "sum.js");
  await writeFile(file, "one\ntwo\nthree\n");
  await git(directory, "commit", "-qam", "lines");
  await writeFile(file, "one\nTWO\nthree\nfour\n");
  await writeFile(path.join(directory, "src", "nuovo è.js"), "++ first\r\nsecond");
  await writeFile(path.join(directory, "outside.js"), "not looked at\n");
  assert.deepEqual(await readAddedLines(directory, ["src"]), [
    { path: "src/nuovo è.js", line: 1, text: "++ first\r" },
    { path: "src/nuovo è.js", line: 2, text: "second" },
    { path: "src/sum.js", line: 2, text: "TWO" },
    { path: "src/sum.js", line: 4, text: "four" }
  ]);
});

// In pieces here too: the script of the check is part of the change.
const writesKey = [
  'import { writeFileSync } from "node:fs";',
  `writeFileSync("src/remote.js", 'export const accessKey = "' + ${JSON.stringify([...exampleKey.match(/.{1,5}/g)])}.join("") + '";\\n');`
];

for (const [who, does] of [["the agent", agentDoes], ["a check", testDoes]]) {
  test(`a key that ${who} writes into the code is not published, and not repeated anywhere`, async (t) => {
    const project = await createUnattendedProject(t, does(writesKey));
    await project.cycle();
    const item = await project.workItems.get("WEB-1");
    assert.equal(item.status, "blocked");
    assert.match(item.reason, /scan failed: src\/remote\.js:1/);
    assert.doesNotMatch(JSON.stringify([item, project.events]), new RegExp(exampleKey));
    assert.equal(project.state.pullRequests.length, 0);
    assert.equal(await git(project.origin, "branch", "--format=%(refname:short)"), "main");
  });
}

test("the scan can allow the key by its value or be switched off", async (t) => {
  for (const secretScan of [{ allowedValues: [exampleKey] }, { enabled: false }]) {
    const project = await createUnattendedProject(t, agentDoes(writesKey));
    project.config.verification.secretScan = secretScan;
    await project.cycle();
    assert.equal(project.state.pullRequests.length, 1);
  }
});

test("a round of changes is scanned as well", async (t) => {
  const project = await createUnattendedProject(t);
  await project.cycle();
  project.config.followUp.allowedReviewers = [reviewerId];
  const before = await git(project.origin, "for-each-ref");
  await project.claude.setScenario(agentDoes(writesKey).scenario);
  project.comment(7, "please call the remote service");
  await project.cycle();
  assert.equal(await git(project.origin, "for-each-ref"), before);
  assert.match((await project.workItems.get("WEB-1")).reason, /scan failed: src\/remote\.js:1/);
});
