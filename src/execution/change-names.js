import { inferChangeType } from "../adapters/bitbucket-adapter.js";

function compactSingleLine(value, maxLength) {
  const normalized = `${value ?? ""}`.replace(/\s+/g, " ").trim();
  if (!maxLength || normalized.length <= maxLength) {
    return normalized;
  }

  return normalized
    .slice(0, Math.max(0, maxLength - 1))
    .replace(/\s+\S*$/, "")
    .trim();
}

function buildName(prefix, ticket, analysis, maxLength, fallback) {
  const summary = analysis?.proposedFix?.summary?.trim() || ticket.summary;
  return `${prefix}${compactSingleLine(summary, maxLength ? maxLength - prefix.length : 0) || fallback}`;
}

/**
 * Commit message and pull request title of a ticket. Verification checks them and execution uses
 * them: one function for both, so that what is published is what was approved.
 */
export function buildChangeNames(ticket, analysis, { maxCommitMessageLength, maxPullRequestTitleLength } = {}) {
  return {
    commitMessage: buildName(
      `${inferChangeType(ticket)}(${ticket.key}): `,
      ticket,
      analysis,
      maxCommitMessageLength,
      "implement ticket fix"
    ),
    pullRequestTitle: buildName(`[${ticket.key}] `, ticket, analysis, maxPullRequestTitleLength, "Implement ticket fix")
  };
}
