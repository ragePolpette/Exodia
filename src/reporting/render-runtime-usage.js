function formatTotals(totals) {
  const estimated = totals.estimatedCalls > 0 ? ` (${totals.estimatedCalls} timed-out call(s) counted at their cap)` : "";
  return [
    `calls=${totals.calls}`,
    `cost=$${totals.costUsd.toFixed(4)}${estimated}`,
    `input=${totals.inputTokens}`,
    `output=${totals.outputTokens}`,
    `cache_read=${totals.cacheReadTokens}`,
    `duration=${(totals.durationMs / 1000).toFixed(1)}s`,
    `turns=${totals.turns}`,
    `denied_tools=${totals.permissionDenials}`
  ].join(" ");
}

export function renderRuntimeUsageLines(runtimeUsage) {
  if (!runtimeUsage || (runtimeUsage.calls === 0 && !runtimeUsage.budget?.maxUsdPerRun)) {
    return ["Runtime usage: not reported"];
  }

  const { budget } = runtimeUsage;
  return [
    `Runtime usage: ${formatTotals(runtimeUsage)}`,
    ...(budget?.maxUsdPerRun
      ? [`Runtime budget: $${budget.maxUsdPerRun.toFixed(2)} per run${budget.exhausted ? " (reached)" : ""}`]
      : []),
    ...Object.entries(runtimeUsage.byPhase ?? {}).map(([phase, totals]) => `- phase ${phase}: ${formatTotals(totals)}`),
    ...Object.entries(runtimeUsage.byTicket ?? {}).map(([ticket, totals]) => `- ticket ${ticket}: ${formatTotals(totals)}`)
  ];
}
