import { readFile } from "node:fs/promises";
import path from "node:path";
import { resolveTargetingConfig } from "../targeting/target-rules.js";
import {
  normalizeAllowedResponders,
  normalizeInteractionDestinations
} from "../interaction/interaction-contracts.js";
import { normalizeSchedulingConfig } from "../scheduling/scheduling-service.js";
import { normalizeAgentRuntimeConfig } from "../agent-runtime/agent-runtime-contracts.js";
import { normalizeAtlassianConfig, normalizeMemoryMcpConfig, normalizeSqlDbMcpConfig } from "./adapter-config.js";
import { assertKnownSettings } from "./known-settings.js";
import { describeSuggestion } from "./suggest-name.js";
import { normalizeFollowUpConfig, normalizeUnattendedConfig } from "./unattended-config.js";
import { defaultRetryableActions } from "../mcp/create-mcp-client.js";

const defaultConfig = {
  mode: "triage-and-execution",
  dryRun: true,
  memory: {
    backend: "file",
    filePath: "./data/memory.json"
  },
  adapters: {
    jira: {
      kind: "mock",
      mock: {
        ticketSource: "config.mockTickets"
      },
      mcp: {
        server: "atlassian",
        cloudId: "",
        jql: "",
        filterId: "",
        maxResults: 50,
        responseContentFormat: "markdown"
      }
    },
    llmMemory: {
      kind: "mock",
      mock: {
        backend: "file"
      },
      mcp: {
        server: "llm-memory",
        agentId: "exodia",
        autoCreateProject: true,
        recall: {
          enabled: true,
          limit: 6,
          budgetChars: 6000,
          minSimilarity: 0
        },
        claims: {
          enabled: true,
          ttlMinutes: 120
        },
        fallbackToMockOnError: true
      }
    },
    llmSqlDb: {
      kind: "mock",
      mock: {
        recordRuns: true
      },
      mcp: {
        server: "llm-sql-db-mcp",
        enabled: false,
        defaultDatabase: "prod",
        targets: {
          prod: {
            targetId: "",
            maxRows: 50
          },
          dev: {
            targetId: "",
            maxRows: 50
          }
        },
        operations: {
          recordRun: {
            enabled: false,
            targetId: "",
            sql: ""
          }
        }
      }
    },
    bitbucket: {
      kind: "mock",
      mock: {
        workspaceRoot: "",
        existingPullRequests: []
      },
      mcp: {
        server: "atlassian",
        workspaceId: "",
        repoId: "",
        workspaceRoot: "",
        operations: {
          findOpenPullRequest: {
            action: "findOpenPullRequest",
            enabled: true
          },
          createBranch: {
            action: "createBranch"
          },
          checkoutBranch: {
            action: "checkoutBranch"
          },
          createCommit: {
            action: "createCommit"
          },
          pushBranch: {
            action: "pushBranch"
          },
          openPullRequest: {
            action: "openPullRequest"
          },
          getPullRequest: {
            action: "getPullRequest"
          },
          listPullRequestComments: {
            action: "listPullRequestComments"
          },
          listPullRequestStatuses: {
            action: "listPullRequestStatuses"
          },
          getPullRequestFailureOutput: {
            action: "getPullRequestFailureOutput"
          },
          replyToPullRequestComment: {
            action: "replyToPullRequestComment"
          },
          checkoutPullRequestBranch: {
            action: "checkoutPullRequestBranch"
          }
        }
      }
    }
  },
  agentRuntime: {
    enabled: false,
    provider: "mock",
    model: "",
    workspaceRoot: "",
    requireTargetInstructions: false,
    artifactFile: "./data/agent-artifacts.json",
    implementationArtifactFile: "./data/implementation-artifacts.json",
    enabledPhases: ["analysis", "audit", "implementation", "implementation_verification"],
    fallbackToHeuristics: true,
    requireStructuredOutput: true,
    humanConfirmationPolicy: "on_low_confidence",
    capabilities: {},
    audit: {
      maxRefinementIterations: 2
    },
    implementation: {
      maxVerificationLoops: 3
    },
    providers: {
      mock: {},
      "codex-cli": {
        command: "codex",
        args: [],
        workingDirectory: "",
        timeoutMs: 120000,
        env: {}
      },
      openai: {
        model: "",
        responseFormat: "json",
        baseUrl: "",
        apiKeyEnvVar: "OPENAI_API_KEY",
        timeoutMs: 120000,
        maxTokens: 2000
      },
      claude: {
        model: "",
        baseUrl: "",
        endpoint: "/messages",
        apiKeyEnvVar: "ANTHROPIC_API_KEY",
        anthropicVersion: "2023-06-01",
        timeoutMs: 120000,
        maxTokens: 2000
      },
      openrouter: {
        model: "",
        responseFormat: "json",
        baseUrl: "https://openrouter.ai/api/v1",
        endpoint: "/chat/completions",
        apiKeyEnvVar: "OPENROUTER_API_KEY",
        siteUrl: "",
        siteName: "",
        timeoutMs: 120000,
        maxTokens: 2000
      },
      ollama: {
        model: "",
        responseFormat: "json",
        baseUrl: "http://127.0.0.1:11434/v1",
        endpoint: "/chat/completions",
        apiKeyEnvVar: "",
        timeoutMs: 120000,
        maxTokens: 1200
      },
      lmstudio: {
        model: "",
        responseFormat: "json",
        baseUrl: "http://127.0.0.1:1234/v1",
        endpoint: "/chat/completions",
        apiKeyEnvVar: "",
        timeoutMs: 120000,
        maxTokens: 2000
      }
    }
  },
  execution: {
    enabled: true,
    dryRun: true,
    trustLevel: "",
    baseBranch: "",
    allowRealPrs: false,
    allowMerge: false,
    reuseOpenPullRequests: true,
    allowedRepositories: [],
    allowedBaseBranches: [],
    workspaceRoot: "",
    dryRunImplementation: false
  },
  verification: {
    enabled: true,
    minConfidence: 0.75,
    maxCommitMessageLength: 120,
    maxPullRequestTitleLength: 120,
    allowedPathPrefixesByRepo: {},
    preflightCommands: [],
    allowNoChecks: false,
    allowedCommandPrefixes: [
      ["npm", "test"],
      ["npm", "run", "lint"],
      ["node", "--test"]
    ],
    preflightTimeoutMs: 300000,
    preflightMaxBufferBytes: 10485760,
    diffGate: {
      enabled: true,
      maxFiles: 25,
      maxChangedLines: 1000
    },
    secretScan: {
      enabled: true,
      allowedValues: []
    },
    sensitiveScan: {
      enabled: false,
      workspaceRoot: "",
      includePaths: ["src", "tests", "config", "demo", "deploy", "docs", "examples", "README.md", "SECURITY.md", "package.json"],
      forbiddenLiteralPatterns: [],
      forbiddenRegexPatterns: [],
      exampleFiles: []
    }
  },
  workflow: {
    enabled: true,
    stateFile: "./data/workflow-state.json",
    humanApprovalPolicy: "skip",
    commentOnStop: true
  },
  targeting: resolveTargetingConfig(),
  mcpBridge: {
    mode: "fixture",
    fixtureFile: "",
    fixtures: {},
    command: "",
    args: [],
    allowedActionsByServer: {},
    timeoutMs: 30000,
    retries: 0,
    retryDelayMs: 250,
    retryableActions: [...defaultRetryableActions],
    envPassthrough: [],
    env: {}
  },
  interaction: {
    enabled: false,
    mode: "deferred",
    storeFile: "./data/interactions.json",
    destinations: ["ticket"],
    allowedPhases: ["triage", "candidate_approval", "verification", "execution"],
    maxQuestionsPerTicket: 1,
    allowedResponders: [],
    captureToSemanticMemory: true,
    captureToTicketMemory: true,
    messagePrefix: "[Exodia]",
    transports: {
      slack: {
        enabled: false,
        server: "",
        postAction: "",
        collectRepliesAction: "",
        channel: "",
        channelsByPhase: {}
      },
      ticket: {
        enabled: true,
        commentPrefix: "[Exodia]"
      }
    }
  },
  logging: {
    level: "info",
    includeTimestamp: false,
    file: {
      enabled: false,
      rootDir: "./data/logs"
    }
  },
  scheduling: {
    enabled: true,
    lockFile: "./data/run.lock",
    profiles: {
      triage: {
        command: "triage",
        dryRun: true,
        executionEnabled: false,
        report: "default"
      },
      "run-safe": {
        command: "run",
        dryRun: true,
        executionEnabled: true,
        report: "final"
      },
      "execute-readonly": {
        command: "execute",
        dryRun: true,
        executionEnabled: true,
        report: "execution"
      }
    }
  },
  security: {
    redaction: {
      enabled: true,
      redactUrls: true,
      redactPaths: true,
      redactPhones: true,
      redactTaxIds: true
    }
  },
  mockTickets: []
};

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function deepMerge(base, override) {
  if (!isObject(base) || !isObject(override)) {
    return override ?? base;
  }

  const result = { ...base };
  for (const [key, value] of Object.entries(override)) {
    result[key] =
      key in base ? deepMerge(base[key], value) : Array.isArray(value) ? [...value] : value;
  }
  return result;
}

function normalizeLegacyAdapter(name, value) {
  if (typeof value !== "string") {
    return value;
  }

  if (name === "llmMemory" && value === "file") {
    return {
      kind: "mock",
      mock: {
        backend: "file"
      }
    };
  }

  return {
    kind: value
  };
}

// Settings of removed features: the config still loads, the harness logs these notices once.
const removedAdapters = {
  llmContext:
    "removed: adapters.llmContext is ignored; tickets are mapped by targeting.rules, and the target worktree is read from agentRuntime.workspaceRoot or execution.workspaceRoot"
};

function collectDeprecations(adapters) {
  return Object.entries(removedAdapters)
    .filter(([name]) => name in (adapters ?? {}))
    .map(([, notice]) => notice);
}

function normalizeAdaptersConfig(adapters) {
  const normalized = {};

  for (const [name, value] of Object.entries(adapters ?? {})) {
    if (name in removedAdapters) {
      continue;
    }

    normalized[name] = normalizeLegacyAdapter(name, value);
  }

  return normalized;
}

function normalizeInteractionConfig(config = {}) {
  return {
    enabled: config.enabled ?? false,
    mode: config.mode ?? "deferred",
    storeFile: config.storeFile ?? "./data/interactions.json",
    destinations:
      normalizeInteractionDestinations(config.destinations ?? config.destination ?? ["ticket"]),
    allowedPhases: Array.isArray(config.allowedPhases)
      ? [...new Set(config.allowedPhases.filter(Boolean))]
      : ["triage", "candidate_approval", "verification", "execution"],
    maxQuestionsPerTicket: config.maxQuestionsPerTicket ?? 1,
    allowedResponders: normalizeAllowedResponders(config.allowedResponders),
    captureToSemanticMemory: config.captureToSemanticMemory ?? true,
    captureToTicketMemory: config.captureToTicketMemory ?? true,
    messagePrefix: config.messagePrefix ?? "[Exodia]",
    transports: {
      slack: {
        enabled: config.transports?.slack?.enabled ?? false,
        server: config.transports?.slack?.server ?? "",
        postAction: config.transports?.slack?.postAction ?? "",
        collectRepliesAction: config.transports?.slack?.collectRepliesAction ?? "",
        channel: config.transports?.slack?.channel ?? "",
        channelsByPhase: config.transports?.slack?.channelsByPhase ?? {}
      },
      ticket: {
        enabled: config.transports?.ticket?.enabled ?? true,
        commentPrefix: config.transports?.ticket?.commentPrefix ?? "[Exodia]"
      }
    }
  };
}

function normalizeLoggingConfig(config = {}) {
  return {
    level: config.level ?? "info",
    includeTimestamp: config.includeTimestamp ?? false,
    file: {
      enabled: config.file?.enabled ?? false,
      rootDir: config.file?.rootDir ?? "./data/logs"
    }
  };
}

function normalizeWorkflowConfig(config = {}) {
  const humanApprovalPolicy = `${config.humanApprovalPolicy ?? "skip"}`.trim() || "skip";
  const supportedPolicies = ["skip", "always", "on_low_confidence"];
  if (!supportedPolicies.includes(humanApprovalPolicy)) {
    throw new Error(
      `workflow.humanApprovalPolicy must be one of ${supportedPolicies.join(", ")}, not "${humanApprovalPolicy}"${describeSuggestion(humanApprovalPolicy, supportedPolicies)}`
    );
  }

  return {
    enabled: config.enabled ?? true,
    stateFile: `${config.stateFile ?? "./data/workflow-state.json"}`.trim() || "./data/workflow-state.json",
    humanApprovalPolicy,
    commentOnStop: config.commentOnStop !== false
  };
}

function resolveConfigRelativePath(configDirectory, value) {
  const candidate = `${value ?? ""}`.trim();
  if (!candidate) {
    return "";
  }

  return path.isAbsolute(candidate) || path.win32.isAbsolute(candidate)
    ? candidate
    : path.resolve(configDirectory, candidate);
}

async function readConfigFile(filePath) {
  let text;
  try {
    text = await readFile(filePath, "utf8");
  } catch (error) {
    throw new Error(error.code === "ENOENT" ? `The configuration ${filePath} does not exist` : `The configuration cannot be read: ${error.message}`, {
      cause: error
    });
  }
  let parsed;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (error) {
    throw new Error(`The configuration ${filePath} is not valid JSON: ${error.message}`, { cause: error });
  }
  if (!isObject(parsed)) {
    throw new Error(`The configuration ${filePath} must be a JSON object`);
  }
  return parsed;
}

export async function loadConfig(configPath) {
  const resolvedPath = path.resolve(configPath);
  const configDirectory = path.dirname(resolvedPath);
  const parsed = await readConfigFile(resolvedPath);
  const merged = deepMerge(defaultConfig, {
    ...parsed,
    adapters: normalizeAdaptersConfig(parsed.adapters)
  });
  const normalizedTargetingConfig = resolveTargetingConfig(merged.targeting);
  const normalizedInteractionConfig = normalizeInteractionConfig(merged.interaction);
  const normalizedLoggingConfig = normalizeLoggingConfig(merged.logging);
  const normalizedSchedulingConfig = normalizeSchedulingConfig(merged.scheduling);
  const normalizedAgentRuntimeConfig = normalizeAgentRuntimeConfig(merged.agentRuntime);
  const normalizedWorkflowConfig = normalizeWorkflowConfig(merged.workflow);

  const loaded = {
    ...merged,
    targeting: normalizedTargetingConfig,
    interaction: {
      ...normalizedInteractionConfig,
      storeFile: path.resolve(configDirectory, normalizedInteractionConfig.storeFile)
    },
    logging: {
      ...normalizedLoggingConfig,
      file: {
        ...normalizedLoggingConfig.file,
        rootDir: path.resolve(configDirectory, normalizedLoggingConfig.file.rootDir)
      }
    },
    scheduling: {
      ...normalizedSchedulingConfig,
      lockFile: path.resolve(configDirectory, normalizedSchedulingConfig.lockFile)
    },
    workflow: {
      ...normalizedWorkflowConfig,
      stateFile: path.resolve(configDirectory, normalizedWorkflowConfig.stateFile)
    },
    agentRuntime: {
      ...normalizedAgentRuntimeConfig,
      workspaceRoot: normalizedAgentRuntimeConfig.workspaceRoot
        ? path.resolve(configDirectory, normalizedAgentRuntimeConfig.workspaceRoot)
        : "",
      artifactFile: path.resolve(configDirectory, normalizedAgentRuntimeConfig.artifactFile),
      implementationArtifactFile: path.resolve(
        configDirectory,
        normalizedAgentRuntimeConfig.implementationArtifactFile
      )
    },
    execution: {
      ...merged.execution,
      workspaceRoot: resolveConfigRelativePath(configDirectory, merged.execution.workspaceRoot)
    },
    followUp: normalizeFollowUpConfig(parsed.followUp, normalizedInteractionConfig),
    unattended: normalizeUnattendedConfig(parsed.unattended, { configDirectory }),
    configPath: resolvedPath,
    deprecations: collectDeprecations(parsed.adapters),
    adapters: {
      ...merged.adapters,
      ...normalizeAtlassianConfig(merged.adapters, merged.mcpBridge),
      llmMemory: {
        ...merged.adapters.llmMemory,
        mcp: normalizeMemoryMcpConfig(merged.adapters.llmMemory?.mcp)
      },
      llmSqlDb: {
        ...merged.adapters.llmSqlDb,
        mcp: normalizeSqlDbMcpConfig(merged.adapters.llmSqlDb?.mcp)
      }
    },
    memory: {
      ...merged.memory,
      filePath: path.resolve(configDirectory, merged.memory.filePath)
    }
  };
  // Last, so that a setting that was replaced gets the message that says by what.
  assertKnownSettings(
    { ...parsed, adapters: normalizeAdaptersConfig(parsed.adapters) },
    { ...defaultConfig, agentRuntime: normalizeAgentRuntimeConfig(defaultConfig.agentRuntime) }
  );
  return loaded;
}





