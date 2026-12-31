import { cp, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { accountIdOf } from "../sandbox/forge.js";
import { git, setIdentity } from "./git.js";

const fromDemo = (relative) => fileURLToPath(new URL(`../${relative}`, import.meta.url));

const workspaceId = "demo";
export const repoTarget = "invoice-kit";
export const reviewer = "Dana Reviewer";
export const exodiaRoot = path.resolve(fromDemo(".."));
const memoryTokenVariable = "LLM_MEMORY_API_TOKEN";

async function createRepositories(root) {
  // Exodia pushes only to a remote that ends in <workspaceId>/<repoId>.
  const origin = path.join(root, workspaceId, `${repoTarget}.git`);
  const worktree = path.join(root, "worktree");
  const people = path.join(root, "people");
  await git(root, "init", "-q", "--bare", "-b", "main", origin);
  await git(root, "clone", "-q", "-c", "core.autocrlf=false", origin, people);
  await setIdentity(people, reviewer);
  await cp(fromDemo("template"), people, { recursive: true });
  await git(people, "checkout", "-q", "-B", "main");
  await git(people, "add", "-A");
  await git(people, "commit", "-q", "-m", "chore: first version");
  await git(people, "push", "-q", "-u", "origin", "main");
  await git(root, "clone", "-q", "-c", "core.autocrlf=false", origin, worktree);
  await setIdentity(worktree, "Exodia Demo");
  return { origin, worktree, people };
}

/** The registry the bridge reads. JSON strings are valid TOML strings, also with Windows paths. */
function buildRegistry({ sandboxDirectory, origin, memoryUrl, useMemoryToken }) {
  const sandbox = (service) =>
    [
      `command = ${JSON.stringify(process.execPath)}`,
      `args = ${JSON.stringify([fromDemo("sandbox/server.js"), service, sandboxDirectory, origin])}`
    ].join("\n");
  const memory = memoryUrl
    ? [`url = ${JSON.stringify(memoryUrl)}`, ...(useMemoryToken ? [`bearer_token_env_var = "${memoryTokenVariable}"`] : [])].join("\n")
    : sandbox("memory");
  return [
    `[mcp_servers.atlassian]\n${sandbox("atlassian")}`,
    `[mcp_servers.llm-memory]\n${memory}`
  ].join("\n\n");
}

function buildRuntimeProvider({ live, model, envPassthrough, agentLog }) {
  return live
    ? { model, envPassthrough, timeoutMs: 600000 }
    : { command: fromDemo("agent/scripted-agent.js"), args: [agentLog], model: "scripted-demo-agent" };
}

function buildConfig({ root, worktree, registryFile, agentLog, port, options, useMemoryToken }) {
  return {
    mode: "triage-and-execution",
    dryRun: false,
    memory: { backend: "file", filePath: "./state/tickets.json" },
    adapters: {
      jira: { kind: "mcp", mcp: { server: "atlassian", cloudId: "sandbox", jql: "project = SHOP AND statusCategory != Done" } },
      llmMemory: { kind: "mcp", mcp: { server: "llm-memory", projectId: options.memoryProject } },
      bitbucket: {
        kind: "mcp",
        // The origin of the sandbox is a folder of this computer, not bitbucket.org.
        mcp: { server: "atlassian", workspaceId, repoId: repoTarget, workspaceRoot: worktree, allowedRemoteHosts: ["local"] }
      }
    },
    agentRuntime: {
      enabled: true,
      provider: "claude-code",
      workspaceRoot: worktree,
      requireTargetInstructions: true,
      artifactFile: "./state/analysis.json",
      implementationArtifactFile: "./state/implementation.json",
      // Three cycles of the story call the agent: together they stay within the total.
      budget: { maxUsdPerRun: options.live ? options.maxUsd / 3 : 0 },
      providers: { "claude-code": buildRuntimeProvider({ ...options, agentLog }) }
    },
    execution: {
      enabled: true,
      dryRun: false,
      trustLevel: "mcp-write",
      baseBranch: "main",
      allowRealPrs: true,
      allowedRepositories: [repoTarget],
      allowedBaseBranches: ["main"],
      workspaceRoot: worktree
    },
    verification: {
      allowedPathPrefixesByRepo: { [repoTarget]: ["src", "test"] },
      allowedCommandPrefixes: [["npm", "test"], ["node", "--test"]],
      preflightCommands: [{ label: "unit tests", command: "npm", args: ["test"] }],
      sensitiveScan: { enabled: false }
    },
    workflow: { stateFile: "./state/workflow.json" },
    targeting: {
      rules: [
        {
          target: repoTarget,
          repoTarget,
          area: "amounts",
          inScope: true,
          feasibility: "feasible",
          implementationHint: "Start from the function named in the ticket",
          projectKeys: ["SHOP"]
        }
      ]
    },
    mcpBridge: {
      mode: "external",
      command: process.execPath,
      args: [path.join(exodiaRoot, "src", "mcp", "run-bridge.js"), "--registry", registryFile],
      timeoutMs: 60000,
      envPassthrough: useMemoryToken ? [memoryTokenVariable] : []
    },
    followUp: { enabled: true, allowedReviewers: [accountIdOf(reviewer)] },
    // The story starts every cycle after the first one by itself.
    unattended: { intervalMinutes: 1440, stateDirectory: "./state/unattended", http: { port } },
    scheduling: { lockFile: "./state/run.lock" },
    logging: { level: "info", includeTimestamp: true, file: { enabled: true, rootDir: path.join(root, "logs") } }
  };
}

/** Everything the demo needs in one throwaway folder. Nothing outside of it is written. */
export async function createWorkspace(root, { port, options, processEnv = process.env }) {
  await mkdir(root, { recursive: true });
  const repositories = await createRepositories(root);
  const sandboxDirectory = path.join(root, "sandbox");
  const registryFile = path.join(root, "registry.toml");
  const configPath = path.join(root, "harness.config.json");
  const agentLog = path.join(root, "agent-calls.jsonl");
  const useMemoryToken = Boolean(options.memoryUrl && processEnv[memoryTokenVariable]);
  await writeFile(
    registryFile,
    buildRegistry({ sandboxDirectory, origin: repositories.origin, memoryUrl: options.memoryUrl, useMemoryToken })
  );
  const config = buildConfig({ root, worktree: repositories.worktree, registryFile, agentLog, port, options, useMemoryToken });
  await writeFile(configPath, JSON.stringify(config, null, 2));
  return { root, ...repositories, sandboxDirectory, configPath, agentLog, logsDirectory: path.join(root, "logs") };
}
