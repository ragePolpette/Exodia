import { McpUnavailableError } from "../unavailable.js";

export const atlassianServerName = "atlassian";
/** Without tools=all the server lists only its primary tools and hides the rest behind "discover". */
export const atlassianEndpoint = "https://mcp.atlassian.com/v2/mcp?tools=all";

const acceptedTypes = {
  text: ["string"],
  count: ["integer", "number"],
  id: ["integer", "number", "string"],
  list: ["array"]
};

/**
 * Other names an unconfirmed argument may have. They mean the same thing, and the schema of the
 * server decides which one exists, so nothing is guessed.
 */
const otherNames = { prId: ["pullRequestId"], pipelineId: ["pipelineUuid"], stepId: ["stepUuid"] };

const repository = { workspaceId: "text", repoId: "text" };
const paging = { page: "id", pagelen: "count" };

/**
 * Every Atlassian tool Exodia may call, and nothing else: merging, approving, declining, committing
 * and starting pipelines are absent on purpose. `args` must exist in the schema the server
 * declares; `optional` ones are sent only when it declares them.
 *
 * The tool names come from Atlassian's list of supported tools. The arguments come from
 *   (official) the skills in github.com/atlassian/atlassian-mcp-server, or
 *   (second-hand) reports of people who use the server, or
 *   (assumed) the pattern of the other tools.
 * A wrong one is reported by `doctor` and at the start of a run, by comparing it with the schema.
 */
export const atlassianTools = Object.freeze({
  searchJiraIssuesUsingJql: {
    adapter: "jira",
    args: { cloudId: "text", jql: "text", fields: "list", maxResults: "count" }, // official
    optional: { nextPageToken: "text", responseContentFormat: "text" } // official; the second for getJiraIssue
  },
  listJiraIssueComments: {
    adapter: "jira",
    args: { cloudId: "text", issueIdOrKey: "text", startAt: "count", maxResults: "count" }, // official
    optional: { responseContentFormat: "text" } // assumed
  },
  addOrEditJiraIssueComment: {
    adapter: "jira",
    args: { cloudId: "text", issueIdOrKey: "text", commentBody: "text" }, // official
    optional: { contentFormat: "text", responseContentFormat: "text" } // assumed
  },
  listBitbucketRepoPullRequests: {
    adapter: "bitbucket",
    args: { ...repository, state: "text", q: "text" }, // official
    optional: paging // pagelen official, page assumed
  },
  getBitbucketRepoPullRequest: {
    adapter: "bitbucket",
    args: { ...repository, prId: "id" } // prId second-hand
  },
  createBitbucketRepoPullRequest: {
    adapter: "bitbucket",
    args: { ...repository, title: "text", sourceBranch: "text", targetBranch: "text", description: "text" } // second-hand
  },
  listBitbucketRepoPullRequestComments: {
    adapter: "bitbucket",
    args: { ...repository, prId: "id" }, // prId second-hand
    optional: paging // assumed
  },
  addBitbucketRepoPullRequestComment: {
    adapter: "bitbucket",
    args: { ...repository, prId: "id", content: "text", parentCommentId: "id" } // second-hand
  },
  listBitbucketRepoPipelines: {
    adapter: "bitbucket",
    args: repository, // assumed
    optional: { ...paging, sort: "text" } // assumed
  },
  listBitbucketRepoPipelineSteps: {
    adapter: "bitbucket",
    args: { ...repository, pipelineId: "id" }, // pipelineId assumed
    optional: paging // assumed
  },
  getBitbucketRepoPipelineStepLog: {
    adapter: "bitbucket",
    args: { ...repository, pipelineId: "id", stepId: "id" } // pipelineId and stepId assumed
  }
});

export function toolsForAdapter(adapter) {
  return Object.keys(atlassianTools).filter((name) => atlassianTools[name].adapter === adapter);
}

/** The JSON types a property accepts, or null when the schema does not say. */
function declaredTypes(property) {
  if (!property || typeof property !== "object") {
    return null;
  }
  const alternatives = property.anyOf ?? property.oneOf;
  if (Array.isArray(alternatives)) {
    const types = alternatives.map(declaredTypes);
    return types.includes(null) ? null : types.flat();
  }
  return property.type ? [property.type].flat() : null;
}

function accepts(property, kind) {
  const types = declaredTypes(property);
  return !types || types.some((type) => acceptedTypes[kind].includes(type));
}

function resolveName(properties, name) {
  return [name, ...(otherNames[name] ?? [])].find((candidate) => Object.hasOwn(properties, candidate)) ?? name;
}

/** What is wrong with a tool as the server declares it, one sentence per problem. */
export function describeSchemaProblems(tool) {
  const { args, optional = {} } = atlassianTools[tool.name];
  const properties = tool.inputSchema?.properties;
  if (!properties) {
    return [`${tool.name} declares no arguments`];
  }

  const known = { ...optional, ...args };
  const declared = Object.keys(known)
    .map((name) => ({ name: resolveName(properties, name), kind: known[name] }))
    .filter(({ name }) => Object.hasOwn(properties, name));
  const missing = Object.keys(args).filter((name) => !Object.hasOwn(properties, resolveName(properties, name)));
  const mistyped = declared.filter(({ name, kind }) => !accepts(properties[name], kind));
  // nextPageToken exists only from the second page on, so it cannot satisfy a required argument.
  const unexpected = (tool.inputSchema.required ?? []).filter(
    (name) => name === "nextPageToken" || !declared.some((entry) => entry.name === name)
  );
  return [
    ...(missing.length > 0
      ? [`${tool.name} does not take ${missing.join(", ")} (it takes: ${Object.keys(properties).join(", ")})`]
      : []),
    ...mistyped.map(
      ({ name, kind }) => `${tool.name}.${name} is declared as ${declaredTypes(properties[name]).join("|")}, Exodia sends ${kind}`
    ),
    ...(unexpected.length > 0 ? [`${tool.name} also requires ${unexpected.join(", ")}`] : [])
  ];
}

function describeMissingTools(missing, tools) {
  const list = `the server does not list ${missing.join(", ")}`;
  if (tools.has("discover") && tools.has("executeRead") && !tools.has("listJiraIssueComments")) {
    return `${list}. It answered with its short list of primary tools: use the address ${atlassianEndpoint}`;
  }
  if (tools.has("addCommentToJiraIssue")) {
    return `${list}. It lists the names of version 1: use the address ${atlassianEndpoint}`;
  }
  return missing.some((name) => name.includes("Bitbucket"))
    ? `${list}. The Bitbucket workspace must be linked to an Atlassian organization, whose administrator enables the permission groups read_bitbucket and write_bitbucket; with an API token, check its scopes or sign in with a browser instead`
    : `${list}. Check the permission groups read_jira, search_jira and write_jira of your Atlassian organization, and the scopes of the token`;
}

/** Compares the tools a server lists with the ones Exodia calls. */
export function findContractProblems(tools, names) {
  const missing = names.filter((name) => !tools.has(name));
  return [
    ...(missing.length > 0 ? [describeMissingTools(missing, tools)] : []),
    ...names.filter((name) => tools.has(name)).flatMap((name) => describeSchemaProblems(tools.get(name)))
  ];
}

/** Lists that cannot be read past their first page with the arguments the server declares. */
export function findPagingGaps(tools, names) {
  return names.filter(
    (name) =>
      tools.has(name) &&
      atlassianTools[name].optional?.page &&
      !Object.hasOwn(tools.get(name).inputSchema?.properties ?? {}, "page")
  );
}

export function createContractError(problems) {
  return new McpUnavailableError(
    "MCP_CONTRACT_MISMATCH",
    `the Atlassian MCP server does not match what Exodia expects: ${problems.join("; ")}`
  );
}

/** `value` may be a list of equivalent ids, e.g. the uuid and the number of a pipeline: the declared type picks. */
function convertId(value, types) {
  const candidates = [value].flat().filter((candidate) => candidate !== undefined && candidate !== null);
  if (!types) {
    return candidates[0];
  }
  if (types.includes("string")) {
    return types.includes("integer") || types.includes("number") ? candidates[0] : `${candidates[0]}`;
  }
  const numeric = candidates.find((candidate) => /^\d+$/.test(`${candidate}`));
  return numeric === undefined ? candidates[0] : Number(numeric);
}

function convert(value, property, kind) {
  if (kind === "id") {
    return convertId(value, declaredTypes(property));
  }
  return kind === "count" && Number.isFinite(property?.maximum) ? Math.min(value, property.maximum) : value;
}

function isRefusedByEnum(value, property) {
  return typeof value === "string" && Array.isArray(property?.enum) && !property.enum.includes(value);
}

/** The arguments as this server wants them: without optional ones it does not declare. */
export function buildToolArguments(tool, values) {
  const { args, optional = {} } = atlassianTools[tool.name];
  const known = { ...optional, ...args };
  const { properties } = tool.inputSchema;
  const result = {};
  for (const [key, value] of Object.entries(values)) {
    const name = resolveName(properties, key);
    if (value === undefined || !Object.hasOwn(properties, name)) {
      continue;
    }
    if (isRefusedByEnum(value, properties[name])) {
      if (Object.hasOwn(args, key)) {
        throw createContractError([`${tool.name}.${name} does not accept "${value}" (it accepts: ${properties[name].enum.join(", ")})`]);
      }
      continue;
    }
    result[name] = convert(value, properties[name], known[key]);
  }
  return result;
}
