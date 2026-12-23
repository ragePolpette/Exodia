import { readFile } from "node:fs/promises";
import path from "node:path";
import { runGit } from "../process/run-git.js";

// Conventions of the common languages. Whatever they miss is not lost: the reviewer sees the diff.
const codeFile = /\.(?:[cm]?[jt]sx?|vue|py|rb|php|java|kts?|groovy|scala|cs|fs|vb|go|rs|swift|dart|exs?|cc?|cpp|mm?|feature)$/i;
const testDirectory = /(?:^|[/._-])(?:tests?|specs?|e2e|cypress|__tests__)\//i;
const testDirectoryInCamelCase = /[a-z0-9](?:Tests?|Specs?)\//;
const testName = /(?:^|[._-])(?:tests?|specs?|e2e|cy)$|^tests?[._-]/i;
const testNameInCamelCase = /[a-z0-9](?:Tests?|TestCase|Specs?|IT)$/;

const calledCase = /\b(?:test|it|specify|scenario|example)(?:\.\w+)*(?:\s*\(\s*|\s+)(["'`])((?:\\.|(?!\1).)+)\1/g;
const caseOfTable = /\)\s*\(\s*(["'`])((?:\\.|(?!\1).)+)\1\s*,/g;
const namedCase = /\b(?:def|func|function|fun)\s+(test\w*)\s*\(/gi;
const describedCase = /^\s*Scenario(?: Outline| Template)?:\s*(.+)/g;
const attributes = /^\s*(?:(?:\[[^\]]*\]|#\[[^\]]*\]|@\w+(?:\([^)]*\))?)\s*)+/;
const caseAttribute = /[[@](?:\w+::)?(?:Fact|Theory|Test|TestCase|TestCaseSource|TestMethod|DataTestMethod|ParameterizedTest|RepeatedTest)\b/i;
const methodName = /(?:`([^`]+)`|(\w+))\s*(?:<[^>]*>)?\s*\(/;
const comment = /^\s*(?:\/\/|\*|#(?!\[)|--)/;

const skippedCase = new RegExp(
  [
    String.raw`\b(?:test|it|describe|context|suite|t|ctx|this)(?:\.\w+)*\.(?:skip|skipIf|todo|fixme|failing|only)\b`,
    String.raw`\b(?:x|f)(?:it|test|describe|context)\s*\(`,
    String.raw`[{,]\s*(?:skip|todo|only)\s*:(?!\s*false\b)`,
    String.raw`\bpytest\.(?:mark\.)?(?:skip|skipif|xfail)\b`,
    String.raw`\b(?:unittest\.skip|self\.skipTest|markTestSkipped|XCTSkip)`,
    String.raw`[[@](?:Disabled|Ignore|Explicit|Pending)\b`,
    String.raw`\bSkip\s*=\s*"`,
    String.raw`\bAssert\.(?:Ignore|Inconclusive)\b`,
    String.raw`\bt\.Skip(?:f|Now)?\(`,
    String.raw`#\[ignore\b`
  ].join("|")
);

export function isTestFile(filePath) {
  if (!codeFile.test(filePath)) {
    return false;
  }
  const name = path.posix.basename(filePath).replace(codeFile, "");
  return (
    testDirectory.test(filePath) ||
    testDirectoryInCamelCase.test(filePath) ||
    testName.test(name) ||
    testNameInCamelCase.test(name)
  );
}

/** The lines that count: a case that is commented out does not run. */
function listActiveLines(content) {
  let inComment = false;
  return content.split(/\r?\n/).map((text, index) => {
    const opens = !inComment && /^\s*\/\*/.test(text);
    const isActive = !inComment && !opens && !comment.test(text);
    inComment = (inComment || opens) && !text.includes("*/");
    return { line: index + 1, text: isActive ? text : "" };
  });
}

/** The names of the test cases of a file, and its lines that skip some or run only some. */
export function readTestCases(content) {
  const names = [];
  const skips = [];
  let expectsMethod = false;
  for (const { line, text } of listActiveLines(content)) {
    for (const pattern of [calledCase, caseOfTable]) {
      names.push(...[...text.matchAll(pattern)].map((match) => match[2]));
    }
    for (const pattern of [namedCase, describedCase]) {
      names.push(...[...text.matchAll(pattern)].map((match) => match[1].trim()));
    }

    const [marks = ""] = attributes.exec(text) ?? [];
    const rest = text.slice(marks.length);
    expectsMethod ||= caseAttribute.test(marks);
    const method = expectsMethod && methodName.exec(rest);
    if (method) {
      const name = method[1] ?? method[2];
      if (!names.includes(name)) {
        names.push(name);
      }
      expectsMethod = false;
    }

    if (skippedCase.test(text)) {
      skips.push({ line, text: text.trim() });
    }
  }
  return { names, skips };
}

/** What is in `left` more often than in `right`. */
function subtract(left, right, keyOf) {
  const remaining = right.map(keyOf);
  return left.filter((entry) => {
    const index = remaining.indexOf(keyOf(entry));
    if (index === -1) {
      return true;
    }
    remaining.splice(index, 1);
    return false;
  });
}

/**
 * What a change takes away from the tests. `deleted` are test files that are gone, or that are left
 * without the cases they had; `weakened` are cases that were removed or are skipped now.
 */
export async function reviewTests(workspaceRoot, entries) {
  const deleted = [];
  const before = [];
  const after = [];
  const skips = [];
  for (const entry of entries) {
    const wasTest = entry.status !== "A" && isTestFile(entry.from);
    const isTest = entry.status !== "D" && isTestFile(entry.path);
    if (wasTest && !isTest) {
      deleted.push(entry.from);
      continue;
    }
    if (!isTest) {
      continue;
    }
    const old = readTestCases(wasTest ? await runGit(workspaceRoot, ["show", `HEAD:${entry.from}`], { raw: true }) : "");
    const now = readTestCases(await readFile(path.join(workspaceRoot, entry.path), "utf8"));
    if (old.names.length > 0 && now.names.length === 0) {
      deleted.push(entry.from);
      continue;
    }
    before.push(...old.names.map((name) => ({ name, path: entry.path })));
    after.push(...now.names.map((name) => ({ name })));
    skips.push(...subtract(now.skips, old.skips, ({ text }) => text).map((skip) => ({ ...skip, path: entry.path })));
  }
  return {
    deleted,
    weakened: [
      ...subtract(before, after, ({ name }) => name).map(({ name, path: file }) => `${file}: removed or renamed: ${name}`),
      ...skips.map(({ line, text, path: file }) => `${file}:${line}: skipped or limited: ${text}`)
    ]
  };
}
