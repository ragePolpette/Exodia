import { assertRemoteRepository, handleGitWorktreeAction, requireWorkspaceRoot } from "../git-worktree.js";
import { McpToolError, unwrapToolResult } from "../tool-call.js";
import { createPageGuard, isObject, readObject, requireText, unknownShape } from "./response-shapes.js";

const maxTitleLength = 200;
const maxDescriptionLength = 10000;
const maxCommentLength = 10000;
const maxFailureLogLength = 6000;
const truncationNote = "\n\n[description truncated by Exodia]";

const itemsPerPage = 50;
const maxPages = 40;
const maxPipelinePages = 4;

const listPullRequestsTool = "listBitbucketRepoPullRequests";
const getPullRequestTool = "getBitbucketRepoPullRequest";
const createPullRequestTool = "createBitbucketRepoPullRequest";
const listCommentsTool = "listBitbucketRepoPullRequestComments";
const addCommentTool = "addBitbucketRepoPullRequestComment";
const listPipelinesTool = "listBitbucketRepoPipelines";
const listStepsTool = "listBitbucketRepoPipelineSteps";
const getStepLogTool = "getBitbucketRepoPipelineStepLog";

const pipelineStates = {
  SUCCESSFUL: "SUCCESSFUL",
  FAILED: "FAILED",
  ERROR: "FAILED",
  STOPPED: "STOPPED",
  EXPIRED: "STOPPED"
};

function clampText(value, maxLength, suffix = "...") {
  const text = `${value ?? ""}`;
  return text.length > maxLength ? `${text.slice(0, maxLength - suffix.length).trimEnd()}${suffix}` : text;
}

// Always the configured repository: it is never inferred, so nothing can land in another one.
function resolveRepository(payload) {
  const workspaceId = `${payload.workspaceId ?? ""}`.trim();
  const repoId = `${payload.repoId ?? ""}`.trim();
  if (!workspaceId || !repoId) {
    throw new McpToolError(
      "repository_not_configured",
      "set adapters.bitbucket.mcp.workspaceId and adapters.bitbucket.mcp.repoId, as in bitbucket.org/<workspaceId>/<repoId>"
    );
  }
  return { workspaceId, repoId };
}

function requirePositiveInteger(value, name) {
  const numeric = Number(value);
  if (!Number.isInteger(numeric) || numeric < 1) {
    throw new Error(`Bitbucket bridge received an invalid ${name}: "${value ?? ""}"`);
  }
  return numeric;
}

export function buildCreatePullRequestArguments(payload = {}) {
  return {
    ...resolveRepository(payload),
    title: clampText(payload.title, maxTitleLength),
    sourceBranch: payload.sourceBranch,
    targetBranch: `${payload.targetBranch ?? ""}`.trim() || undefined,
    description: clampText(
      payload.description ?? `Automated harness pull request for ${payload.ticket?.key ?? payload.title}`,
      maxDescriptionLength,
      truncationNote
    )
  };
}

export function buildPullRequestArguments(payload = {}) {
  return { ...resolveRepository(payload), prId: requirePositiveInteger(payload.pullRequestId, "pull request id") };
}

export function buildReplyArguments(payload = {}) {
  return {
    ...buildPullRequestArguments(payload),
    parentCommentId: requirePositiveInteger(payload.commentId, "comment id"),
    content: clampText(payload.content, maxCommentLength)
  };
}

/** The page after this one, or null. `next` is an address: only its page parameter is used. */
function findNextPage(toolName, data, { page, received }) {
  if (data.next) {
    const next = URL.canParse(data.next) ? new URL(data.next).searchParams.get("page") : null;
    if (!next) {
      throw unknownShape(toolName, "next names no page", data);
    }
    return next;
  }
  const isPartial = Number.isInteger(data.size)
    ? received < data.size
    : data.values.length > 0 && data.values.length >= (data.pagelen ?? itemsPerPage);
  return isPartial ? `${Number(page) + 1}` : null;
}

/** Yields one page of `values` after the other, without the entries already seen. */
async function* readPages(session, toolName, args, { idOf = (entry) => entry.id } = {}) {
  const findFresh = createPageGuard(toolName, maxPages);
  let page = "1";
  let received = 0;
  while (page) {
    const data = readObject(
      toolName,
      await session.callTool(toolName, { ...args, pagelen: itemsPerPage, ...(page === "1" ? {} : { page }) })
    );
    if (!Array.isArray(data.values)) {
      throw unknownShape(toolName, "values is not a list", data);
    }
    const ids = data.values.map((entry) => {
      const id = isObject(entry) ? idOf(entry) : undefined;
      if (id === undefined || id === null) {
        throw unknownShape(toolName, "an entry has no id", entry);
      }
      return `${id}`;
    });
    const fresh = findFresh(ids);
    received += ids.length;
    yield data.values.filter((_entry, index) => fresh[index]);

    page = findNextPage(toolName, data, { page, received });
    if (page && !(await session.declares(toolName, "page"))) {
      throw new McpToolError("paging_unsupported", `${toolName} has more results than Exodia can ask for`, { toolName });
    }
  }
}

function toPullRequest(toolName, data, { workspaceId, repoId }) {
  if (!Number.isInteger(data.id)) {
    throw unknownShape(toolName, "id is missing", data);
  }
  return {
    id: data.id,
    title: data.title ?? "",
    link:
      data.links?.html?.href ??
      `https://bitbucket.org/${encodeURIComponent(workspaceId)}/${encodeURIComponent(repoId)}/pull-requests/${data.id}`,
    state: requireText(toolName, data, "state").toUpperCase(),
    sourceBranch: requireText(toolName, data, "source.branch.name"),
    targetBranch: data.destination?.branch?.name ?? "",
    description: data.description ?? ""
  };
}

function quote(value) {
  return `"${`${value ?? ""}`.replace(/["\\]/g, "\\$&")}"`;
}

function isFromFork(pullRequest, { workspaceId, repoId }) {
  const source = pullRequest.source?.repository?.full_name;
  return Boolean(source) && source.toLowerCase() !== `${workspaceId}/${repoId}`.toLowerCase();
}

async function findOpenPullRequest(payload, session) {
  const repository = resolveRepository(payload);
  const args = { ...repository, state: "OPEN", q: `source.branch.name = ${quote(payload.sourceBranch)} AND state = "OPEN"` };
  for await (const page of readPages(session, listPullRequestsTool, args)) {
    // Checked again here: a filter the server did not apply must not reuse somebody else's work.
    const found = page
      .filter((entry) => !isFromFork(entry, repository))
      .map((entry) => toPullRequest(listPullRequestsTool, entry, repository))
      .find(
        (entry) =>
          entry.state === "OPEN" &&
          entry.sourceBranch === payload.sourceBranch &&
          (!payload.targetBranch || entry.targetBranch === payload.targetBranch)
      );
    if (found) {
      return { pullRequest: found };
    }
  }
  return null;
}

async function openPullRequest(payload, session) {
  try {
    const result = await session.callTool(createPullRequestTool, buildCreatePullRequestArguments(payload));
    return toPullRequest(createPullRequestTool, readObject(createPullRequestTool, result), payload);
  } catch (error) {
    if (!["unknown_response_shape", "outcome_unknown"].includes(error?.code)) {
      throw error;
    }
    // It may exist all the same: look for it instead of opening a second one later.
    const existing = await findOpenPullRequest(payload, session).catch(() => null);
    if (existing) {
      return existing.pullRequest;
    }
    throw error;
  }
}

async function readPullRequest(payload, session) {
  const result = await session.callTool(getPullRequestTool, buildPullRequestArguments(payload));
  return readObject(getPullRequestTool, result);
}

function toComment(comment) {
  const author = comment.user;
  if (author === undefined || typeof comment.content?.raw !== "string") {
    throw unknownShape(listCommentsTool, "a comment has no user or no content.raw", comment);
  }
  // Names can be changed by anybody: only these ids say who wrote a comment. A deleted user has none.
  const authorIds = [author?.account_id, author?.uuid].filter(Boolean);
  if (author && authorIds.length === 0) {
    throw unknownShape(listCommentsTool, "the author of a comment has neither account_id nor uuid", author);
  }
  return {
    id: comment.id,
    author: author?.display_name ?? "",
    authorIds,
    text: comment.content.raw,
    createdAt: comment.created_on ?? "",
    parentId: comment.parent?.id ?? null,
    filePath: comment.inline?.path ?? "",
    line: comment.inline?.to ?? comment.inline?.from ?? null
  };
}

async function listPullRequestComments(payload, session) {
  const comments = [];
  for await (const page of readPages(session, listCommentsTool, buildPullRequestArguments(payload))) {
    comments.push(...page.filter((comment) => !comment.deleted && !comment.pending).map(toComment));
  }
  return { comments };
}

/** Abbreviated on one side or the other, the shorter hash must be the beginning of the longer one. */
function isSameCommit(left, right) {
  const [short, long] = [`${left ?? ""}`, `${right ?? ""}`].sort((one, other) => one.length - other.length);
  return short.length >= 7 && long.toLowerCase().startsWith(short.toLowerCase());
}

/** A push runs one pipeline and an open pull request another one: each has its own result. */
function describeTrigger({ target = {} }) {
  if (target.pullrequest || target.type === "pipeline_pullrequest_target") {
    return `pull-request:${target.selector?.pattern ?? ""}`;
  }
  return `${target.selector?.type ?? "default"}:${target.selector?.pattern ?? ""}`;
}

/**
 * The latest pipeline of every trigger, for the commit the pull request stands at now. The result
 * of an older commit says nothing about the code under review.
 */
async function listHeadPipelines(payload, session) {
  const headCommit = requireText(getPullRequestTool, await readPullRequest(payload, session), "source.commit.hash");
  const newestFirst = await session.declares(listPipelinesTool, "sort");
  const pages = readPages(
    session,
    listPipelinesTool,
    { ...resolveRepository(payload), sort: "-created_on" },
    { idOf: (pipeline) => pipeline.uuid }
  );
  const found = [];
  let readCount = 0;
  let complete = true;
  for await (const page of pages) {
    readCount += 1;
    if (page.length > 0 && !page.some((pipeline) => pipeline.target?.commit?.hash)) {
      throw unknownShape(listPipelinesTool, "target.commit.hash is missing", page[0]);
    }
    const matching = page.filter((pipeline) => isSameCommit(pipeline.target?.commit?.hash, headCommit));
    found.push(...matching);
    // The pipelines of one commit sit together: an older one after them ends the search.
    const isPast = found.length > 0 && page.length > 0 && !matching.includes(page.at(-1));
    if (newestFirst && (isPast || readCount >= maxPipelinePages)) {
      complete = isPast;
      break;
    }
  }

  const latest = new Map();
  for (const pipeline of found) {
    const trigger = describeTrigger(pipeline);
    const known = latest.get(trigger);
    if (!known || Date.parse(pipeline.created_on) > Date.parse(known.created_on)) {
      latest.set(trigger, pipeline);
    }
  }
  return { headCommit, pipelines: [...latest.entries()], complete };
}

function toPipelineState({ state }) {
  const name = requireText(listPipelinesTool, { state }, "state.name").toUpperCase();
  return name === "COMPLETED" ? (pipelineStates[`${state.result?.name ?? ""}`.toUpperCase()] ?? "UNKNOWN") : "INPROGRESS";
}

function toStatus([trigger, pipeline], { workspaceId, repoId }) {
  return {
    key: `bitbucket-pipelines:${trigger}`,
    name: "Bitbucket Pipelines",
    state: toPipelineState(pipeline),
    description: pipeline.build_number ? `pipeline #${pipeline.build_number}` : "",
    url: pipeline.build_number
      ? `https://bitbucket.org/${workspaceId}/${repoId}/pipelines/results/${pipeline.build_number}`
      : `${pipeline.uuid}`,
    createdAt: pipeline.created_on ?? "",
    updatedAt: pipeline.completed_on ?? pipeline.created_on ?? ""
  };
}

function unknownStatus(key, description) {
  return { key, name: key, state: "UNKNOWN", description, url: "", createdAt: "", updatedAt: "" };
}

/** What is not known is reported as UNKNOWN: Exodia never claims a green build it has not seen. */
async function listPullRequestStatuses(payload, session) {
  const externalBuilds = unknownStatus("external-builds", "the Atlassian MCP server does not show the builds of other CI systems");
  let result;
  try {
    result = await listHeadPipelines(payload, session);
  } catch (error) {
    // Refused by the server, e.g. because the repository does not use Pipelines, or too long to read.
    if (error instanceof McpToolError && error.toolName === listPipelinesTool && error.code !== "unknown_response_shape") {
      return { statuses: [unknownStatus("bitbucket-pipelines", `not readable: ${error.message}`), externalBuilds] };
    }
    throw error;
  }

  const { headCommit, pipelines, complete } = result;
  const commit = headCommit.slice(0, 12);
  return {
    statuses: [
      ...(pipelines.length > 0
        ? pipelines.map((entry) => toStatus(entry, resolveRepository(payload)))
        : [
            unknownStatus(
              "bitbucket-pipelines",
              complete ? `no pipeline has run for commit ${commit}` : `no recent pipeline has run for commit ${commit}`
            )
          ]),
      externalBuilds
    ]
  };
}

async function readStepLog(session, args) {
  try {
    const { data, texts } = unwrapToolResult(await session.callTool(getStepLogTool, args));
    const log = isObject(data) ? data.log : texts.join("\n");
    return typeof log === "string" ? log : `[the log is not available: ${unknownShape(getStepLogTool, "no text", data).message}]`;
  } catch (error) {
    if (error instanceof McpToolError) {
      return `[the log is not available: ${error.message}]`;
    }
    throw error;
  }
}

function isFailedStep(step) {
  requireText(listStepsTool, step, "state.name");
  return ["FAILED", "ERROR"].includes(`${step.state.result?.name ?? ""}`.toUpperCase());
}

async function getPullRequestFailureOutput(payload, session) {
  const { headCommit, pipelines } = await listHeadPipelines(payload, session);
  const steps = [];
  for (const [, pipeline] of pipelines.filter(([, entry]) => toPipelineState(entry) === "FAILED")) {
    const args = { ...resolveRepository(payload), pipelineId: [pipeline.uuid, pipeline.build_number] };
    for await (const page of readPages(session, listStepsTool, args, { idOf: (step) => step.uuid })) {
      for (const step of page.filter(isFailedStep)) {
        const log = await readStepLog(session, { ...args, stepId: step.uuid });
        steps.push({
          pipeline: pipeline.build_number ?? null,
          commitSha: headCommit,
          step: step.name ?? "",
          // The end of a build log carries the error; the whole may be hundreds of kilobytes.
          log: log.slice(-maxFailureLogLength)
        });
      }
    }
  }
  return { steps };
}

// Reads and one reply: approving, merging and declining stay out of Exodia's reach on purpose.
const pullRequestActions = {
  findOpenPullRequest,
  openPullRequest,
  async getPullRequest(payload, session) {
    return toPullRequest(getPullRequestTool, await readPullRequest(payload, session), payload);
  },
  listPullRequestComments,
  listPullRequestStatuses,
  getPullRequestFailureOutput,
  async replyToPullRequestComment(payload, session) {
    // The reply exists by now: an answer without its id is no reason to post it twice.
    const { data } = unwrapToolResult(await session.callTool(addCommentTool, buildReplyArguments(payload)));
    return { commentId: data?.id ?? null };
  }
};

export async function handleBitbucketRequest({ action, payload, session }) {
  if (Object.hasOwn(pullRequestActions, action)) {
    return pullRequestActions[action](payload, session);
  }

  if (action === "pushBranch") {
    await assertRemoteRepository(requireWorkspaceRoot(payload, action), resolveRepository(payload));
    // A pushed branch without a pull request is in the way of the next attempt, so look first.
    await session.requireTools([createPullRequestTool]);
  }

  const result = await handleGitWorktreeAction(action, payload);
  if (result === undefined) {
    throw new Error(`Unsupported Bitbucket MCP action: ${action}`);
  }

  return result;
}
