import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadConfig } from "../../src/config/load-config.js";
import { CycleStore } from "../../src/orchestration/cycle-store.js";
import { runCycle } from "../../src/orchestration/run-cycle.js";
import { WorkItemStore } from "../../src/orchestration/work-item-store.js";
import { createFakeClaude, git, phaseOutputs } from "./fake-claude.js";
import { page, pipeline, startFakeAtlassian } from "./fake-atlassian.js";
import { envelopes, startFakeMcpServer } from "./fake-mcp-server.js";

const bridgeScript = fileURLToPath(new URL("../../src/mcp/run-bridge.js", import.meta.url));
export const reviewer = "Reviewer One";
export const reviewerId = "712020:00000000-0000-4000-8000-000000000001";

export function writesSum(body, extras = {}) {
  return {
    implementation: {
      output: phaseOutputs.implementation,
      writeFiles: { "src/sum.js": `export const sum = (a, b) => ${body};\n` },
      ...extras
    }
  };
}

const webRepository = { uuid: "{web}", full_name: "acme/web" };
const describeUser = (name, accountId) => ({ display_name: name, account_id: accountId });

/** The Bitbucket tools of the Atlassian server, on top of a state that is easy to write in a test. */
function createBitbucketTools(state, origin) {
  const heads = new Map();
  // Bitbucket still knows the last commit of a branch that was deleted.
  const findHead = async (branch) => {
    const head = await git(origin, "rev-parse", `refs/heads/${branch}`).catch(() => heads.get(branch) ?? "");
    heads.set(branch, head);
    return head;
  };
  const describe = async (entry) => ({
    id: entry.id,
    title: entry.title,
    description: entry.description,
    state: entry.state,
    created_on: entry.created_on ?? new Date().toISOString(),
    source: { branch: { name: entry.source_branch }, commit: { hash: await findHead(entry.source_branch) }, repository: webRepository },
    destination: { branch: { name: entry.destination_branch }, repository: webRepository },
    links: { html: { href: entry.link } }
  });
  // `state.refused` names tools that answer with an HTTP status, from the call after `after` on.
  const refusable = (tools) =>
    Object.fromEntries(
      Object.entries(tools).map(([name, run]) => [
        name,
        async (args) => {
          const rule = state.refused[name];
          if (rule && (rule.calls = (rule.calls ?? 0) + 1) > (rule.after ?? 0)) {
            return envelopes.jsonError("refused by the test", rule.status);
          }
          return run(args);
        }
      ])
    );
  const find = ({ prId }) => state.pullRequests.find((entry) => entry.id === prId);
  return refusable({
    listBitbucketRepoPullRequests: async ({ state: wanted }) =>
      page(await Promise.all(state.pullRequests.filter((entry) => entry.state === wanted).map(describe))),
    createBitbucketRepoPullRequest: async (args) => {
      if (state.pullRequestsDown) {
        return envelopes.jsonError("upstream is down", 503);
      }
      const id = 41 + state.pullRequests.length;
      const created = {
        id,
        title: args.title,
        description: args.description,
        state: "OPEN",
        source_branch: args.sourceBranch,
        destination_branch: args.targetBranch,
        created_on: new Date().toISOString(),
        link: `https://bitbucket.example.invalid/acme/web/pull-requests/${id}`
      };
      state.pullRequests.push(created);
      return envelopes.json(await describe(created));
    },
    getBitbucketRepoPullRequest: async (args) => envelopes.json(await describe(find(args))),
    listBitbucketRepoPullRequestComments: ({ prId }) =>
      page(
        state.comments
          .filter((entry) => entry.pullRequestId === prId)
          .map((entry) => ({
            id: entry.id,
            content: { raw: entry.content },
            user: describeUser(entry.author, entry.accountId),
            created_on: entry.created_on,
            ...(entry.parent_id ? { parent: { id: entry.parent_id } } : {})
          }))
      ),
    listBitbucketRepoPipelines: async () => {
      const [open] = state.pullRequests;
      return page(
        await Promise.all(state.pipelines.map(async (entry) => pipeline({ commit: await findHead(open.source_branch), ...entry })))
      );
    },
    listBitbucketRepoPipelineSteps: () =>
      page([
        { uuid: "{step-1}", name: "install", state: { name: "COMPLETED", result: { name: "SUCCESSFUL" } } },
        { uuid: "{step-2}", name: "test", state: { name: "COMPLETED", result: { name: "FAILED" } } }
      ]),
    getBitbucketRepoPipelineStepLog: () => ({ content: [{ type: "text", text: state.buildLog }] }),
    addBitbucketRepoPullRequestComment: ({ prId, parentCommentId, content }) => {
      if (state.repliesDisabled) {
        return envelopes.jsonError("tool disabled", 403);
      }
      const reply = { id: 900 + state.comments.length, pullRequestId: prId, author: "Exodia Bot", accountId: "exodia-bot", content, parent_id: parentCommentId };
      state.comments.push(reply);
      return envelopes.json({ id: reply.id, content: { raw: content } });
    }
  });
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
 * A complete installation: bare origin, target worktree, fake Claude CLI, and fake Atlassian and
 * llm-memory servers reached through the real bridge process. Real execution unless `overrides`
 * says otherwise.
 */
export async function createUnattendedProject(t, { scenario = {}, tickets, overrides = {}, atlassianOptions, registryLines = [] } = {}) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "exodia-unattended-")));
  const origin = path.join(root, "acme", "web.git");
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
    pipelines: [],
    refused: {},
    buildLog: "AssertionError: 5 !== 6",
    repliesDisabled: false,
    memoryDown: false,
    lessons: [],
    episodes: 0,
    claims: new Map()
  };
  const server = await startFakeMcpServer(createMemoryTools(state));
  t.after(() => server.close());
  const atlassian = await startFakeAtlassian(createBitbucketTools(state, origin), atlassianOptions);
  t.after(() => atlassian.close());
  const registryFile = path.join(root, "registry.toml");
  await writeFile(
    registryFile,
    [
      `[mcp_servers.llm-memory]\nurl = "${server.url}"\n`,
      [`[mcp_servers.atlassian]\nurl = "${atlassian.url}"`, ...registryLines, ""].join("\n")
    ].join("\n")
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
        mcp: { server: "atlassian", workspaceId: "acme", repoId: "web", workspaceRoot: worktree, allowedRemoteHosts: ["local"] }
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
      allowNoChecks: true,
      sensitiveScan: { enabled: false }
    },
    workflow: { enabled: true, stateFile: "./data/workflow.json", humanApprovalPolicy: "skip" },
    interaction: { enabled: false, storeFile: "./data/interactions.json", allowedResponders: [reviewerId] },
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
    atlassian,
    claude,
    events,
    workItems: new WorkItemStore(loaded.unattended.workItemsFile),
    cycles: new CycleStore(loaded.unattended.cyclesFile),
    cycle: (options = {}) =>
      runCycle({ config: loaded, emit: (event, fields) => events.push({ event, ...fields }), ...options }),
    comment(id, content, accountId = reviewerId, author = reviewer) {
      state.comments.push({ id, pullRequestId: 41, author, accountId, content, created_on: "2030-01-01T00:00:00Z", parent_id: null });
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
