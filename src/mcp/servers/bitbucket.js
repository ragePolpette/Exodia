import { assertRemoteRepository, handleGitWorktreeAction, requireWorkspaceRoot } from "../git-worktree.js";
import { isSameCommit } from "../../process/run-git.js";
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
const maxPipelineReadingMs = 15000;
// The pipeline of the last push may have started before the pull request was opened.
const pipelineMarginMs = 24 * 60 * 60 * 1000;

const listPullRequestsTool = "listBitbucketRepoPullRequests";
const getPullRequestTool = "getBitbucketRepoPullRequest";
const createPullRequestTool = "createBitbucketRepoPullRequest";
const listCommentsTool = "listBitbucketRepoPullRequestComments";
const addCommentTool = "addBitbucketRepoPullRequestComment";
const listPipelinesTool = "listBitbucketRepoPipelines";
const listStepsTool = "listBitbucketRepoPipelineSteps";
const getStepLogTool = "getBitbucketRepoPipelineStepLog";

// One call for each: the tool takes a single state, and without one it lists only what is open.
const closedStates = ["MERGED", "DECLINED", "SUPERSEDED"];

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

/**
 * The page after this one, or null. `next` is an address: only its page parameter is used. When the
 * answer does not say whether more is left, only an empty page does: the server may use smaller
 * pages than it was asked for. `sentLength` is the page length it was asked for, if it takes one.
 */
function findNextPage(toolName, data, { page, received, sentLength, canTurn }) {
  if (data.next) {
    const next = URL.canParse(data.next) ? new URL(data.next).searchParams.get("page") : null;
    if (!next) {
      throw unknownShape(toolName, "next names no page", data);
    }
    return next;
  }
  const count = data.values.length;
  const following = `${Number(page) + 1}`;
  if (count === 0) {
    return null;
  }
  if (Number.isInteger(data.size)) {
    return received < data.size ? following : null;
  }
  if (Number.isInteger(data.pagelen)) {
    return count < data.pagelen && data.hasMore !== true ? null : following;
  }
  const isShort = data.hasMore !== true && count < (sentLength ?? 0);
  return !canTurn && isShort ? null : following;
}

/** Yields one page of `values` after the other, without the entries already seen. */
async function* readPages(session, toolName, args, { idOf = (entry) => entry.id } = {}) {
  const findFresh = createPageGuard(toolName, maxPages);
  const sent = await session.prepare(toolName, { ...args, pagelen: itemsPerPage, page: "2" });
  const canTurn = Object.hasOwn(sent, "page");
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

    page = findNextPage(toolName, data, { page, received, sentLength: sent.pagelen, canTurn });
    if (page && !canTurn) {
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
    headCommit: data.source.commit?.hash ?? "",
    createdAt: data.created_on ?? "",
    description: data.description ?? ""
  };
}

function quote(value) {
  return `"${`${value ?? ""}`.replace(/["\\]/g, "\\$&")}"`;
}

function isSameText(left, right) {
  return `${left}`.toLowerCase() === `${right}`.toLowerCase();
}

/** After a renaming the old address still works, but nothing Exodia compares with it matches any more. */
function assertConfiguredRepository({ destination }, { workspaceId, repoId }) {
  const name = destination?.repository?.full_name;
  if (name && !isSameText(name, `${workspaceId}/${repoId}`)) {
    throw new McpToolError(
      "repository_renamed",
      `the pull requests of ${workspaceId}/${repoId} belong to ${name}: change adapters.bitbucket.mcp.workspaceId and repoId`,
      { toolName: listPullRequestsTool }
    );
  }
}

/** A branch of a fork may have the same name. The two sides are compared with each other, not with the configuration. */
function comesFromFork(pullRequest, { workspaceId, repoId }) {
  const source = pullRequest.source.repository;
  if (source === null) {
    return true; // The fork was deleted.
  }
  const target = pullRequest.destination?.repository ?? { full_name: `${workspaceId}/${repoId}` };
  const key = ["uuid", "full_name"].find((name) => source?.[name] && target[name]);
  if (!key) {
    throw unknownShape(listPullRequestsTool, "source.repository is missing", pullRequest);
  }
  return !isSameText(source[key], target[key]);
}

/** The pull requests in one state that come from `sourceBranch` of the configured repository. */
async function* readBranchPullRequests(payload, session, state) {
  const repository = resolveRepository(payload);
  const args = { ...repository, state, q: `source.branch.name = ${quote(payload.sourceBranch)} AND state = "${state}"` };
  for await (const page of readPages(session, listPullRequestsTool, args)) {
    // Checked again here: a filter the server did not apply must not reuse somebody else's work.
    for (const entry of page) {
      const pullRequest = toPullRequest(listPullRequestsTool, entry, repository);
      assertConfiguredRepository(entry, repository);
      if (pullRequest.state !== state || pullRequest.sourceBranch !== payload.sourceBranch) {
        continue;
      }
      if (payload.targetBranch && requireText(listPullRequestsTool, entry, "destination.branch.name") !== payload.targetBranch) {
        continue;
      }
      if (!comesFromFork(entry, repository)) {
        yield pullRequest;
      }
    }
  }
}

async function findOpenPullRequest(payload, session) {
  for await (const pullRequest of readBranchPullRequests(payload, session, "OPEN")) {
    return { pullRequest };
  }
  return null;
}

/** All of them: the name of a branch can have been used before. */
async function findClosedPullRequests(payload, session) {
  const pullRequests = [];
  for (const state of closedStates) {
    for await (const pullRequest of readBranchPullRequests(payload, session, state)) {
      pullRequests.push(pullRequest);
    }
  }
  return { pullRequests };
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

/** A push runs one pipeline and an open pull request another one: each has its own result. */
function describeTrigger({ target = {} }) {
  if (target.pullrequest || target.type === "pipeline_pullrequest_target") {
    return `pull-request:${target.selector?.pattern ?? ""}`;
  }
  return `${target.selector?.type ?? "default"}:${target.selector?.pattern ?? ""}`;
}

function isSignInLost(error) {
  return error?.code === "MCP_SIGN_IN_REQUIRED";
}

/** Gives up on `promise` after `ms`; whatever it still does is ended with the session. */
async function withTimeLimit(promise, ms) {
  let timer;
  const limit = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("the server takes too long")), Math.max(0, ms));
  });
  promise.catch(() => {});
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

/**
 * The latest pipeline of every trigger, for the commit the pull request stands at now. The result
 * of an older commit says nothing about the code under review.
 *
 * `gap` says why some may be missing, whatever the reason: what was read until then still counts.
 * `isOrdered` is about what the server answered, not about what it was asked for.
 */
async function listHeadPipelines(payload, session) {
  const pullRequest = await readPullRequest(payload, session);
  const headCommit = requireText(getPullRequestTool, pullRequest, "source.commit.hash");
  const oldestOfInterest = Date.parse(pullRequest.created_on) - pipelineMarginMs;
  const endsAt = Date.now() + Math.min(maxPipelineReadingMs, session.timeLeft() / 2);
  const pages = readPages(
    session,
    listPipelinesTool,
    { ...resolveRepository(payload), sort: "-created_on" },
    { idOf: (pipeline) => pipeline.uuid }
  );
  const found = [];
  let gap = "";
  let seen = 0;
  let isOrdered = false;
  let lastTime = Infinity;
  try {
    for (let count = 1; ; count += 1) {
      const { done, value: page } = await withTimeLimit(pages.next(), endsAt - Date.now());
      if (done) {
        break;
      }
      if (page.length > 0 && !page.some((pipeline) => pipeline.target?.commit?.hash)) {
        throw unknownShape(listPipelinesTool, "target.commit.hash is missing", page[0]);
      }
      found.push(...page.filter((pipeline) => isSameCommit(pipeline.target?.commit?.hash, headCommit)));
      for (const pipeline of page) {
        const time = Date.parse(pipeline.created_on);
        seen += 1;
        // One pipeline alone shows no order.
        isOrdered = time <= lastTime && (isOrdered || seen <= 2) && seen > 1;
        lastTime = time;
      }
      if (isOrdered && lastTime < oldestOfInterest) {
        break;
      }
      if (isOrdered && count >= maxPipelinePages) {
        gap = `only the last ${count} pages of pipelines were read`;
        break;
      }
    }
  } catch (error) {
    if (isSignInLost(error)) {
      throw error;
    }
    gap = error.message;
  }

  const latest = new Map();
  for (const pipeline of found) {
    const trigger = describeTrigger(pipeline);
    const known = latest.get(trigger);
    if (!known || Date.parse(pipeline.created_on) > Date.parse(known.created_on)) {
      latest.set(trigger, pipeline);
    }
  }
  return { headCommit, pipelines: [...latest.entries()], gap, isOrdered };
}

function toPipelineState({ state }) {
  const name = `${state?.name ?? ""}`.toUpperCase();
  if (name !== "COMPLETED") {
    return name ? "INPROGRESS" : "UNKNOWN";
  }
  return pipelineStates[`${state.result?.name ?? ""}`.toUpperCase()] ?? "UNKNOWN";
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
  const { headCommit, pipelines, gap, isOrdered } = await listHeadPipelines(payload, session);
  const statuses = pipelines.map((entry) => toStatus(entry, resolveRepository(payload)));
  // Without an order the pipelines that were not read may be the later ones.
  const mayBeOutdated = gap && !isOrdered;
  return {
    statuses: [
      ...statuses.map((status) => (mayBeOutdated && status.state === "SUCCESSFUL" ? { ...status, state: "UNKNOWN" } : status)),
      ...(gap ? [{ ...unknownStatus("bitbucket-pipelines", `not completely readable: ${gap}`), incomplete: true }] : []),
      ...(!gap && statuses.length === 0
        ? [unknownStatus("bitbucket-pipelines", `no pipeline has run for commit ${headCommit.slice(0, 12)}`)]
        : []),
      unknownStatus("external-builds", "the Atlassian MCP server does not show the builds of other CI systems")
    ]
  };
}

async function readStepLog(session, args) {
  try {
    const { data, texts } = unwrapToolResult(await session.callTool(getStepLogTool, args));
    const log = isObject(data) ? data.log : texts.join("\n");
    return typeof log === "string" ? log : `[the log is not available: ${unknownShape(getStepLogTool, "no text", data).message}]`;
  } catch (error) {
    if (isSignInLost(error)) {
      throw error;
    }
    return `[the log is not available: ${error.message}]`;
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
  findClosedPullRequests,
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

  // Before the paid work too: a worktree of another repository could not be published at the end.
  if (["prepareWorktree", "checkoutPullRequestBranch", "pushBranch"].includes(action)) {
    await assertRemoteRepository(requireWorkspaceRoot(payload, action), {
      ...resolveRepository(payload),
      allowedHosts: payload.allowedRemoteHosts
    });
  }
  // A pushed branch without a pull request is in the way of the next attempt, so look first.
  if (action === "pushBranch" && !payload.hasPullRequest) {
    await session.requireTools([createPullRequestTool]);
  }

  const result = await handleGitWorktreeAction(action, payload);
  if (result === undefined) {
    throw new Error(`Unsupported Bitbucket MCP action: ${action}`);
  }

  return result;
}
