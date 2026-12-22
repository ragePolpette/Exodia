import { unwrapToolResult } from "../tool-call.js";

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
  return {
    key: issue.key,
    projectKey: issue.fields?.project?.key ?? issue.projectKey ?? issue.key?.split("-")?.[0] ?? "UNKNOWN",
    summary: issue.fields?.summary ?? issue.summary ?? "",
    description: adfToPlainText(issue.fields?.description ?? issue.description),
    issueType: issue.fields?.issuetype?.name ?? issue.issueType ?? "",
    priority: issue.fields?.priority?.name ?? issue.priority ?? "",
    status: issue.fields?.status?.name ?? issue.status ?? "",
    created: issue.fields?.created ?? issue.created ?? "",
    labels: issue.fields?.labels ?? issue.labels ?? []
  };
}

function toJiraComment(comment) {
  return {
    id: `${comment.id ?? comment.commentId ?? ""}`.trim(),
    text: adfToPlainText(comment.body ?? comment.text ?? comment.content),
    createdAt: comment.created ?? comment.createdAt ?? "",
    author:
      comment.author?.displayName ??
      comment.author?.name ??
      comment.author?.emailAddress ??
      "",
    authorId: comment.author?.accountId ?? "",
    authorEmail: comment.author?.emailAddress ?? ""
  };
}

function extractJiraIssues(payload) {
  const candidate = payload?.data ?? payload?.raw ?? payload;
  if (Array.isArray(candidate)) {
    return candidate;
  }

  return (
    candidate?.issues ??
    candidate?.results ??
    candidate?.items ??
    candidate?.pull_requests ??
    []
  );
}

function extractJiraComments(payload) {
  const candidate = payload?.data ?? payload?.raw ?? payload;
  if (Array.isArray(candidate)) {
    return candidate;
  }

  return (
    candidate?.fields?.comment?.comments ??
    candidate?.comment?.comments ??
    candidate?.comments ??
    []
  );
}

export async function handleJiraRequest({ action, payload, callTool }) {
  if (action === "addTicketComment") {
    const rawResult = await callTool("addCommentToJiraIssue", {
      cloudId: payload.cloudId ?? "",
      issueIdOrKey: payload.ticketKey,
      commentBody: payload.body,
      contentFormat: "markdown",
      responseContentFormat: "markdown"
    });
    const parsed = unwrapToolResult(rawResult);
    return {
      id: parsed.data?.id ?? parsed.data?.comment?.id ?? "",
      commentId: parsed.data?.id ?? parsed.data?.comment?.id ?? "",
      createdAt: parsed.data?.created ?? parsed.data?.createdAt ?? new Date().toISOString()
    };
  }

  if (action === "listTicketComments") {
    const rawResult = await callTool("getJiraIssue", {
      cloudId: payload.cloudId ?? "",
      issueIdOrKey: payload.ticketKey,
      fields: ["comment"],
      responseContentFormat: "markdown"
    });
    const parsed = unwrapToolResult(rawResult);
    return {
      comments: extractJiraComments(parsed).map(toJiraComment)
    };
  }

  if (!["searchTicketsByJql", "searchTicketsByFilter"].includes(action)) {
    throw new Error(`Unsupported Jira MCP action: ${action}`);
  }

  const jql =
    action === "searchTicketsByFilter"
      ? `filter = ${payload.filterId}`
      : payload.jql;
  const cloudId = payload.cloudId ?? "";
  const rawResult = await callTool("searchJiraIssuesUsingJql", {
    cloudId,
    jql,
    maxResults: payload.maxResults ?? 50,
    responseContentFormat: payload.responseContentFormat ?? "markdown"
  });
  const parsed = unwrapToolResult(rawResult);
  const tickets = extractJiraIssues(parsed).map(toJiraTicket);
  return {
    tickets,
    nextPageToken: parsed.data?.nextPageToken ?? "",
    isLast: parsed.data?.isLast ?? true
  };
}
