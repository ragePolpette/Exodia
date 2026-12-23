const maxReasonLength = 600;

/** What a person reads on the ticket when Exodia stops. It starts with the mark of Exodia's own comments. */
export function buildStopComment({ reason, pullRequestUrl = "" }) {
  const text = `${reason ?? ""}`.replace(/\s+/g, " ").trim();
  return [
    "[Exodia] Stopped: a person has to decide how this ticket goes on.",
    `Reason: ${text.length > maxReasonLength ? `${text.slice(0, maxReasonLength - 3)}...` : text}`,
    pullRequestUrl ? `Pull request: ${pullRequestUrl}` : null
  ]
    .filter(Boolean)
    .join("\n");
}
