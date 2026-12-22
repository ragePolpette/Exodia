import { inferChangeType } from "../adapters/bitbucket-adapter.js";
import { redactText } from "../security/redaction.js";

const ellipsis = "...";

/** Cuts after a whole sentence when most of the text survives, otherwise after a word, and shows the cut. */
function compactSingleLine(value, maxLength) {
  const normalized = `${value ?? ""}`.replace(/\s+/g, " ").trim();
  if (!maxLength || normalized.length <= maxLength) {
    return normalized;
  }

  const sentences = normalized.slice(0, maxLength + 1).match(/^.*[.!?](?=\s)/)?.[0] ?? "";
  if (sentences.length >= maxLength / 2) {
    return sentences;
  }

  const words = normalized
    .slice(0, Math.max(0, maxLength - ellipsis.length))
    .replace(/\s+\S*$/, "")
    .replace(/[\s,;:.-]+$/, "");
  return words ? `${words}${ellipsis}` : "";
}

function buildName(prefix, summary, maxLength, fallback) {
  return `${prefix}${compactSingleLine(summary, maxLength ? maxLength - prefix.length : 0) || fallback}`;
}

/** The ticket as it may appear in public names: a branch, a commit, a title. */
export function toPublishableTicket(ticket, redaction) {
  const redact = (value) => (typeof value === "string" ? redactText(value, redaction) : value);
  return { ...ticket, summary: redact(ticket.summary), branchSummary: redact(ticket.branchSummary) };
}

/**
 * Commit message and pull request title of a ticket. Verification checks them and execution uses
 * them: one function for both, so that what is published is what was approved.
 */
export function buildChangeNames(
  ticket,
  analysis,
  { maxCommitMessageLength, maxPullRequestTitleLength } = {},
  redaction = undefined
) {
  const summary = redactText(analysis?.proposedFix?.summary?.trim() || ticket.summary || "", redaction);
  return {
    commitMessage: buildName(
      `${inferChangeType(ticket)}(${ticket.key}): `,
      summary,
      maxCommitMessageLength,
      "implement ticket fix"
    ),
    pullRequestTitle: buildName(`[${ticket.key}] `, summary, maxPullRequestTitleLength, "Implement ticket fix")
  };
}
