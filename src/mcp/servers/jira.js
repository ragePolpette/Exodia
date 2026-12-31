import { McpToolError, unwrapToolResult } from "../tool-call.js";
import { createPageGuard, isObject, readObject, requireText, unknownShape } from "./response-shapes.js";

const searchTool = "searchJiraIssuesUsingJql";
const listCommentsTool = "listJiraIssueComments";
const addCommentTool = "addOrEditJiraIssueComment";
const ticketFields = ["summary", "description", "issuetype", "priority", "status", "created", "labels", "project"];
const commentsPerPage = 50;
const maxCommentPages = 40;

/** A document that arrives as text, or the text itself. */
function parseDocument(value) {
  if (typeof value !== "string" || !value.trimStart().startsWith("{")) {
    return value;
  }
  try {
    const parsed = JSON.parse(value);
    return parsed?.type === "doc" ? parsed : value;
  } catch {
    return value;
  }
}

/**
 * Takes back the escapes of a server that turns a comment into markdown: "\[Interaction 1\]" is
 * the "[Interaction 1]" a person sees. Code is not escaped, so it stays as it is.
 */
function unescapeMarkdown(text) {
  return text
    .split(/(```[\s\S]*?(?:```|$)|`[^`\n]*`)/)
    .map((part, index) => (index % 2 === 1 ? part : part.replace(/\\([!-/:-@[-`{-~])/g, "$1")))
    .join("");
}

function toCommentText(body) {
  const document = parseDocument(body);
  return typeof document === "string" ? unescapeMarkdown(document) : adfToPlainText(document);
}

function adfToPlainText(value) {
  if (typeof value === "string") {
    return value;
  }

  if (!value || typeof value !== "object") {
    return "";
  }

  if (Array.isArray(value)) {
    return value.map((item) => adfToPlainText(item)).filter(Boolean).join("\n");
  }

  if (value.type === "text") {
    return value.text ?? "";
  }

  if (Array.isArray(value.content)) {
    return value.content.map((item) => adfToPlainText(item)).filter(Boolean).join("\n");
  }

  return "";
}

function toJiraTicket(issue) {
  const key = requireText(searchTool, issue, "key");
  if (!isObject(issue.fields)) {
    throw unknownShape(searchTool, "fields is missing in an issue", issue);
  }
  return {
    key,
    projectKey: issue.fields.project?.key ?? key.split("-")[0],
    summary: requireText(searchTool, issue, "fields.summary"),
    description: adfToPlainText(parseDocument(issue.fields.description)),
    issueType: issue.fields.issuetype?.name ?? "",
    priority: issue.fields.priority?.name ?? "",
    status: issue.fields.status?.name ?? "",
    created: issue.fields.created ?? "",
    labels: issue.fields.labels ?? []
  };
}

function toJiraComment(comment) {
  if (!isObject(comment) || comment.id === undefined || comment.body === undefined) {
    throw unknownShape(listCommentsTool, "a comment has no id or body", comment);
  }
  return {
    id: `${comment.id}`.trim(),
    text: toCommentText(comment.body),
    createdAt: comment.created ?? "",
    author: comment.author?.displayName ?? "",
    authorId: comment.author?.accountId ?? "",
    authorEmail: comment.author?.emailAddress ?? ""
  };
}

/** The list at `key`, plain or wrapped in {nodes}: Atlassian documents both for issues. */
function readList(toolName, data, key) {
  const list = data[key]?.nodes ?? data[key];
  if (!Array.isArray(list)) {
    throw unknownShape(toolName, `${key} is not a list`, data);
  }
  return list;
}

function requireCloudId(payload) {
  const cloudId = `${payload.cloudId ?? ""}`.trim();
  if (!cloudId) {
    throw new McpToolError("cloud_id_missing", "set adapters.jira.mcp.cloudId to the site to work on, e.g. your-site.atlassian.net");
  }
  return cloudId;
}

async function listComments(payload, callTool, prepare) {
  const comments = [];
  const findFresh = createPageGuard(listCommentsTool, maxCommentPages);
  const sent = await prepare(listCommentsTool, { startAt: commentsPerPage, maxResults: commentsPerPage });
  let startAt = 0;
  for (;;) {
    const data = readObject(
      listCommentsTool,
      await callTool(listCommentsTool, {
        cloudId: requireCloudId(payload),
        issueIdOrKey: payload.ticketKey,
        startAt,
        maxResults: commentsPerPage,
        responseContentFormat: "markdown"
      })
    );
    const page = readList(listCommentsTool, data, "comments").map(toJiraComment);
    const fresh = findFresh(page.map((comment) => comment.id));
    comments.push(...page.filter((_comment, index) => fresh[index]));
    startAt += page.length;
    // Without a total, only an empty page says that nothing is left: the server may use smaller pages.
    if (page.length === 0 || data.isLast === true || startAt >= (data.total ?? Number.POSITIVE_INFINITY)) {
      return { comments };
    }
    if (sent.startAt === undefined) {
      if (data.total === undefined && page.length < (sent.maxResults ?? 0)) {
        return { comments };
      }
      throw new McpToolError("paging_unsupported", `${listCommentsTool} has more results than Exodia can ask for`, {
        toolName: listCommentsTool
      });
    }
  }
}

export async function handleJiraRequest({ action, payload, callTool, prepare = async (_name, values) => values }) {
  if (action === "addTicketComment") {
    // Without a comment id the tool adds a comment; Exodia never sends one, so it never edits.
    const { data } = unwrapToolResult(
      await callTool(addCommentTool, {
        cloudId: requireCloudId(payload),
        issueIdOrKey: payload.ticketKey,
        commentBody: payload.body,
        contentFormat: "markdown",
        responseContentFormat: "markdown"
      })
    );
    // The comment exists by now: an answer without its id is no reason to post it twice.
    const id = `${data?.id ?? data?.comment?.id ?? ""}`;
    return { id, commentId: id, createdAt: data?.created ?? new Date().toISOString() };
  }

  if (action === "listTicketComments") {
    return listComments(payload, callTool, prepare);
  }

  const data = readObject(
    searchTool,
    await callTool(searchTool, {
      cloudId: requireCloudId(payload),
      jql: action === "searchTicketsByFilter" ? `filter = ${payload.filterId}` : payload.jql,
      fields: ticketFields,
      maxResults: payload.maxResults ?? 50,
      responseContentFormat: payload.responseContentFormat ?? "markdown"
    })
  );
  return {
    tickets: readList(searchTool, data, "issues").map(toJiraTicket),
    nextPageToken: data.nextPageToken ?? "",
    isLast: data.isLast ?? true
  };
}
