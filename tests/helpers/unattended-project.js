import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadConfig } from "../../src/config/load-config.js";
import { CycleStore } from "../../src/orchestration/cycle-store.js";
import { runCycle } from "../../src/orchestration/run-cycle.js";
import { WorkItemStore } from "../../src/orchestration/work-item-store.js";
import { createFakeClaude, git, phaseOutputs } from "./fake-claude.js";
import { envelopes, startFakeMcpServer } from "./fake-mcp-server.js";

const bridgeScript = fileURLToPath(new URL("../../src/mcp/run-bridge.js", import.meta.url));
export const reviewer = "Reviewer One";

export function writesSum(body, extras = {}) {
  return {
    implementation: {
      output: phaseOutputs.implementation,
      writeFiles: { "src/sum.js": `export const sum = (a, b) => ${body};\n` },
      ...extras
    }
  };
}

/** The pull request tools of llm-bitbucket-mcp, with the response shapes of the real server. */
function createBitbucketTools(state) {
  const find = ({ pr_id: id }) => state.pullRequests.find((entry) => entry.id === id);
  return {
    find_open_pull_request: ({ source_branch: branch }) => {
      const match = state.pullRequests.find((entry) => entry.state === "OPEN" && entry.source_branch === branch);
      return envelopes.json({ found: Boolean(match), pull_request: match ?? null });
    },
    create_pull_request: (args) => {
      if (state.pullRequestsDown) {
        throw new Error("503 upstream");
      }
      const pullRequest = {
        id: 41 + state.pullRequests.length,
        title: args.title,
        description: args.description,
        state: "OPEN",
        author: "Exodia Bot",
        source_branch: args.source_branch,
        destination_branch: args.destination_branch ?? "main",
        link: `https://bitbucket.example.invalid/acme/web/pull-requests/${41 + state.pullRequests.length}`
      };
      state.pullRequests.push(pullRequest);
      return envelopes.json({ success: true, ...pullRequest });
    },
    get_pull_request: (args) => envelopes.json(find(args)),
    get_pull_request_comments: ({ pr_id: id }) => {
      const comments = state.comments.filter((comment) => comment.pullRequestId === id);
      return envelopes.json({ count: comments.length, truncated: false, comments });
    },
    get_pull_request_statuses: () =>
      envelopes.json({ count: state.statuses.length, truncated: false, statuses: state.statuses }),
    get_pull_request_pipeline_failure_output: () =>
      envelopes.json({
        failure_count: 1,
        failures: [
          { pipeline: { build_number: 7, commit_hash: "abc" }, failures: [{ step: { name: "test" }, log: state.buildLog }] }
        ]
      }),
    reply_to_pull_request_comment: ({ pr_id: id, parent_id: parentId, content }) => {
      if (state.repliesDisabled) {
        return envelopes.jsonError("tool disabled", 403);
      }
      const reply = { id: 900 + state.comments.length, pullRequestId: id, author: "Exodia Bot", content, parent_id: parentId };
      state.comments.push(reply);
      return envelopes.json({ success: true, comment_id: reply.id, parent_id: parentId, link: "" });
    }
  };
}

function createMemoryTools(state) {
  return {
    "memory.projects": () => envelopes.memory({ projects: [{ project_id: "exodia" }] }),
    "memory.recall": () => envelopes.memory({ items: [], degraded: null, omitted: 0 }),
    "memory.digest": () => envelopes.memory({ items: [], omitted: 0 }),
    "memory.note": () => envelopes.memory({ id: `ep-${(state.episodes += 1)}`, kind: "episode", seen_before: 0 }),
    "memory.save": (args) => {
      if (state.memoryDown) {
        throw new Error("memory is down");
      }
      state.lessons.push(args);
      return envelopes.memory({ id: `m-${state.lessons.length}`, status: "active" });
    },
    "memory.claim": ({ agent_id: agentId, worktree }) => {
      if (state.memoryDown) {
        throw new Error("memory is down");
      }
      const holder = state.claims.get(worktree) ?? agentId;
      state.claims.set(worktree, holder);
      return envelopes.memory({
        acquired: holder === agentId,
        claim: { worktree, agent_id: holder, expires_at: "2099-01-01T00:00:00Z" }
      });
    },
    "memory.release": ({ agent_id: agentId, worktree }) => {
      if (state.memoryDown) {
        throw new Error("memory is down");
      }
      return envelopes.memory({ released: state.claims.get(worktree) === agentId && state.claims.delete(worktree) });
    }
  };
}

/**
 * A complete installation: bare origin, target worktree, fake Claude CLI, and fake Bitbucket and
 * llm-memory servers reached through the real bridge process. Real execution unless `overrides`
 * says otherwise.
 */
export async function createUnattendedProject(t, { scenario = {}, tickets, overrides = {} } = {}) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "exodia-unattended-")));
  const origin = path.join(root, "origin.git");
  const worktree = path.join(root, "worktree");
  await git(root, "init", "-q", "--bare", "-b", "main", origin);
  await git(root, "clone", "-q", "-c", "core.autocrlf=false", origin, worktree);
  await git(worktree, "config", "user.name", "Exodia Test");
  await git(worktree, "config", "user.email", "exodia@example.invalid");
  await git(worktree, "checkout", "-q", "-B", "main");
  await mkdir(path.join(worktree, "src"));
  await writeFile(path.join(worktree, "src", "sum.js"), "export const sum = (a, b) => a - b;\n");
  await git(worktree, "add", "-A");
  await git(worktree, "commit", "-qm", "init");
  await git(worktree, "push", "-q", "-u", "origin", "main");

  const state = {
    pullRequests: [],
    comments: [],
    statuses: [],
    buildLog: "AssertionError: 5 !== 6",
    repliesDisabled: false,
    memoryDown: false,
    lessons: [],
    episodes: 0,
    claims: new Map()
  };
  const server = await startFakeMcpServer({ ...createBitbucketTools(state), ...createMemoryTools(state) });
  t.after(() => server.close());
  const registryFile = path.join(root, "registry.toml");
  await writeFile(
    registryFile,
    ["llm-bitbucket-mcp", "llm-memory"].map((name) => `[mcp_servers.${name}]\nurl = "${server.url}"\n`).join("\n")
  );

  const claude = await createFakeClaude({ phases: writesSum("a + b"), ...scenario });
  const configPath = path.join(root, "harness.config.json");
  const ticket = {
    key: "WEB-1",
    projectKey: "WEB",
    summary: "The sum is wrong",
    description: "sum(2, 3) returns -1"
  };
  const config = {
    mode: "triage-and-execution",
    memory: { backend: "file", filePath: "./data/memory.json" },
    adapters: {
      llmMemory: { kind: "mcp", mcp: { server: "llm-memory", projectId: "exodia" } },
      bitbucket: {
        kind: "mcp",
        mcp: { server: "llm-bitbucket-mcp", repository: "web", workspaceRoot: worktree }
      }
    },
    agentRuntime: {
      enabled: true,
      provider: "claude-code",
      workspaceRoot: worktree,
      artifactFile: "./data/analysis.json",
      implementationArtifactFile: "./data/implementation.json",
      providers: { "claude-code": { command: claude.command } }
    },
    execution: {
      enabled: true,
      dryRun: false,
      trustLevel: "mcp-write",
      baseBranch: "main",
      allowRealPrs: true,
      workspaceRoot: worktree
    },
    verification: {
      allowedPathPrefixesByRepo: { "public-web": ["src"] },
      allowedCommandPrefixes: [["node", "--version"]],
      sensitiveScan: { enabled: false }
    },
    workflow: { enabled: true, stateFile: "./data/workflow.json", humanApprovalPolicy: "skip" },
    interaction: { enabled: false, storeFile: "./data/interactions.json", allowedResponders: [reviewer] },
    targeting: {
      rules: [
        { target: "public-app", repoTarget: "public-web", area: "math", inScope: true, feasibility: "feasible", projectKeys: ["WEB"] }
      ]
    },
    mcpBridge: {
      mode: "external",
      command: process.execPath,
      args: [bridgeScript, "--registry", registryFile],
      timeoutMs: 20000
    },
    scheduling: { lockFile: "./data/run.lock" },
    logging: { level: "error" },
    // As the Jira adapter returns them: the ticket names no repository.
    mockTickets: (tickets ?? [ticket]).map((entry) => ({ repoTarget: "UNKNOWN", ...entry })),
    ...overrides
  };
  await writeFile(configPath, JSON.stringify(config));
  const loaded = await loadConfig(configPath);
  const events = [];

  return {
    root,
    origin,
    worktree,
    configPath,
    config: loaded,
    state,
    server,
    claude,
    events,
    workItems: new WorkItemStore(loaded.unattended.workItemsFile),
    cycles: new CycleStore(loaded.unattended.cyclesFile),
    cycle: (options = {}) =>
      runCycle({ config: loaded, emit: (event, fields) => events.push({ event, ...fields }), ...options }),
    comment(id, content, author = reviewer) {
      state.comments.push({ id, pullRequestId: 41, author, content, created_on: "2030-01-01T00:00:00Z", parent_id: null });
    },
    /** Makes the time until the next attempt pass. */
    async elapse(key = "WEB-1") {
      const { attempts } = await this.workItems.get(key);
      await this.workItems.update(key, { attempts: { ...attempts, retryAt: "" } });
    },
    async callsOf(phase) {
      return (await claude.calls()).filter((call) => call.phase === phase);
    },
    async ticketRecord(key = "WEB-1") {
      return JSON.parse(await readFile(loaded.memory.filePath, "utf8")).find((record) => record.ticket_key === key);
    },
    eventNames: () => events.map(({ event }) => event)
  };
}
