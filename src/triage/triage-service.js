export class TriageService {
  hasNewTicketConditions(ticket, existingRecord) {
    const incoming = (ticket.recheckConditions ?? []).filter(Boolean);

    if (incoming.length === 0) {
      return false;
    }

    const previous = new Set(existingRecord.recheck_conditions ?? []);
    return incoming.some((condition) => !previous.has(condition));
  }

  hasNewConditions(ticket, existingRecord, mapping) {
    const incoming = [
      ...(ticket.recheckConditions ?? []),
      ...(mapping.recheckConditions ?? [])
    ].filter(Boolean);

    if (incoming.length === 0) {
      return false;
    }

    const previous = new Set(existingRecord.recheck_conditions ?? []);
    return incoming.some((condition) => !previous.has(condition));
  }

  evaluate(ticket, context) {
    const existingRecord = context.memoryByTicket.get(ticket.key);
    const { mapping } = context;
    const recheckConditions = [
      ...(ticket.recheckConditions ?? []),
      ...(mapping.recheckConditions ?? [])
    ].filter(Boolean);

    if (!mapping.inScope) {
      return {
        ticket_key: ticket.key,
        project_key: ticket.projectKey,
        product_target: mapping.productTarget,
        repo_target: mapping.repoTarget,
        status_decision: "skipped_out_of_scope",
        confidence: mapping.confidence ?? 0.1,
        short_reason: "ticket not clearly mapped to a supported product target",
        implementation_hint: "",
        branch_name: "",
        pr_url: "",
        last_outcome: "triage_skipped",
        recheck_conditions: recheckConditions,
        execution_eligible: false
      };
    }

    // After a runtime failure nobody has judged the ticket yet.
    if (existingRecord && existingRecord.last_outcome !== "runtime_error" && !this.hasNewConditions(ticket, existingRecord, mapping)) {
      if (
        existingRecord.status_decision === "not_feasible" ||
        existingRecord.last_outcome === "not_feasible"
      ) {
        return {
          ...existingRecord,
          status_decision: "skipped_already_rejected",
          short_reason: existingRecord.short_reason || "ticket already rejected and no new recheck conditions found",
          last_outcome: existingRecord.last_outcome || "not_feasible",
          execution_eligible: false
        };
      }

      if (["in_progress", "pr_opened", "implemented", "merged", "declined"].includes(existingRecord.last_outcome)) {
        return {
          ...existingRecord,
          status_decision: "skipped_already_in_progress",
          short_reason: "ticket already in progress or already implemented",
          execution_eligible: false
        };
      }

      if (
        existingRecord.status_decision === "feasible_low_confidence" ||
        ["needs_review", "skipped_low_confidence"].includes(existingRecord.last_outcome)
      ) {
        return {
          ...existingRecord,
          status_decision: "skipped_already_needs_review",
          short_reason:
            existingRecord.short_reason || "ticket already skipped for low confidence or review and no new recheck conditions found",
          last_outcome: existingRecord.last_outcome || "needs_review",
          execution_eligible: false
        };
      }

      if (existingRecord.status_decision === "blocked") {
        return {
          ...existingRecord,
          short_reason: existingRecord.short_reason || "ticket remains blocked until recheck conditions change",
          execution_eligible: false
        };
      }
    }

    if (
      (mapping.blockers ?? []).length > 0 ||
      mapping.feasibility === "blocked" ||
      ticket.feasibility === "blocked"
    ) {
      const blockers = (mapping.blockers ?? []).map((blocker) =>
        typeof blocker === "string" ? blocker : `${blocker?.reason ?? blocker?.type ?? "unspecified blocker"}`
      );
      return {
        ticket_key: ticket.key,
        project_key: ticket.projectKey,
        product_target: mapping.productTarget,
        repo_target: mapping.repoTarget,
        status_decision: "blocked",
        confidence: mapping.confidence ?? 0.45,
        short_reason:
          blockers.length > 0 ? `blocked by ${blockers.join(", ")}` : "the targeting rules mark this ticket as blocked",
        implementation_hint: mapping.implementationHint ?? "",
        branch_name: "",
        pr_url: "",
        last_outcome: "blocked",
        recheck_conditions: recheckConditions,
        execution_eligible: false
      };
    }

    if (mapping.feasibility === "not_feasible" || ticket.feasibility === "not_feasible") {
      return {
        ticket_key: ticket.key,
        project_key: ticket.projectKey,
        product_target: mapping.productTarget,
        repo_target: mapping.repoTarget,
        status_decision: "not_feasible",
        confidence: mapping.confidence ?? 0.31,
        short_reason: mapping.agentReason || "the targeting rules mark this ticket as not feasible",
        implementation_hint: mapping.implementationHint ?? "",
        branch_name: "",
        pr_url: "",
        last_outcome: "not_feasible",
        recheck_conditions: recheckConditions,
        execution_eligible: false
      };
    }

    if (
      mapping.feasibility === "feasible_low_confidence" ||
      ticket.feasibility === "feasible_low_confidence"
    ) {
      return {
        ticket_key: ticket.key,
        project_key: ticket.projectKey,
        product_target: mapping.productTarget,
        repo_target: mapping.repoTarget,
        status_decision: "feasible_low_confidence",
        confidence: mapping.confidence ?? 0.55,
        short_reason: mapping.agentReason || "the targeting rules alone do not say clearly enough what to change",
        implementation_hint: mapping.implementationHint ?? "",
        branch_name: "",
        pr_url: "",
        last_outcome: "triaged",
        recheck_conditions: recheckConditions,
        execution_eligible: false
      };
    }

    return {
      ticket_key: ticket.key,
      project_key: ticket.projectKey,
      product_target: mapping.productTarget,
      repo_target: mapping.repoTarget,
      status_decision: "feasible",
      confidence: mapping.confidence ?? 0.84,
      short_reason: `ticket mapped to ${mapping.productTarget} and looks actionable`,
      implementation_hint: mapping.implementationHint ?? "",
      branch_name: "",
      pr_url: "",
      last_outcome: "triaged",
      recheck_conditions: recheckConditions,
      execution_eligible: true
    };
  }
}
