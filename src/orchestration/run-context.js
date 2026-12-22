import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { buildAdapters } from "../adapters/bootstrap-adapters.js";
import { AnalysisArtifactStore } from "../agent-runtime/analysis-artifact-store.js";
import { ImplementationArtifactStore } from "../agent-runtime/implementation-artifact-store.js";
import { ExecutionAgent } from "../agents/execution-agent.js";
import { InteractionService } from "../interaction/interaction-service.js";
import { InteractionStore } from "../interaction/interaction-store.js";
import { createLogger } from "../logging/logger.js";
import { resolveRunLogPaths, RunLogStore } from "../logging/run-log-store.js";
import { checkToolsAction } from "../mcp/create-mcp-client.js";
import { FileMemoryStore } from "../memory/file-memory-store.js";
import { ChildRegistry } from "../process/child-registry.js";
import { TicketWorkflowStore } from "./ticket-workflow-store.js";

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
export function createRunContext({ config, runId = `exodia-${randomUUID()}`, abortSignal = null, ...overrides }) {
  const startedAt = new Date().toISOString();
  const logPaths = resolveRunLogPaths(config.logging, runId, startedAt);
  const runLogStore = new RunLogStore(logPaths);
  return {
    config,
    runId,
    startedAt,
    abortSignal,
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
  const childRegistry = new ChildRegistry(config.unattended.activeProcessesFile);
  const { adapters, agentRuntime, ticketMemoryAdapter, kinds, mcpClient } = buildAdapters({
    config,
    logger,
    runId,
    abortSignal,
    childRegistry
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
        targeting: config.targeting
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
    childRegistry,
    mcpClient
  };
}

/**
 * Fails before any ticket is touched when nobody is signed in to Atlassian or its tools are not the
 * ones Exodia knows. Tickets and pull requests stay as they are and are taken up by the next run.
 */
export async function checkConnectedServers({ config }, { mcpClient }) {
  if (config.mcpBridge?.mode !== "external") {
    return;
  }
  const adaptersByServer = new Map();
  for (const adapter of ["jira", "bitbucket"].filter((name) => config.adapters[name].kind === "mcp")) {
    const { server } = config.adapters[adapter].mcp;
    adaptersByServer.set(server, [...(adaptersByServer.get(server) ?? []), adapter]);
  }
  for (const [server, adapters] of adaptersByServer) {
    await mcpClient.request({ server, action: checkToolsAction, payload: { adapters } });
  }
}

/** Ends the processes of a killed run and tidies up its worktree. The caller holds the run lock. */
export async function recoverInterruptedRun({ config, executionEnabled, dryRun, logger }, services) {
  const ended = await services.childRegistry.endLeftovers();
  if (ended > 0) {
    logger.warn("Ended processes left behind by an interrupted run", { count: ended });
  }
  if (executionEnabled && !dryRun && existsSync(config.unattended.activeWorkFile)) {
    await services.executionAgent.worktreeClaims.recover(services.adapters.bitbucket);
  }
}
