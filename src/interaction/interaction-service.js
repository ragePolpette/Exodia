import {
  appendInteractionContext,
  buildInteractionMarkers,
  createInteractionRecord,
  deriveInteractionOverrides,
  hasValidResponseTimestamp,
  isAuthorizedResponder,
  mergeInteractionOverrides,
  normalizeInteractionDestinations,
  parseInteractionCommand,
  resolveApprovalDecision,
  sortInteractionResponses,
  summarizeFunctionalInteractionResponse
} from "./interaction-contracts.js";
import { buildClarificationInsight } from "../memory/semantic-insights.js";
import { redactText } from "../security/redaction.js";
import { SlackMcpTransport } from "./slack-mcp-transport.js";

const approvalPhase = "candidate_approval";

function unique(values) {
  return [...new Set(values.filter(Boolean))];
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function containsMarkerOf(interaction, response) {
  return `${response?.text ?? ""}`.includes(`[Interaction ${interaction.id}]`);
}

/** The question arrived, but the answer that says so was lost, or it never arrived. */
function hasUnclearOutcome(error) {
  return error.code === "MCP_BRIDGE_TIMEOUT" || error.toolCode === "outcome_unknown";
}

function isResponseAfter(sentAt, respondedAt) {
  const sentTimestamp = Date.parse(`${sentAt ?? ""}`);
  const responseTimestamp = Date.parse(`${respondedAt ?? ""}`);
  if (Number.isNaN(sentTimestamp) || Number.isNaN(responseTimestamp)) {
    return false;
  }

  return responseTimestamp >= sentTimestamp;
}

function stripAnswerCommand(response) {
  const { command, body } = parseInteractionCommand(response.text);
  return command === "answer" ? { ...response, text: body } : response;
}

export class InteractionService {
  constructor({
    config = {},
    store,
    jiraAdapter,
    semanticMemoryAdapter,
    ticketMemoryAdapter,
    mcpClient,
    logger,
    securityConfig,
    targeting,
    dryRun = false
  }) {
    this.dryRun = dryRun;
    this.plannedQuestions = new Set();
    this.config = config;
    this.store = store;
    this.jiraAdapter = jiraAdapter;
    this.semanticMemoryAdapter = semanticMemoryAdapter;
    this.ticketMemoryAdapter = ticketMemoryAdapter;
    this.logger = logger;
    this.securityConfig = securityConfig;
    this.targeting = targeting;
    this.slackTransport = new SlackMcpTransport({
      client: mcpClient,
      config: config.transports?.slack,
      logger
    });
  }

  isEnabledForPhase(phase) {
    if (!this.config.enabled) {
      return false;
    }

    const allowedPhases = Array.isArray(this.config.allowedPhases)
      ? this.config.allowedPhases
      : [];
    return allowedPhases.length === 0 || allowedPhases.includes(phase);
  }

  resolveDestinations() {
    return normalizeInteractionDestinations(this.config.destinations);
  }

  formatQuestionMessage(interaction, ticket) {
    const prefix = this.config.messagePrefix ?? "[Exodia]";
    return [
      `${prefix}[Interaction ${interaction.id}] Clarification required for ${ticket.key}`,
      `Phase: ${interaction.phase}`,
      // Written by a model from the ticket, and sent to places more people can read.
      `Question: ${redactText(interaction.question, this.securityConfig?.redaction)}`,
      interaction.reason ? `Why: ${redactText(interaction.reason, this.securityConfig?.redaction)}` : "",
      interaction.phase === "candidate_approval"
        ? "Reply with /exodia approve or /exodia reject. Only authorized responders are accepted."
        : "Reply here or on the configured Slack thread, optionally prefixed with /exodia answer. Only authorized responders are accepted."
    ]
      .filter(Boolean)
      .join("\n");
  }

  /** True for a ticket whose question was only planned, because this is a dry run. */
  hasPlannedQuestion(ticketKey) {
    return this.plannedQuestions.has(ticketKey);
  }

  async listPendingInteractions() {
    const records = await this.store.list();
    return records.filter((record) => record.status === "awaiting_response");
  }

  async requestClarification({ phase, ticket, question, reason, blocking = true, context = {} }) {
    if (!this.isEnabledForPhase(phase)) {
      return null;
    }

    const records = await this.store.list();
    const pendingForTicket = records.find(
      (record) => record.ticketKey === ticket.key && record.status === "awaiting_response"
    );
    if (pendingForTicket) {
      return pendingForTicket;
    }

    // The limit protects people from being asked again and again; an approval is not optional.
    const questionCount = records.filter(
      (record) => record.ticketKey === ticket.key && record.phase !== approvalPhase
    ).length;
    if (phase !== approvalPhase && questionCount >= (this.config.maxQuestionsPerTicket ?? 1)) {
      this.logger?.warn("Interaction skipped because max questions per ticket was reached", {
        ticketKey: ticket.key,
        phase
      });
      return null;
    }

    const destinations = this.resolveDestinations();
    if (destinations.length === 0) {
      return null;
    }
    if (this.dryRun) {
      this.plannedQuestions.add(ticket.key);
      this.logger?.info("Dry run: a question would be asked", { ticketKey: ticket.key, phase, destinations });
      return null;
    }

    const interaction = createInteractionRecord({
      ticket,
      phase,
      question,
      reason,
      destinations,
      blocking,
      context
    });
    const message = this.formatQuestionMessage(interaction, ticket);
    const transportState = {};
    let delivered = 0;

    if (destinations.includes("ticket") && this.jiraAdapter?.postInteractionQuestion) {
      try {
        const ticketState = await this.jiraAdapter.postInteractionQuestion(ticket, interaction, message);
        if (ticketState) {
          transportState.ticket = ticketState;
          delivered += 1;
        }
      } catch (error) {
        this.logger?.warn("Ticket interaction delivery failed", {
          ticketKey: ticket.key,
          phase,
          error: error.message
        });
        if (hasUnclearOutcome(error)) {
          // Not asked again under another id: the next run looks for this question and posts it only if it is missing.
          transportState.ticket =
            (await this.findPostedQuestion(ticket, interaction).catch(() => null)) ??
            { commentId: "", sentAt: interaction.createdAt, ticketKey: ticket.key, unconfirmed: true };
          delivered += 1;
        }
      }
    }

    if (destinations.includes("slack")) {
      try {
        const slackState = await this.slackTransport.sendQuestion({
          interaction,
          ticket,
          text: message
        });
        if (slackState) {
          transportState.slack = slackState;
          delivered += 1;
        }
      } catch (error) {
        this.logger?.warn("Slack interaction delivery failed", {
          ticketKey: ticket.key,
          phase,
          error: error.message
        });
      }
    }

    if (delivered === 0) {
      return null;
    }

    const stored = {
      ...interaction,
      transportState,
      updatedAt: new Date().toISOString()
    };
    await this.store.upsert([stored]);
    return stored;
  }

  async findPostedQuestion(ticket, interaction) {
    const comments = asArray(await this.jiraAdapter.listInteractionResponses(ticket, interaction));
    const posted = comments.find((comment) => containsMarkerOf(interaction, comment));
    return posted ? { commentId: posted.externalId, sentAt: posted.respondedAt || interaction.createdAt, ticketKey: ticket.key } : null;
  }

  /** Settles a question of which nobody knows whether it reached the ticket. */
  async confirmQuestion(ticket, interaction) {
    if (this.dryRun || !interaction.transportState?.ticket?.unconfirmed || !this.jiraAdapter?.postInteractionQuestion) {
      return interaction;
    }
    try {
      const ticketState =
        (await this.findPostedQuestion(ticket, interaction)) ??
        (await this.jiraAdapter.postInteractionQuestion(ticket, interaction, this.formatQuestionMessage(interaction, ticket)));
      const confirmed = { ...interaction, transportState: { ...interaction.transportState, ticket: ticketState } };
      await this.store.upsert([confirmed]);
      return confirmed;
    } catch (error) {
      this.logger?.warn("Ticket interaction is still not confirmed", { ticketKey: ticket.key, error: error.message });
      return interaction;
    }
  }

  /** Exodia's own comments carry a marker or its prefix, also when they belong to another question. */
  isOwnMessage(interaction, response) {
    const isQuestion = response.source === "ticket" && response.externalId && response.externalId === interaction.transportState?.ticket?.commentId;
    const prefix = this.config.messagePrefix ?? "[Exodia]";
    return isQuestion || /\[Interaction [\w-]+\]/.test(response.text) || (prefix && response.text.trimStart().startsWith(prefix));
  }

  async collectResponses(ticket, interaction) {
    const responses = [];

    if (interaction.destinations.includes("ticket") && this.jiraAdapter?.listInteractionResponses) {
      try {
        const ticketResponses = await this.jiraAdapter.listInteractionResponses(ticket, interaction);
        responses.push(...asArray(ticketResponses));
      } catch (error) {
        this.logger?.warn("Ticket interaction fetch failed", {
          ticketKey: ticket.key,
          interactionId: interaction.id,
          error: error.message
        });
      }
    }

    if (interaction.destinations.includes("slack")) {
      try {
        const slackResponses = await this.slackTransport.collectResponses(interaction);
        responses.push(...asArray(slackResponses));
      } catch (error) {
        this.logger?.warn("Slack interaction fetch failed", {
          ticketKey: ticket.key,
          interactionId: interaction.id,
          error: error.message
        });
      }
    }

    return responses
      .filter((response) => response.text)
      .filter((response) => !this.isOwnMessage(interaction, response))
      .filter((response) => this.acceptResponse(ticket, interaction, response))
      .map((response) =>
        interaction.phase === "candidate_approval" ? response : stripAnswerCommand(response)
      )
      .filter((response) => response.text);
  }

  rejectResponse(ticket, interaction, response, reason) {
    this.logger?.warn("Interaction response rejected", {
      ticketKey: ticket.key,
      interactionId: interaction.id,
      source: response.source ?? "",
      author: response.author ?? "",
      reason
    });
    return false;
  }

  acceptResponse(ticket, interaction, response) {
    if (!hasValidResponseTimestamp(response)) {
      return this.rejectResponse(ticket, interaction, response, "response timestamp is missing or not parsable");
    }

    const sentAt = interaction.transportState?.[response.source]?.sentAt ?? interaction.createdAt;
    if (!isResponseAfter(sentAt, response.respondedAt)) {
      return this.rejectResponse(ticket, interaction, response, "response predates the question");
    }

    if (!isAuthorizedResponder(response, this.config.allowedResponders)) {
      return this.rejectResponse(ticket, interaction, response, "author is not listed in interaction.allowedResponders");
    }

    if (interaction.phase === "candidate_approval" && !resolveApprovalDecision(response.text)) {
      return this.rejectResponse(ticket, interaction, response, "approval responses require an explicit approve or reject command");
    }

    return true;
  }

  async captureResolvedInteraction(ticket, interaction) {
    const summary = summarizeFunctionalInteractionResponse(interaction.response?.text);
    if (!summary) {
      return;
    }

    if (this.config.captureToSemanticMemory !== false) {
      try {
        const insight = buildClarificationInsight(
          ticket,
          interaction,
          summary,
          this.securityConfig?.redaction
        );
        if (insight) {
          await this.semanticMemoryAdapter?.captureInteractionInsight?.(insight);
        }
      } catch (error) {
        this.logger?.debug("Semantic memory interaction capture skipped", {
          ticketKey: ticket.key,
          interactionId: interaction.id,
          error: error.toolCode ?? error.message
        });
      }
    }
  }

  applyResolvedInteraction(ticket, interaction) {
    const summary = summarizeFunctionalInteractionResponse(interaction.response?.text);
    const overrides = deriveInteractionOverrides(interaction.response?.text, this.targeting);
    const markers = buildInteractionMarkers(interaction.id);

    return {
      ...ticket,
      description: appendInteractionContext(ticket.description, interaction.phase, interaction.response),
      recheckConditions: unique([
        ...(ticket.recheckConditions ?? []),
        markers.answered
      ]),
      clarificationSummary: summary || ticket.clarificationSummary || "",
      humanClarifications: [
        ...(ticket.humanClarifications ?? []),
        {
          interactionId: interaction.id,
          phase: interaction.phase,
          source: interaction.response?.source ?? "human",
          summary,
          text: interaction.response?.text ?? "",
          author: interaction.response?.author ?? "",
          authorId: interaction.response?.authorId ?? "",
          authorEmail: interaction.response?.authorEmail ?? "",
          respondedAt: interaction.response?.respondedAt ?? ""
        }
      ],
      humanInteractionOverrides: mergeInteractionOverrides(
        ticket.humanInteractionOverrides,
        overrides
      ),
      interactionState: {
        status: "resolved",
        interactionId: interaction.id,
        source: interaction.response?.source ?? "human"
      }
    };
  }

  buildPendingInteractionState(interaction) {
    return {
      status: "awaiting_response",
      interactionId: interaction.id,
      question: interaction.question,
      reason: interaction.reason,
      destinations: interaction.destinations
    };
  }

  async prepareTickets(tickets) {
    if (!this.config.enabled) {
      return {
        tickets,
        pending: [],
        resolved: []
      };
    }

    const records = await this.store.list();
    const byTicket = new Map(
      records
        .filter((record) => record.status === "awaiting_response")
        .map((record) => [record.ticketKey, record])
    );
    const resolvedByTicket = new Map(
      records
        .filter((record) => record.status === "resolved" && record.response?.text)
        .map((record) => [record.ticketKey, record])
    );
    const updatedRecords = [];
    const pending = [];
    const resolved = [];
    const preparedTickets = [];

    for (const ticket of tickets) {
      const pendingInteraction = byTicket.get(ticket.key);
      const interaction = pendingInteraction && (await this.confirmQuestion(ticket, pendingInteraction));
      if (!interaction) {
        const resolvedInteraction = resolvedByTicket.get(ticket.key);
        if (
          resolvedInteraction &&
          isAuthorizedResponder(resolvedInteraction.response, this.config.allowedResponders)
        ) {
          resolved.push(resolvedInteraction);
          preparedTickets.push(this.applyResolvedInteraction(ticket, resolvedInteraction));
          continue;
        }

        preparedTickets.push(ticket);
        continue;
      }

      const responses = sortInteractionResponses(await this.collectResponses(ticket, interaction));
      if (responses.length === 0) {
        pending.push(interaction);
        preparedTickets.push(
          interaction.blocking
            ? {
                ...ticket,
                interactionState: this.buildPendingInteractionState(interaction)
              }
            : ticket
        );
        continue;
      }

      const winner = responses[0];
      const answerSummary = summarizeFunctionalInteractionResponse(winner.text);
      const resolvedInteraction = {
        ...interaction,
        status: "resolved",
        updatedAt: new Date().toISOString(),
        resolvedAt: winner.respondedAt,
        response: winner,
        answerSummary
      };
      updatedRecords.push(resolvedInteraction);
      resolved.push(resolvedInteraction);
      await this.captureResolvedInteraction(ticket, resolvedInteraction);
      preparedTickets.push(this.applyResolvedInteraction(ticket, resolvedInteraction));
    }

    if (updatedRecords.length > 0) {
      await this.store.upsert(updatedRecords);
    }

    return {
      tickets: preparedTickets,
      pending,
      resolved
    };
  }

  buildAwaitingInputReason(interaction, fallbackReason) {
    const destinations = interaction.destinations?.join("+") || "configured channels";
    return [
      `awaiting human clarification (${interaction.id}) on ${destinations}`,
      fallbackReason
    ]
      .filter(Boolean)
      .join(": ");
  }

  shouldAskForVerification(result) {
    return result?.status === "needs_review";
  }

  enrichDecisionWithClarification(decision, ticket) {
    const summary = ticket.clarificationSummary;
    if (!summary || this.config.captureToTicketMemory === false) {
      return decision;
    }

    return {
      ...decision,
      clarification_summary: summary
    };
  }

  enrichVerificationResult(result, interaction) {
    return {
      ...result,
      reason: this.buildAwaitingInputReason(interaction, result.reason)
    };
  }
}
