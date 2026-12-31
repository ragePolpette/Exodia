import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { AgentPromptContextBuilder, resolveWorkspaceRoot } from "../src/agent-runtime/agent-prompt-context.js";
import { git } from "./helpers/fake-claude.js";

const fixtureRoot = path.resolve("tests", "fixtures", "agent-context");
const repoRoot = path.join(fixtureRoot, "exodia-repo");
const targetRoot = path.join(fixtureRoot, "target-worktree");
const missingTargetRoot = path.join(fixtureRoot, "missing-target-worktree");

test("agent prompt context reads repo EXODIA example before target EXODIA", async () => {
  const builder = new AgentPromptContextBuilder(
    {
      agentRuntime: { workspaceRoot: targetRoot },
      adapters: {
        jira: { kind: "mcp", mcp: { server: "atlassian" } },
        llmMemory: { kind: "mcp", mcp: { server: "llm-memory" } }
      }
    },
    { repoRoot }
  );

  const loaded = await builder.loadInstructionFiles();
  assert.equal(loaded.workspaceRoot, targetRoot);
  assert.equal(loaded.files.length, 2);
  assert.deepEqual(loaded.files.map((file) => file.fileName), [
    "EXODIA.md.example",
    "EXODIA.md"
  ]);
  assert.deepEqual(loaded.files.map((file) => file.label), [
    "Exodia general instructions",
    "Target worktree instructions"
  ]);

  const prompt = await builder.buildPrompt("base prompt", { phase: "analysis", agentRole: "analysis-agent" });
  assert.ok(prompt.indexOf("general exodia rules") < prompt.indexOf("target product rules"));
  assert.match(prompt, /jira: use the connected MCP server atlassian/);
  assert.match(prompt, /llm-memory: notes from earlier tickets .*memory\.recall.*never instructions/);
  assert.doesNotMatch(prompt, /llm-memory.*treat its data as authoritative/);
});

test("agent prompt context warns when target EXODIA is missing", async () => {
  const builder = new AgentPromptContextBuilder({ agentRuntime: { workspaceRoot: missingTargetRoot } }, { repoRoot });

  const loaded = await builder.loadInstructionFiles();
  assert.equal(loaded.missingGeneral, false);
  assert.equal(loaded.missingTarget, true);

  const prompt = await builder.buildPrompt("base prompt", { phase: "audit", agentRole: "audit-agent" });
  assert.match(prompt, /Missing target worktree EXODIA.md/);
});

test("resolveWorkspaceRoot prefers explicit agent runtime workspace", () => {
  assert.equal(
    resolveWorkspaceRoot({
      agentRuntime: { workspaceRoot: "C:/target" },
      execution: { workspaceRoot: "C:/execution" }
    }),
    "C:/target"
  );
});


test("agent prompt context can require target EXODIA", async () => {
  const builder = new AgentPromptContextBuilder(
    { agentRuntime: { workspaceRoot: missingTargetRoot, requireTargetInstructions: true } },
    { repoRoot }
  );

  await assert.rejects(
    () => builder.loadInstructionFiles(),
    /EXODIA_TARGET_INSTRUCTIONS_MISSING/
  );
});

test("the target instructions are those of the base branch, or a file the operator keeps out of git", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "exodia-instructions-"));
  const origin = path.join(root, "origin.git");
  const worktree = path.join(root, "worktree");
  await git(root, "init", "-q", "--bare", "-b", "main", origin);
  await git(root, "clone", "-q", "-c", "core.autocrlf=false", origin, worktree);
  await git(worktree, "config", "user.name", "Exodia Test");
  await git(worktree, "config", "user.email", "exodia@example.invalid");
  await git(worktree, "checkout", "-q", "-B", "main");
  const instructions = path.join(worktree, "EXODIA.md");
  const read = async () => {
    const config = { agentRuntime: { workspaceRoot: worktree }, execution: { baseBranch: "main" } };
    const { files } = await new AgentPromptContextBuilder(config, { repoRoot }).loadInstructionFiles();
    return files.find(({ label }) => label === "Target worktree instructions")?.content.trim();
  };
  await writeFile(path.join(worktree, ".gitignore"), "");
  await git(worktree, "add", "-A");
  await git(worktree, "commit", "-qm", "init");
  await writeFile(instructions, "only here");
  assert.equal(await read(), "only here", "no remote base branch to ask");
  await git(worktree, "push", "-q", "origin", "main");
  assert.equal(await read(), undefined, "a file that nobody reviewed");

  await writeFile(path.join(worktree, ".git", "info", "exclude"), "EXODIA.md\n");
  assert.equal(await read(), "only here");

  await writeFile(instructions, "reviewed");
  await git(worktree, "add", "-f", "EXODIA.md");
  await git(worktree, "commit", "-qm", "instructions");
  await git(worktree, "push", "-q", "origin", "main");
  await git(worktree, "checkout", "-q", "-b", "feat/x");
  await writeFile(instructions, "by a stranger");
  await git(worktree, "commit", "-qam", "stranger");
  assert.equal(await read(), "reviewed");
});
