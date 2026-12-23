import { McpUnavailableError } from "../service-outage.js";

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
const markdown = { contentFormat: "markdown", responseContentFormat: "markdown" };
const unknownBuilds = "builds are reported as unknown";

/**
 * Every Atlassian tool Exodia may call, and nothing else: merging, approving, declining, committing
 * and starting pipelines are absent on purpose.
 *
 * `args` must exist in the schema the server declares. `expected` ones are left out with a warning
 * when the server does not take them, `optional` ones without. `fixed` are the values Exodia always
 * sends, `group` is the permission group (official). A tool with `withoutIt` is not vital: the text
 * says what happens when it cannot be used.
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
    group: "search_jira",
    args: { cloudId: "text", jql: "text" }, // official
    expected: { fields: "list", maxResults: "count" }, // official
    optional: { nextPageToken: "text", responseContentFormat: "text" }, // official; the second for getJiraIssue
    fixed: { responseContentFormat: "markdown" }
  },
  listJiraIssueComments: {
    adapter: "jira",
    group: "read_jira",
    args: { cloudId: "text", issueIdOrKey: "text" }, // official
    expected: { startAt: "count", maxResults: "count" }, // official
    optional: { responseContentFormat: "text" }, // assumed
    fixed: markdown
  },
  addOrEditJiraIssueComment: {
    adapter: "jira",
    group: "write_jira",
    args: { cloudId: "text", issueIdOrKey: "text", commentBody: "text" }, // official
    optional: { contentFormat: "text", responseContentFormat: "text" }, // assumed
    fixed: markdown
  },
  listBitbucketRepoPullRequests: {
    adapter: "bitbucket",
    group: "read_bitbucket",
    args: repository, // official
    // official; only a filter, because Exodia looks at every entry again
    expected: { state: "text", q: "text" },
    optional: paging, // pagelen official, page assumed
    fixed: { state: "OPEN" }
  },
  getBitbucketRepoPullRequest: {
    adapter: "bitbucket",
    group: "read_bitbucket",
    args: { ...repository, prId: "id" } // prId second-hand
  },
  createBitbucketRepoPullRequest: {
    adapter: "bitbucket",
    group: "write_bitbucket",
    args: { ...repository, title: "text", sourceBranch: "text", targetBranch: "text" }, // second-hand
    expected: { description: "text" } // second-hand
  },
  listBitbucketRepoPullRequestComments: {
    adapter: "bitbucket",
    group: "read_bitbucket",
    args: { ...repository, prId: "id" }, // prId second-hand
    optional: paging // assumed
  },
  addBitbucketRepoPullRequestComment: {
    adapter: "bitbucket",
    group: "write_bitbucket",
    args: { ...repository, prId: "id", content: "text", parentCommentId: "id" }, // second-hand
    withoutIt: "review comments are worked on but not answered"
  },
  listBitbucketRepoPipelines: {
    adapter: "bitbucket",
    group: "read_bitbucket",
    args: repository, // assumed
    optional: { ...paging, sort: "text" }, // assumed
    fixed: { sort: "-created_on" },
    withoutIt: unknownBuilds
  },
  listBitbucketRepoPipelineSteps: {
    adapter: "bitbucket",
    group: "read_bitbucket",
    args: { ...repository, pipelineId: "id" }, // pipelineId assumed
    optional: paging, // assumed
    withoutIt: "a failed build is worked on without its log"
  },
  getBitbucketRepoPipelineStepLog: {
    adapter: "bitbucket",
    group: "read_bitbucket",
    args: { ...repository, pipelineId: "id", stepId: "id" }, // pipelineId and stepId assumed
    withoutIt: "a failed build is worked on without its log"
  }
});

export function toolsForAdapter(adapter) {
  return Object.keys(atlassianTools).filter((name) => atlassianTools[name].adapter === adapter);
}

/** The tools a run can come to use: one it never calls must not stop it. */
export function toolsForRun({ asksInTickets, executes, opensPullRequests, tracksPullRequests, followsPullRequests }) {
  return [
    "searchJiraIssuesUsingJql",
    ...(asksInTickets ? ["listJiraIssueComments", "addOrEditJiraIssueComment"] : []),
    ...(executes ? ["listBitbucketRepoPullRequests"] : []),
    ...(opensPullRequests ? ["createBitbucketRepoPullRequest"] : []),
    ...(tracksPullRequests || followsPullRequests ? ["getBitbucketRepoPullRequest"] : []),
    ...(followsPullRequests
      ? [
          "listBitbucketRepoPullRequestComments",
          ...toolsForAdapter("bitbucket").filter((name) => atlassianTools[name].withoutIt)
        ]
      : [])
  ];
}

/** Official: every permission group has one scope, e.g. read_jira and read:jira:agent-interface. */
export function describePermission(name) {
  const { group } = atlassianTools[name];
  return `the permission group ${group} and, with an API token, the scope ${group.replace("_", ":")}:agent-interface`;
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

function isUsable(property, kind) {
  return property !== undefined && accepts(property, kind);
}

function resolveName(properties, name) {
  return [name, ...(otherNames[name] ?? [])].find((candidate) => Object.hasOwn(properties, candidate)) ?? name;
}

/** Why a value of this kind cannot be sent, or an empty string. */
function describeMisfit(property, kind, value) {
  if (!accepts(property, kind)) {
    return `is declared as ${declaredTypes(property).join("|")}, Exodia sends ${kind}`;
  }
  return typeof value === "string" && Array.isArray(property?.enum) && !property.enum.includes(value)
    ? `does not accept "${value}" (it accepts: ${property.enum.join(", ")})`
    : "";
}

/**
 * Compares a tool as the server declares it with what Exodia sends. A problem makes the tool
 * unusable, a warning only means that something is left out.
 */
export function examineTool(tool) {
  const { args, expected = {}, optional = {}, fixed = {} } = atlassianTools[tool.name];
  const properties = tool.inputSchema?.properties;
  if (!properties) {
    return { problems: [`${tool.name} declares no arguments`], warnings: [] };
  }

  const describe = (kinds) =>
    Object.entries(kinds).map(([key, kind]) => {
      const name = resolveName(properties, key);
      const isDeclared = Object.hasOwn(properties, name);
      return { name, isDeclared, misfit: isDeclared ? describeMisfit(properties[name], kind, fixed[key]) : "" };
    });
  const vital = describe(args);
  const wanted = describe(expected);
  const others = describe(optional);
  const missing = Object.keys(args).filter((key) => !Object.hasOwn(properties, resolveName(properties, key)));
  const sent = new Set(
    [...vital, ...wanted, ...others].filter(({ isDeclared, misfit }) => isDeclared && !misfit).map(({ name }) => name)
  );
  // nextPageToken exists only from the second page on, so it cannot satisfy a required argument.
  const unexpected = (tool.inputSchema.required ?? []).filter(
    (name) => name === "nextPageToken" || !(sent.has(name) || vital.some((entry) => entry.name === name))
  );
  return {
    problems: [
      ...(missing.length > 0
        ? [`${tool.name} does not take ${missing.join(", ")} (it takes: ${Object.keys(properties).join(", ")})`]
        : []),
      ...vital.filter(({ misfit }) => misfit).map(({ name, misfit }) => `${tool.name}.${name} ${misfit}`),
      ...(unexpected.length > 0 ? [`${tool.name} also requires ${unexpected.join(", ")}`] : [])
    ],
    warnings: [
      ...wanted.filter(({ isDeclared }) => !isDeclared).map(({ name }) => `${tool.name} does not take ${name}, it is left out`),
      ...[...wanted, ...others]
        .filter(({ misfit }) => misfit)
        .map(({ name, misfit }) => `${tool.name}.${name} ${misfit}: it is left out`)
    ]
  };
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

/**
 * Compares the tools a server lists with the ones Exodia calls. Only a tool that is `needed` and
 * vital can cause a problem; for the others a warning says what Exodia does without them. `strict`
 * is for a tool that is about to be called: then everything that is wrong with it is a problem.
 */
export function compareTools(tools, names, { needed = names, strict = false } = {}) {
  const consequenceOf = (name) => {
    if (strict) {
      return "";
    }
    return needed.includes(name) ? atlassianTools[name].withoutIt : "not needed by this configuration";
  };
  const missing = names.filter((name) => !tools.has(name));
  const vital = missing.filter((name) => !consequenceOf(name));
  const examined = names.filter((name) => tools.has(name)).map((name) => ({ name, ...examineTool(tools.get(name)) }));
  return {
    problems: [
      ...(vital.length > 0 ? [describeMissingTools(vital, tools)] : []),
      ...examined.filter(({ name }) => !consequenceOf(name)).flatMap(({ problems }) => problems)
    ],
    warnings: [
      ...missing.filter(consequenceOf).map((name) => `the server does not list ${name}: ${consequenceOf(name)}`),
      ...examined.flatMap(({ name, problems, warnings }) => [
        ...(consequenceOf(name) ? problems.map((problem) => `${problem}: ${consequenceOf(name)}`) : []),
        ...warnings
      ])
    ]
  };
}

/** Lists that cannot be read past their first page with the arguments the server declares. */
export function findPagingGaps(tools, names) {
  return names.filter((name) => {
    const { page, startAt } = { ...atlassianTools[name].optional, ...atlassianTools[name].expected };
    const properties = tools.get(name)?.inputSchema?.properties;
    return properties && ((page && !isUsable(properties.page, page)) || (startAt && !isUsable(properties.startAt, startAt)));
  });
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

/** The arguments as this server wants them: without the ones it does not declare or would refuse. */
export function buildToolArguments(tool, values) {
  const { args, expected = {}, optional = {} } = atlassianTools[tool.name];
  const known = { ...optional, ...expected, ...args };
  const { properties } = tool.inputSchema;
  const result = {};
  for (const [key, value] of Object.entries(values)) {
    const name = resolveName(properties, key);
    if (value === undefined || !Object.hasOwn(properties, name)) {
      continue;
    }
    const misfit = describeMisfit(properties[name], known[key], value);
    if (!misfit) {
      result[name] = convert(value, properties[name], known[key]);
    } else if (Object.hasOwn(args, key)) {
      throw createContractError([`${tool.name}.${name} ${misfit}`]);
    }
  }
  return result;
}
