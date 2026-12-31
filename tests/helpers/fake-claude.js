import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const fakeScript = fileURLToPath(new URL("../fixtures/claude-code/fake-claude.mjs", import.meta.url));

export const phaseOutputs = {
  analysis: {
    status: "proposal_ready",
    summary: "sum subtracts",
    feasibility: "feasible",
    confidence: 0.9,
    productTarget: "public-app",
    repoTarget: "public-web",
    area: "math",
    proposedFix: { summary: "Add instead of subtracting", steps: ["Edit src/sum.js"], risks: [], assumptions: [] },
    verificationPlan: { summary: "Run tests", checks: ["npm test"], successCriteria: ["green"], maxVerificationLoops: 2 },
    questions: []
  },
  audit: { verdict: "approved", summary: "ok", confidence: 0.9, issues: [], refinementRequests: [], questions: [] },
  implementation: {
    status: "completed",
    summary: "done",
    changedFiles: ["src/sum.js"],
    verificationResults: ["npm test: pass"],
    verificationPlan: { summary: "", checks: [], successCriteria: [], maxVerificationLoops: 2 },
    questions: [],
    followUp: []
  },
  implementation_verification: {
    status: "passed",
    summary: "diff is right",
    confidence: 0.9,
    issues: [],
    verificationResults: [],
    followUp: [],
    questions: []
  }
};

/** Creates a private copy of the fake CLI; a fresh path also bypasses the per-process capability cache. */
export async function createFakeClaude(scenario = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "exodia-fake-claude-"));
  const command = path.join(directory, "claude.mjs");
  const defaults = Object.fromEntries(Object.entries(phaseOutputs).map(([phase, output]) => [phase, { output }]));
  const setScenario = (next) =>
    writeFile(
      path.join(directory, "scenario.json"),
      JSON.stringify({ ...next, phases: { ...defaults, ...next.phases } })
    );
  await copyFile(fakeScript, command);
  await setScenario(scenario);

  return {
    command,
    setScenario,
    async calls() {
      const raw = await readFile(path.join(directory, "calls.jsonl"), "utf8").catch(() => "");
      return raw.split("\n").filter(Boolean).map((line) => JSON.parse(line));
    }
  };
}

export async function git(cwd, ...args) {
  const { stdout } = await execFileAsync(
    "git",
    ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "core.autocrlf=false", ...args],
    { cwd, windowsHide: true }
  );
  return stdout.trim();
}

export async function createTargetWorktree() {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), "exodia-target-")));
  await mkdir(path.join(directory, "src"));
  await writeFile(path.join(directory, "src", "sum.js"), "export const sum = (a, b) => a - b;\n");
  await git(directory, "init", "-q", "-b", "main");
  await git(directory, "add", "-A");
  await git(directory, "commit", "-qm", "init");
  return directory;
}

export function argValue(args, name) {
  return args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
}
