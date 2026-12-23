import { atlassianTools, toolsForRun } from "../mcp/servers/atlassian-contract.js";
import { normalizeInteractionDestinations } from "../interaction/interaction-contracts.js";

/** The Atlassian tools a run, or with `unattended` a cycle, can come to use, for each adapter that goes through MCP. */
export function listNeededTools({ config, mode, dryRun, executionEnabled, unattended = false }) {
  const { interaction = {} } = config;
  const executes = mode === "triage-and-execution" && executionEnabled !== false;
  const names = toolsForRun({
    asksInTickets: interaction.enabled === true && normalizeInteractionDestinations(interaction.destinations).includes("ticket"),
    executes,
    opensPullRequests: executes && !dryRun,
    // Also with the follow-up switched off: open pull requests limit new tickets.
    tracksPullRequests: unattended && executes && !dryRun,
    followsPullRequests: unattended && config.followUp?.enabled !== false
  });
  return Object.fromEntries(
    ["jira", "bitbucket"]
      .filter((adapter) => config.adapters?.[adapter]?.kind === "mcp")
      .map((adapter) => [adapter, names.filter((name) => atlassianTools[name].adapter === adapter)])
      .filter(([, tools]) => tools.length > 0)
  );
}
