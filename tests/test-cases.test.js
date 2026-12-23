import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

import { readChangedEntries } from "../src/process/read-change.js";
import { isTestFile, readTestCases, reviewTests } from "../src/verification/test-cases.js";
import { createTargetWorktree, git } from "./helpers/fake-claude.js";
import { createUnattendedProject, reviewerId } from "./helpers/unattended-project.js";
import { agentDoes, testDoes } from "./helpers/untrusted-work.js";

test("test files are recognized by the conventions of the common languages", () => {
  for (const file of [
    "test/convert.test.js", "src/sum.spec.ts", "src/__tests__/sum.jsx", "tests/test_sum.py", "pkg/sum_test.go",
    "src/test/java/a/SumTest.java", "Ordini.Tests/ImportiTests.cs", "OrdiniTests/Importi.cs", "spec/sum_spec.rb", "e2e/login.cy.ts"
  ]) {
    assert.equal(isTestFile(file), true, file);
  }
  for (const file of ["src/latest.js", "src/contest/list.js", "src/Request.cs", "test/fixtures/data.json", "docs/tests/how-to.md", "src/testimonials.js"]) {
    assert.equal(isTestFile(file), false, file);
  }
});

test("test cases are read in the common languages, without those that are commented out", () => {
  const names = (...lines) => readTestCases(lines.join("\n")).names;
  assert.deepEqual(names('test("adds", () => {});', "it.only('one', x);", '// test("off", x);', "/*", 'test("off", x);', "*/"), ["adds", "one"]);
  assert.deepEqual(names("test.each([", "  [1, 2]", '])("adds %i", (a) => {});'), ["adds %i"]);
  assert.deepEqual(names("def test_adds():", "    pass", "async def test_waits(client):", "# def test_off():"), ["test_adds", "test_waits"]);
  assert.deepEqual(
    names("[Fact]", "public void Adds()", "{", "  Sum(1);", "}", "[Theory]", "[InlineData(1)]", "public async Task Waits(int a)", "public void Helper()"),
    ["Adds", "Waits"]
  );
  assert.deepEqual(names("@Test", "@DisplayName(\"x\")", "void adds() {", "@Test fun `adds two`() {"), ["adds", "adds two"]);
  assert.deepEqual(names("func TestSum(t *testing.T) {", "#[test]", "fn adds() {"), ["TestSum", "adds"]);

  const skips = (text) => readTestCases(text).skips.length;
  for (const line of [
    'test.skip("adds", x);', 'it.only("adds", x);', "xit('adds', x);", 'test("adds", { skip: true }, x);', "@pytest.mark.skip", "@Disabled",
    '[Fact(Skip = "later")]', "t.Skip()", "#[ignore]", "  t.skip();"
  ]) {
    assert.equal(skips(line), 1, line);
  }
  for (const line of ['test("skips blanks", x);', "const skip = 1;", 'test("adds", { skip: false }, x);', "query.skip(10);"]) {
    assert.equal(skips(line), 0, line);
  }
});

async function createTestedWorktree() {
  const directory = await createTargetWorktree();
  await mkdir(path.join(directory, "test"));
  await writeFile(
    path.join(directory, "test", "sum.test.js"),
    ["one", "two", "three"].map((name) => `test("${name}", () => {\n  check("${name}");\n});\n`).join("\n")
  );
  await git(directory, "add", "-A");
  await git(directory, "commit", "-qm", "tests");
  const file = path.join(directory, "test", "sum.test.js");
  return {
    directory,
    file,
    edit: async (from, to) => writeFile(file, (await readFile(file, "utf8")).replace(from, to)),
    review: async () => reviewTests(directory, (await readChangedEntries(directory, ["src", "test"])).entries)
  };
}

test("a moved test file is no deleted one, a file without its cases is", async () => {
  const project = await createTestedWorktree();
  const moved = path.join(project.directory, "test", "add.test.js");
  await rename(project.file, moved);
  assert.deepEqual(await project.review(), { deleted: [], weakened: [] });

  await rename(moved, path.join(project.directory, "test", "sum.test.js.old"));
  assert.deepEqual((await project.review()).deleted, ["test/sum.test.js"]);

  await writeFile(project.file, "// nothing left\n");
  assert.deepEqual((await project.review()).deleted, ["test/sum.test.js"]);
});

test("cases that are removed or skipped are named, moved and new ones are not", async () => {
  const project = await createTestedWorktree();
  await project.edit('test("one"', 'test.skip("one"');
  await project.edit('test("two"', '// test("two"');
  await project.edit('test("three"', 'test("three again"');
  await writeFile(path.join(project.directory, "test", "more.test.js"), 'test("three", () => {});\ntest("four", () => {});\n');
  assert.deepEqual(await project.review(), {
    deleted: [],
    weakened: ["test/sum.test.js: removed or renamed: two", 'test/sum.test.js:1: skipped or limited: test.skip("one", () => {']
  });
});

const deletesTest = ['import { rmSync } from "node:fs";', 'rmSync("src/old.test.js");'];

async function createProjectWithTest(t, { scenario, overrides = {} }) {
  const project = await createUnattendedProject(t, { scenario, overrides });
  await writeFile(path.join(project.worktree, "src", "old.test.js"), 'test("the old behaviour", () => {});\ntest("another", () => {});\n');
  await git(project.worktree, "add", "-A");
  await git(project.worktree, "commit", "-qm", "an old test");
  await git(project.worktree, "push", "-q", "origin", "main");
  return project;
}

for (const [who, does] of [["the agent", agentDoes], ["a check", testDoes]]) {
  test(`a test file that ${who} deletes stops the ticket for a person`, async (t) => {
    const project = await createProjectWithTest(t, does(deletesTest));

    await project.cycle();

    const item = await project.workItems.get("WEB-1");
    assert.equal(item.status, "needs_human");
    assert.match(item.reason, /deletes tests: src\/old\.test\.js/);
    assert.equal(project.state.pullRequests.length, 0);
    assert.equal(await git(project.origin, "branch", "--format=%(refname:short)"), "main");

    await project.cycle();
    assert.equal((await project.callsOf("implementation")).length, 1, "a person decides, it is not tried again");
  });
}

test("with the setting a deleted test file is published, and the pull request says so first", async (t) => {
  const project = await createProjectWithTest(t, agentDoes(deletesTest));
  project.config.verification.allowDeletedTestFiles = true;

  await project.cycle();

  const [{ description }] = project.state.pullRequests;
  assert.match(description, /^## Look at the tests first\n\n.*\n\n- src\/old\.test\.js: deleted/);
});

test("a skipped test case does not stop the ticket, but stands at the top of the pull request", async (t) => {
  const project = await createProjectWithTest(t, agentDoes([
    'import { writeFileSync } from "node:fs";',
    'writeFileSync("src/old.test.js", \'test.skip("the old behaviour", () => {});\\n\');'
  ]));

  await project.cycle();

  const [{ description }] = project.state.pullRequests;
  assert.match(description, /^## Look at the tests first\n/);
  const top = description.slice(0, description.indexOf("# WEB-1"));
  assert.match(top, /src\/old\.test\.js: removed or renamed: another/);
  assert.match(top, /src\/old\.test\.js:1: skipped or limited: test\.skip\("the old behaviour"/);
});

test("a round of changes says in its answer which tests it weakens, and may not delete one", async (t) => {
  const project = await createProjectWithTest(t, {});
  await project.cycle();
  assert.doesNotMatch(project.state.pullRequests[0].description, /Look at the tests/);
  project.config.followUp.allowedReviewers = [reviewerId];

  await project.claude.setScenario(agentDoes([
    'import { writeFileSync } from "node:fs";',
    'writeFileSync("src/old.test.js", \'test("another", () => {});\\n\');'
  ]).scenario);
  project.comment(7, "please simplify");
  await project.cycle();
  const answers = () => project.state.comments.filter((entry) => entry.accountId === "exodia-bot").map((entry) => entry.content);
  assert.match(answers()[0], /Look at the tests: src\/old\.test\.js: removed or renamed: the old behaviour/);

  await project.claude.setScenario(agentDoes(deletesTest).scenario);
  project.comment(8, "and simpler still");
  await project.cycle();
  assert.match(answers()[1], /No change was pushed.*deletes tests: src\/old\.test\.js/);
});
