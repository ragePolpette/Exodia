import { redactText } from "../security/redaction.js";
import { collectInteractionTags } from "../interaction/interaction-contracts.js";
import { extractPathHints } from "../targeting/path-hints.js";

const maxEvidenceEpisodes = 5;

function unique(values) {
  return [...new Set(values.filter(Boolean))];
}

// Not "product/repository": a later analysis takes that for the name of the repository.
function describeTarget(productTarget, repoTarget) {
  return `repository ${repoTarget}, product ${productTarget}`;
}

function joinSentences(values) {
  return values
    .map((value) => `${value ?? ""}`.trim())
    .filter(Boolean)
    .map((value) => (/[.!?]$/.test(value) ? value : `${value}.`))
    .join(" ");
}

export function buildTriageInsight(ticket, mapping, decision, redaction) {
  // Skipped tickets repeat an earlier decision: there is nothing new to remember.
  if (!decision || decision.status_decision.startsWith("skipped_")) {
    return null;
  }

  const pathHints = extractPathHints(mapping?.hints);
  const shouldStore =
    decision.status_decision !== "feasible" ||
    (decision.confidence ?? 0) >= 0.78 ||
    pathHints.length > 0 ||
    (mapping?.blockers ?? []).length > 0;

  if (!shouldStore) {
    return null;
  }

  return {
    phase: "triage",
    eventType: "ticket_triage",
    context: redactText(ticket.summary ?? "", redaction),
    ticketKey: ticket.key,
    productTarget: decision.product_target,
    repoTarget: decision.repo_target,
    confidence: decision.confidence ?? 0.5,
    tags: unique([
      "triage",
      decision.status_decision,
      decision.product_target,
      decision.repo_target
    ]),
    content: redactText([
      `${ticket.key} triage => ${describeTarget(decision.product_target, decision.repo_target)} [${decision.status_decision}]`,
      decision.short_reason,
      decision.implementation_hint ? `hint: ${decision.implementation_hint}` : "",
      pathHints.length > 0 ? `paths: ${pathHints.join(", ")}` : ""
    ]
      .filter(Boolean)
      .join(" | "), redaction),
    metadata: {
      summary: redactText(ticket.summary, redaction),
      statusDecision: decision.status_decision,
      blockers: mapping?.blockers ?? [],
      recheckConditions: decision.recheck_conditions ?? [],
      pathHints: pathHints.map((hint) => redactText(hint, redaction))
    }
  };
}

export function buildExecutionInsight(ticket, decision, result, redaction) {
  if (!result) {
    return null;
  }

  const interestingStatuses = new Set([
    "pr_opened",
    "blocked",
    "not_feasible",
    "skipped_low_confidence"
  ]);

  if (!interestingStatuses.has(result.status)) {
    return null;
  }

  return {
    phase: "execution",
    eventType: result.status === "pr_opened" ? "pr_opened" : "ticket_execution",
    context: redactText(result.implementationSummary || ticket.summary || "", redaction),
    ticketKey: ticket.key,
    productTarget: result.productTarget ?? decision?.product_target ?? ticket.productTarget ?? "unknown",
    repoTarget: result.repoTarget ?? decision?.repo_target ?? ticket.repoTarget ?? "UNKNOWN",
    confidence: decision?.confidence ?? 0.5,
    tags: unique([
      "execution",
      result.status,
      result.productTarget ?? decision?.product_target,
      result.repoTarget ?? decision?.repo_target
    ]),
    content: redactText([
      `${ticket.key} execution => ${result.status}`,
      result.reason,
      result.branchName ? `branch: ${result.branchName}` : "",
      result.pullRequestUrl ? `pr: ${result.pullRequestUrl}` : ""
    ]
      .filter(Boolean)
      .join(" | "), redaction),
    metadata: {
      summary: redactText(ticket.summary, redaction),
      status: result.status,
      branchName: result.branchName ?? "",
      pullRequestUrl: redactText(result.pullRequestUrl ?? "", redaction),
      changedFiles: (result.changedFiles ?? []).slice(0, 20)
    }
  };
}

export function buildClarificationInsight(ticket, interaction, summary, redaction) {
  if (!interaction?.response?.text || !summary) {
    return null;
  }

  const source = interaction.response.source ?? "human";
  const productTarget =
    interaction.context?.productTarget ??
    ticket.productTarget ??
    ticket.product_target ??
    "unknown";
  const repoTarget =
    interaction.context?.repoTarget ??
    ticket.repoTarget ??
    ticket.repo_target ??
    "UNKNOWN";

  const question = redactText(interaction.question ?? "", redaction);
  const answer = redactText(interaction.response.text, redaction);
  // Approving a candidate says "go on", not something worth remembering about the product.
  const humanValidated = interaction.phase !== "candidate_approval";

  return {
    phase: "interaction",
    eventType: "human_answer",
    context: question,
    humanValidated,
    memory: humanValidated
      ? {
          type: "decision",
          title: redactText(`${ticket.key}: ${ticket.summary || "human clarification"}`, redaction),
          statement: `${ticket.key} (${describeTarget(productTarget, repoTarget)}): ${answer}`,
          why: question
            ? `Answer given by an authorized person to: ${question}`
            : "Answer given by an authorized person to a question from Exodia",
          evidence: [{ kind: "external", ref: `ticket:${ticket.key}#${interaction.id}` }]
        }
      : null,
    ticketKey: ticket.key,
    productTarget,
    repoTarget,
    confidence: 0.82,
    tags: collectInteractionTags(
      interaction.phase,
      source,
      productTarget,
      repoTarget
    ),
    content: redactText(
      `${ticket.key} clarification via ${source}: ${summary}`,
      redaction
    ),
    metadata: {
      summary: redactText(ticket.summary, redaction),
      question,
      response: answer,
      interactionId: interaction.id,
      source,
      phase: interaction.phase
    }
  };
}

/**
 * What a reviewed pull request teaches. A merge is a human validation, so it becomes a durable
 * lesson; anything else stays an observation.
 */
export function buildOutcomeInsight(
  { ticket, pullRequest, outcome, fixSummary = "", cause = "", howTo = "", changedFiles = [], episodeIds = [], reason = "" },
  redaction
) {
  if (!ticket?.key || !["merged", "declined"].includes(outcome)) {
    return null;
  }

  const merged = outcome === "merged";
  const productTarget = ticket.productTarget ?? ticket.product_target ?? "unknown";
  const repoTarget = ticket.repoTarget ?? ticket.repo_target ?? "UNKNOWN";
  const reference = pullRequest?.id ? `pull request ${pullRequest.id}` : "the pull request";
  const summary = redactText(ticket.summary ?? "", redaction);
  const fix = redactText(fixSummary || pullRequest?.title || ticket.summary || "", redaction);
  const link = `${pullRequest?.link ?? ""}`.trim();

  return {
    phase: "outcome",
    eventType: merged ? "pr_merged" : "pr_declined",
    context: redactText(reason, redaction),
    humanValidated: merged,
    memory: merged
      ? {
          type: "lesson",
          title: `${ticket.key}: ${summary || fix}`,
          statement: joinSentences([`${ticket.key} was fixed in ${describeTarget(productTarget, repoTarget)}`, fix]),
          why: joinSentences([
            redactText(cause, redaction) || summary || "See the ticket for the reported problem",
            `A person reviewed and merged ${reference}`
          ]),
          how: redactText(howTo, redaction),
          paths: changedFiles,
          evidence: [
            ...(link ? [{ kind: "external", ref: link }] : []),
            ...unique(episodeIds)
              .slice(-maxEvidenceEpisodes)
              .map((ref) => ({ kind: "episode", ref }))
          ]
        }
      : null,
    ticketKey: ticket.key,
    productTarget,
    repoTarget,
    confidence: merged ? 0.9 : 0.5,
    tags: unique(["outcome", `pr_${outcome}`, productTarget, repoTarget]),
    content: redactText(
      [`${ticket.key} outcome => ${reference} ${outcome}`, fix, reason].filter(Boolean).join(" | "),
      redaction
    ),
    metadata: { summary, outcome, pullRequestId: `${pullRequest?.id ?? ""}` }
  };
}
