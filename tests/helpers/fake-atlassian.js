import { envelopes, startFakeMcpServer } from "./fake-mcp-server.js";

const text = { type: "string" };
const count = { type: "integer" };
const repository = { workspaceId: text, repoId: text };
const paging = { page: count, pagelen: { type: "integer", maximum: 100 } };

function schema(required, optional = {}) {
  return { type: "object", properties: { ...required, ...optional }, required: Object.keys(required) };
}

/**
 * What the fake declares. The names of the tools are official; several argument names are not
 * confirmed by an official page, see src/mcp/servers/atlassian-contract.js.
 */
export const atlassianSchemas = {
  searchJiraIssuesUsingJql: schema(
    { cloudId: text, jql: text },
    { fields: { type: "array", items: text }, maxResults: count, nextPageToken: text, responseContentFormat: { type: "string", enum: ["markdown", "adf"] } }
  ),
  listJiraIssueComments: schema({ cloudId: text, issueIdOrKey: text }, { startAt: count, maxResults: count }),
  addOrEditJiraIssueComment: schema({ cloudId: text, issueIdOrKey: text, commentBody: text }, { commentId: text }),
  listBitbucketRepoPullRequests: schema(repository, { state: text, q: text, ...paging }),
  getBitbucketRepoPullRequest: schema({ ...repository, prId: count }),
  createBitbucketRepoPullRequest: schema(
    { ...repository, title: text, sourceBranch: text },
    { targetBranch: text, description: text, reviewers: { type: "array", items: text }, closeSourceBranch: { type: "boolean" }, draft: { type: "boolean" } }
  ),
  listBitbucketRepoPullRequestComments: schema({ ...repository, prId: count }, paging),
  addBitbucketRepoPullRequestComment: schema({ ...repository, prId: count, content: text }, { parentCommentId: count }),
  listBitbucketRepoPipelines: schema(repository, { sort: text, ...paging }),
  listBitbucketRepoPipelineSteps: schema({ ...repository, pipelineId: text }, paging),
  getBitbucketRepoPipelineStepLog: schema({ ...repository, pipelineId: text, stepId: text })
};

/** Listed by the real server too. Exodia must never call them. */
export const forbiddenTools = [
  "mergeBitbucketRepoPullRequest",
  "approveBitbucketRepoPullRequest",
  "declineBitbucketRepoPullRequest",
  "requestChangesOnBitbucketRepoPullRequest",
  "createBitbucketRepoCommit",
  "runBitbucketRepoPipeline",
  "deleteJiraIssueComment"
];

export const page = (values, extras = {}) => envelopes.json({ values, pagelen: 50, ...extras });

/** A pull request, a comment and a pipeline as the Bitbucket REST API 2.0 describes them. */
export function pullRequest({ id, branch, target = "main", commit = "a".repeat(40), state = "OPEN", ...extras }) {
  return {
    type: "pullrequest",
    id,
    state,
    title: `Pull request ${id}`,
    description: "",
    source: { branch: { name: branch }, commit: { hash: commit }, repository: { uuid: "{web}", full_name: "acme/web" } },
    destination: { branch: { name: target }, repository: { uuid: "{web}", full_name: "acme/web" } },
    links: { html: { href: `https://bitbucket.example.invalid/acme/web/pull-requests/${id}` } },
    ...extras
  };
}

export function comment({ id, text: raw, name = "Ann", accountId, uuid, parentId, ...extras }) {
  return {
    type: "pullrequest_comment",
    id,
    content: { raw, html: "" },
    user: { display_name: name, ...(accountId ? { account_id: accountId } : {}), ...(uuid ? { uuid } : {}) },
    created_on: "2030-01-01T00:00:00Z",
    deleted: false,
    ...(parentId ? { parent: { id: parentId } } : {}),
    ...extras
  };
}

export function pipeline({ number, commit, result = "SUCCESSFUL", createdOn = "2030-01-01T00:00:00Z", selector, ...extras }) {
  return {
    type: "pipeline",
    uuid: `{00000000-0000-4000-8000-${`${number}`.padStart(12, "0")}}`,
    build_number: number,
    created_on: createdOn,
    state: result === "RUNNING" ? { name: "IN_PROGRESS" } : { name: "COMPLETED", result: { name: result } },
    target: { type: "pipeline_ref_target", commit: { hash: commit }, selector: selector ?? { type: "branches", pattern: "**" } },
    ...extras
  };
}

/** The version 2 server with `tools=all`: every tool, declared with its schema, on several pages. */
export function startFakeAtlassian(handlers = {}, { schemas = atlassianSchemas, extraTools = {}, ...options } = {}) {
  const declared = { ...schemas, ...Object.fromEntries(forbiddenTools.map((name) => [name, schema({})])) };
  const tools = Object.fromEntries(
    Object.keys(declared).map((name) => [name, handlers[name] ?? (() => envelopes.jsonError(`${name} was not expected`, 500))])
  );
  return startFakeMcpServer({ ...tools, ...extraTools }, { schemas: declared, toolsPerPage: 4, ...options });
}
