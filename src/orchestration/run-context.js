import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { buildAdapters } from "../adapters/bootstrap-adapters.js";
import { AnalysisArtifactStore } from "../agent-runtime/analysis-artifact-store.js";
import { ImplementationArtifactStore } from "../agent-runtime/implementation-artifact-store.js";
import { ExecutionAgent } from "../agents/execution-agent.js";
import { InteractionService } from "../interaction/interaction-service.js";
import { InteractionStore } from "../interaction/interaction-store.js";
import { PublicationStore } from "../execution/publication-store.js";
import { createLogger } from "../logging/logger.js";
import { resolveRunLogPaths, RunLogStore } from "../logging/run-log-store.js";
import { isDeferredError } from "../agent-runtime/runtime-usage-ledger.js";
import { McpUnavailableError } from "../mcp/service-outage.js";
import { checkToolsAction } from "../mcp/create-mcp-client.js";
import { findForbiddenActions, listNeededTools } from "./needed-tools.js";
import { FileMemoryStore } from "../memory/file-memory-store.js";
import { ChildRegistry } from "../process/child-registry.js";
import { StopNotices } from "./stop-notices.js";
import { TicketWorkflowStore } from "./ticket-workflow-store.js";
import { WorkItemStore } from "./work-item-store.js";

export const recoveryFailedCode = "RECOVERY_FAILED";

export function resolveRunSettings(config, { modeOverride, dryRunOverride, executionEnabledOverride } = {}) {
  return {
    mode: modeOverride ?? config.mode,
    dryRun: dryRunOverride ?? config.execution.dryRun ?? config.dryRun,
    executionEnabled: executionEnabledOverride ?? config.execution.enabled
  };
}

export function resolveExecutionTrustLevel(config, { dryRun, executionEnabled }) {
  if (config.execution.trustLevel) {
    return config.execution.trustLevel;
  }
  if (config.adapters.bitbucket.kind !== "mcp") {
    return "mock";
  }
  return executionEnabled && !dryRun ? "mcp-write" : "mcp-readonly";
}

/** Identity, settings and logging of one run; nothing here can fail because of the configured adapters. */
export function createRunContext({
  config,
  runId = `exodia-${randomUUID()}`,
  abortSignal = null,
  unattended = false,
  ...overrides
}) {
  const startedAt = new Date().toISOString();
  const logPaths = resolveRunLogPaths(config.logging, runId, startedAt);
  const runLogStore = new RunLogStore(logPaths);
  return {
    config,
    runId,
    startedAt,
    abortSignal,
    unattended,
    ...resolveRunSettings(config, overrides),
    logPaths,
    runLogStore,
    logger: createLogger({
      level: config.logging?.level ?? "info",
      includeTimestamp: config.logging?.includeTimestamp ?? false,
      redaction: config.security?.redaction,
      runId,
      sink: runLogStore
    })
  };
}

/** Adapters, stores and services shared by the phases of one run. */
export function createRunServices(context) {
  const { config, logger, runId, abortSignal, dryRun, executionEnabled } = context;
  // A dry cycle leaves no trace anywhere. A dry `run` or `triage` that a person started may still
  // ask its questions and keep its notes: it only holds back what touches the repository.
  const silent = context.unattended && dryRun;
  const publications = new PublicationStore(config.unattended.publicationsFile);
  const childRegistry = new ChildRegistry(config.unattended.activeProcessesFile);
  const { adapters, agentRuntime, ticketMemoryAdapter, kinds, mcpClient } = buildAdapters({
    config,
    logger,
    runId,
    abortSignal,
    childRegistry,
    silent
  });
  const analysisArtifactStore = new AnalysisArtifactStore(new FileMemoryStore(config.agentRuntime.artifactFile));
  const implementationArtifactStore = new ImplementationArtifactStore(
    new FileMemoryStore(config.agentRuntime.implementationArtifactFile)
  );
  const workflowStore = config.workflow?.enabled
    ? new TicketWorkflowStore(new FileMemoryStore(config.workflow.stateFile))
    : null;
  const interactionService = config.interaction?.enabled
    ? new InteractionService({
        config: config.interaction,
        store: new InteractionStore(config.interaction.storeFile),
        jiraAdapter: adapters.jira,
        semanticMemoryAdapter: adapters.llmMemory,
        ticketMemoryAdapter,
        mcpClient,
        logger,
        securityConfig: config.security,
        targeting: config.targeting,
        dryRun: silent
      })
    : null;
  const executionAgent = new ExecutionAgent({
    bitbucketAdapter: adapters.bitbucket,
    jiraAdapter: adapters.jira,
    ticketMemoryAdapter,
    semanticMemoryAdapter: adapters.llmMemory,
    sqlDbAdapter: adapters.llmSqlDb,
    executionConfig: { ...config.execution, enabled: executionEnabled, dryRun },
    verificationConfig: config.verification,
    interactionService,
    agentRuntime,
    analysisArtifactStore,
    implementationArtifactStore,
    publications,
    logger,
    securityConfig: config.security,
    runtimePromptConfig: config,
    abortSignal,
    childRegistry
  });

  return {
    adapters,
    agentRuntime,
    ticketMemoryAdapter,
    kinds,
    analysisArtifactStore,
    implementationArtifactStore,
    workflowStore,
    interactionService,
    executionAgent,
    stopNotices: new StopNotices({ config, jiraAdapter: adapters.jira, executionAgent, logger }),
    publications,
    childRegistry,
    mcpClient
  };
}

/**
 * Fails before any ticket is touched when nobody is signed in to Atlassian, or a tool this run cannot
 * do without is forbidden by the configuration or is not the one Exodia knows. Tickets and pull
 * requests stay as they are and are taken up by the next run. What the run can do without is only reported.
 */
export async function checkConnectedServers(context, { mcpClient }) {
  const { config, logger } = context;
  if (config.mcpBridge?.mode !== "external") {
    return;
  }
  const forbidden = findForbiddenActions(context);
  if (forbidden.length > 0) {
    throw Object.assign(new Error(forbidden.map(({ problem }) => problem).join("; ")), { code: "MCP_ACTION_NOT_ALLOWED" });
  }
  const toolsByServer = new Map();
  for (const [adapter, tools] of Object.entries(listNeededTools(context))) {
    const { server } = config.adapters[adapter].mcp;
    toolsByServer.set(server, [...(toolsByServer.get(server) ?? []), ...tools]);
  }
  for (const [server, tools] of toolsByServer) {
    const { warnings = [] } = await mcpClient.request({ server, action: checkToolsAction, payload: { tools } });
    for (const warning of warnings) {
      logger.warn("The Atlassian MCP server lacks something Exodia can do without", { server, warning });
    }
  }
}

/**
 * Reads a pull request before the first paid call: the check above sees which tools there are, only
 * a call shows whether the account may use them.
 */
export async function checkBitbucketAccess({ config, executionEnabled }, { adapters, executionAgent }, ticket) {
  const { bitbucket } = adapters;
  if (config.mcpBridge?.mode === "external" && bitbucket.kind === "mcp" && executionEnabled) {
    try {
      await bitbucket.findOpenPullRequest(ticket, await executionAgent.planBranch(ticket));
    } catch (error) {
      if (isDeferredError(error)) {
        throw error;
      }
      // A wrong repoId, for example: nothing the ticket could be blamed for.
      throw new McpUnavailableError("MCP_SERVER_UNAVAILABLE", `no ticket was started, because the pull requests cannot be read: ${error.message}`);
    }
  }
}

/** The ticket whose work was killed after an incident goes to a person, and not to the next cycle. */
async function handOver(config, { ticketKey, incident }) {
  const workItems = new WorkItemStore(config.unattended.workItemsFile);
  const item = await workItems.get(ticketKey);
  await workItems.update(ticketKey, {
    status: "needs_human",
    reason: incident.message,
    attempts: { count: config.unattended.maxAttemptsPerTicket, retryAt: "" },
    ...(item?.followUp ? { followUp: { ...item.followUp, state: "needs_human" } } : {})
  });
}

/** Ends the processes of a killed run and tidies up its worktree. The caller holds the run lock. */
export async function recoverInterruptedRun({ config, executionEnabled, dryRun, logger }, services) {
  const ended = await services.childRegistry.endLeftovers();
  if (ended > 0) {
    logger.warn("Ended processes left behind by an interrupted run", { count: ended });
  }
  if (!executionEnabled || dryRun || !existsSync(config.unattended.activeWorkFile)) {
    return;
  }
  try {
    const recovered = await services.executionAgent.worktreeClaims.recover(services.adapters.bitbucket);
    if (recovered?.incident && recovered.ticketKey) {
      await handOver(config, recovered);
    }
  } catch (cause) {
    const error = new Error(`the worktree of an interrupted run could not be tidied up: ${cause.message}`, { cause });
    error.code = recoveryFailedCode;
    throw error;
  }
}
