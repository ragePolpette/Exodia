import { atlassianTools, toolsForRun } from "../mcp/servers/atlassian-contract.js";
import { normalizeInteractionDestinations } from "../interaction/interaction-contracts.js";

/** The Atlassian tools a run can come to use, for each adapter that goes through MCP. */
export function listNeededTools({ config, mode, dryRun, executionEnabled, followsPullRequests }) {
  const { interaction = {} } = config;
  const executes = mode === "triage-and-execution" && executionEnabled !== false;
  const names = toolsForRun({
    asksInTickets: interaction.enabled === true && normalizeInteractionDestinations(interaction.destinations).includes("ticket"),
    executes,
    opensPullRequests: executes && !dryRun,
    followsPullRequests
  });
  return Object.fromEntries(
    ["jira", "bitbucket"]
      .filter((adapter) => config.adapters?.[adapter]?.kind === "mcp")
      .map((adapter) => [adapter, names.filter((name) => atlassianTools[name].adapter === adapter)])
      .filter(([, tools]) => tools.length > 0)
  );
}
