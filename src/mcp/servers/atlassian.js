import { McpUnavailableError } from "../service-outage.js";
import { createToolSession, McpToolError } from "../tool-call.js";
import {
  atlassianTools,
  buildToolArguments,
  compareTools,
  createContractError,
  findPagingGaps,
  toolsForAdapter
} from "./atlassian-contract.js";
import {
  assertCredentials,
  assertNoBrowser,
  createSignInWatch,
  explainConnectionError,
  explainRefusal,
  withoutBrowser
} from "./atlassian-sign-in.js";
import { handleBitbucketRequest } from "./bitbucket.js";
import { handleJiraRequest } from "./jira.js";

const jiraActions = new Set(["searchTicketsByJql", "searchTicketsByFilter", "listTicketComments", "addTicketComment"]);
const writeTools = new Set(["addOrEditJiraIssueComment", "createBitbucketRepoPullRequest", "addBitbucketRepoPullRequestComment"]);
// JSON-RPC: the request was not understood, so nothing was carried out.
const refusedRequestCodes = new Set([-32600, -32601, -32602]);
const closingMarginMs = 5000;

/** Whether the server said no before doing anything. Whatever else went wrong, it may have done it. */
function isClearRefusal(error) {
  if (error instanceof McpUnavailableError) {
    return error.code !== "MCP_SERVER_UNAVAILABLE";
  }
  if (error instanceof McpToolError) {
    return !/^http_(?:408|5\d\d)$/.test(error.code);
  }
  return refusedRequestCodes.has(error?.code) || (error?.code >= 400 && error.code < 500 && error.code !== 408);
}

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
  const limit = timeoutMs > 0 ? Math.max(timeoutMs - closingMarginMs, Math.round(timeoutMs * 0.6)) : Infinity;
  const endsAt = Date.now() + limit;
  let deadlineTimer = null;
  const deadline = new Promise((_resolve, reject) => {
    if (timeoutMs > 0) {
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
      assertNoBrowser(definition);
      assertCredentials(definition, options.processEnv);
      return await inTime(session.findTools(names));
    } catch (error) {
      throw explainConnectionError(error, definition);
    }
  }

  async function requireTools(names) {
    const tools = await listTools(names);
    const { problems } = compareTools(tools, names, { strict: true });
    if (problems.length > 0) {
      throw createContractError(problems);
    }
    return tools;
  }

  /** The arguments exactly as they would be sent: what the server does not take is missing. */
  async function prepare(name, values) {
    if (!Object.hasOwn(atlassianTools, name)) {
      throw new McpToolError("tool_not_allowed", `Exodia never calls ${name}`, { toolName: name });
    }
    return buildToolArguments((await requireTools([name])).get(name), values);
  }

  return {
    requireTools,
    prepare,
    async callTool(name, values) {
      const toolArguments = await prepare(name, values);
      try {
        return await inTime(session.callTool(name, toolArguments));
      } catch (error) {
        const refusal = explainRefusal(error, definition, name);
        if (refusal) {
          throw refusal;
        }
        if (writeTools.has(name) && !isClearRefusal(error)) {
          throw new McpToolError(
            "outcome_unknown",
            `${name} may have been carried out or not: ${explainConnectionError(error, definition).message}`,
            { toolName: name }
          );
        }
        throw error instanceof McpToolError ? error : explainConnectionError(error, definition);
      }
    },
    /** Fails when a tool the run cannot do without is unusable; returns what it will have to do without. */
    async checkTools(names) {
      const tools = await listTools(names);
      const { problems, warnings } = compareTools(tools, names);
      if (problems.length > 0) {
        throw createContractError(problems);
      }
      return warnings;
    },
    timeLeft: () => endsAt - Date.now(),
    listTools,
    close: () => {
      clearTimeout(deadlineTimer);
      return session.close();
    }
  };
}

/** What `doctor` shows: one connection for both adapters, because they share the sign-in. */
export async function inspectAtlassianServer(definition, { adapters, needed, processEnv, timeoutMs = 60000 }) {
  const session = createAtlassianSession(definition, { processEnv, timeoutMs });
  try {
    const tools = await session.listTools(adapters.flatMap(toolsForAdapter));
    return Object.fromEntries(
      adapters.map((adapter) => {
        const names = toolsForAdapter(adapter);
        const { problems, warnings } = compareTools(tools, names, { needed });
        return [adapter, { toolCount: names.length, problems, warnings, gaps: findPagingGaps(tools, names) }];
      })
    );
  } finally {
    await session.close();
  }
}

/** `request` is what the adapters send to the bridge. */
export async function handleAtlassianRequest({ action, payload, session }) {
  if (action === "checkTools") {
    const names = (payload.tools ?? (payload.adapters ?? []).flatMap(toolsForAdapter)).filter((name) => Object.hasOwn(atlassianTools, name));
    return { checked: names.length, warnings: await session.checkTools(names) };
  }
  return jiraActions.has(action)
    ? handleJiraRequest({ action, payload, callTool: session.callTool, prepare: session.prepare })
    : handleBitbucketRequest({ action, payload, session });
}
