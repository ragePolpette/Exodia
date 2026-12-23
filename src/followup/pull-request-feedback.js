import { isFunctionalInteractionResponse } from "../interaction/interaction-contracts.js";

export const replyPrefix = "[Exodia]";
const maxCommentsPerRound = 20;
const maxCommentLength = 4000;

function latestStatusPerKey(statuses) {
  const latest = new Map();
  for (const status of statuses) {
    const known = latest.get(status.key);
    const time = (entry) => Date.parse(entry.updatedAt || entry.createdAt) || 0;
    if (!known || time(status) >= time(known)) {
      latest.set(status.key, status);
    }
  }
  return [...latest.values()];
}

// A new build of the same kind has a new address and a new date.
function failureSignature(status) {
  return [status.key, status.url, status.createdAt].join("|");
}

function normalizeId(value) {
  return `${value ?? ""}`.trim().toLowerCase().replace(/^\{(.*)\}$/, "$1");
}

/** Only the ids of an account count: a display name can be changed by anybody, to anything. */
export function isAuthorizedReviewer(comment, allowedReviewers = []) {
  const allowed = new Set(allowedReviewers.map(normalizeId).filter(Boolean));
  return (comment.authorIds ?? []).some((id) => allowed.has(normalizeId(id)));
}

/**
 * Splits what happened on a pull request into work and noise. Only comments of authorized
 * reviewers count; everybody else's are ignored, whatever they say.
 */
export function selectFeedback({ comments = [], statuses = [], followUp, allowedReviewers = [] }) {
  const known = new Set([...followUp.handledCommentIds, ...followUp.replyIds]);
  const fresh = comments.filter(
    (comment) =>
      !known.has(`${comment.id}`) &&
      !comment.text.trimStart().startsWith(replyPrefix) &&
      isAuthorizedReviewer(comment, allowedReviewers)
  );
  const requests = fresh
    .filter((comment) => isFunctionalInteractionResponse(comment.text))
    .slice(0, maxCommentsPerRound);
  const failures = latestStatusPerKey(statuses).filter(
    (status) => status.state === "FAILED" && !followUp.handledFailures.includes(failureSignature(status))
  );

  return {
    requests,
    // "ok" and "thanks" ask for nothing: they are recorded without a round.
    acknowledgements: fresh.filter((comment) => !isFunctionalInteractionResponse(comment.text)),
    failures,
    failureSignatures: failures.map(failureSignature),
    actionable: requests.length > 0 || failures.length > 0
  };
}

/** The feedback as the agents receive it: a field of the untrusted input, never part of the instructions. */
export function buildReviewFeedback({ pullRequest, feedback, failedSteps = [], round }) {
  return {
    round,
    pullRequest: {
      title: pullRequest.title,
      description: `${pullRequest.description ?? ""}`.slice(0, maxCommentLength)
    },
    comments: feedback.requests.map((comment) => ({
      author: comment.author,
      text: comment.text.slice(0, maxCommentLength),
      filePath: comment.filePath,
      line: comment.line
    })),
    failedBuilds: feedback.failures.map(({ name, key, description }) => ({ name: name || key, description })),
    failedSteps
  };
}
