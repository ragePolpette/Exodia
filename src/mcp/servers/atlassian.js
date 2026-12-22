import { McpUnavailableError } from "../unavailable.js";
import { createToolSession, McpToolError } from "../tool-call.js";
import {
  atlassianTools,
  buildToolArguments,
  createContractError,
  findContractProblems,
  findPagingGaps,
  toolsForAdapter
} from "./atlassian-contract.js";
import { assertCredentials, createSignInWatch, explainConnectionError, withoutBrowser } from "./atlassian-sign-in.js";
import { handleBitbucketRequest } from "./bitbucket.js";
import { handleJiraRequest } from "./jira.js";

const jiraActions = new Set(["searchTicketsByJql", "searchTicketsByFilter", "listTicketComments", "addTicketComment"]);
const writeTools = new Set(["addOrEditJiraIssueComment", "createBitbucketRepoPullRequest", "addBitbucketRepoPullRequestComment"]);
const requestTimeoutCode = -32001;
const closingMarginMs = 5000;

/**
 * The only way to the Atlassian server: every call goes through the list of allowed tools and is
 * compared with the schema the server declares before anything is sent.
 */
export function createAtlassianSession(definition, { timeoutMs = 0, ...options } = {}) {
  const session = createToolSession(withoutBrowser(definition), {
    ...options,
    watchOutput: createSignInWatch(definition)
  });

  // The calling process kills the bridge at its own limit: give a reason before that happens.
  let deadlineTimer = null;
  const deadline = new Promise((_resolve, reject) => {
    if (timeoutMs > 0) {
      const limit = Math.max(timeoutMs - closingMarginMs, Math.round(timeoutMs * 0.6));
      deadlineTimer = setTimeout(
        () => reject(new McpUnavailableError("MCP_SERVER_UNAVAILABLE", `the Atlassian MCP server gave no answer within ${limit}ms`)),
        limit
      );
    }
  });
  deadline.catch(() => {});

  function inTime(promise) {
    promise.catch(() => {});
    return Promise.race([promise, deadline]);
  }

  async function listTools(names) {
    try {
      assertCredentials(definition, options.processEnv);
      return await inTime(session.findTools(names));
    } catch (error) {
      throw explainConnectionError(error, definition);
    }
  }

  async function requireTools(names) {
    const tools = await listTools(names);
    const problems = findContractProblems(tools, names);
    if (problems.length > 0) {
      throw createContractError(problems);
    }
    return tools;
  }

  return {
    requireTools,
    async callTool(name, values) {
      if (!Object.hasOwn(atlassianTools, name)) {
        throw new McpToolError("tool_not_allowed", `Exodia never calls ${name}`, { toolName: name });
      }
      const toolArguments = buildToolArguments((await requireTools([name])).get(name), values);
      try {
        return await inTime(session.callTool(name, toolArguments));
      } catch (error) {
        if (error instanceof McpToolError) {
          throw error;
        }
        const timedOut = error?.code === requestTimeoutCode || error?.code === "MCP_SERVER_UNAVAILABLE";
        if (timedOut && writeTools.has(name)) {
          throw new McpToolError("outcome_unknown", `${name} did not answer in time: it may have been carried out or not`, {
            toolName: name
          });
        }
        throw explainConnectionError(error, definition);
      }
    },
    /** Whether the server declares an argument that not every server needs to have. */
    async declares(name, argument) {
      return Object.hasOwn((await requireTools([name])).get(name).inputSchema.properties, argument);
    },
    listTools,
    close: () => {
      clearTimeout(deadlineTimer);
      return session.close();
    }
  };
}

/** What `doctor` shows: one connection for both adapters, because they share the sign-in. */
export async function inspectAtlassianServer(definition, { adapters, processEnv, timeoutMs = 60000 }) {
  const session = createAtlassianSession(definition, { processEnv, timeoutMs });
  try {
    const tools = await session.listTools(adapters.flatMap(toolsForAdapter));
    return Object.fromEntries(
      adapters.map((adapter) => {
        const names = toolsForAdapter(adapter);
        return [
          adapter,
          { toolCount: names.length, problems: findContractProblems(tools, names), gaps: findPagingGaps(tools, names) }
        ];
      })
    );
  } finally {
    await session.close();
  }
}

/** `request` is what the adapters send to the bridge. */
export async function handleAtlassianRequest({ action, payload, session }) {
  if (action === "checkTools") {
    const names = (payload.adapters ?? []).flatMap(toolsForAdapter);
    await session.requireTools(names);
    return { checked: names.length };
  }
  return jiraActions.has(action)
    ? handleJiraRequest({ action, payload, callTool: session.callTool })
    : handleBitbucketRequest({ action, payload, session });
}
