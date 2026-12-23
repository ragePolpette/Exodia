import { normalizeInteractionDestinations } from "../interaction/interaction-contracts.js";
import { listAllowedActions } from "../mcp/create-mcp-client.js";
import { atlassianTools, toolsForRun } from "../mcp/servers/atlassian-contract.js";

/** What a run, or with `unattended` a cycle, can come to do. Both lists below follow from it. */
function describeRun({ config, mode, dryRun, executionEnabled, unattended = false }) {
  const { interaction = {} } = config;
  const executes = mode === "triage-and-execution" && executionEnabled !== false;
  return {
    asksInTickets: interaction.enabled === true && normalizeInteractionDestinations(interaction.destinations).includes("ticket"),
    executes,
    opensPullRequests: executes && !dryRun,
    // Also with the follow-up switched off: open pull requests limit new tickets.
    tracksPullRequests: unattended && executes && !dryRun,
    followsPullRequests: unattended && config.followUp?.enabled !== false
  };
}

/** The Atlassian tools the run can come to use, for each adapter that goes through MCP. */
export function listNeededTools(run) {
  const names = toolsForRun(describeRun(run));
  return Object.fromEntries(
    ["jira", "bitbucket"]
      .filter((adapter) => run.config.adapters?.[adapter]?.kind === "mcp")
      .map((adapter) => [adapter, names.filter((name) => atlassianTools[name].adapter === adapter)])
      .filter(([, tools]) => tools.length > 0)
  );
}

/** The actions of the bridge the run cannot do without. */
function listVitalActions(run) {
  const { asksInTickets, executes, opensPullRequests, tracksPullRequests, followsPullRequests } = describeRun(run);
  const { jira, bitbucket } = run.config.adapters ?? {};
  const actionOf = (operation) => bitbucket?.mcp?.operations?.[operation]?.action ?? operation;
  return {
    jira: [
      jira?.mcp?.filterId ? "searchTicketsByFilter" : "searchTicketsByJql",
      ...(asksInTickets ? ["addTicketComment", "listTicketComments"] : [])
    ],
    bitbucket: [
      ...(executes ? ["findOpenPullRequest"] : []),
      ...(opensPullRequests
        ? [
            "findClosedPullRequests",
            "openPullRequest",
            "inspectWorktree",
            "listRemoteRefs",
            "prepareWorktree",
            "createBranch",
            "checkoutBranch",
            "createCommit",
            "pushBranch",
            "resetWorkspace",
            "stashInterruptedWork"
          ]
        : []),
      ...(tracksPullRequests ? ["getPullRequest"] : []),
      ...(tracksPullRequests && followsPullRequests ? ["listPullRequestComments", "checkoutPullRequestBranch"] : [])
    ].map(actionOf)
  };
}

/** What the allowlist of the bridge would refuse in the middle of the work, as [{ adapter, problem }]. */
export function findForbiddenActions(run) {
  const { adapters = {}, mcpBridge = {} } = run.config;
  return Object.entries(listVitalActions(run))
    .filter(([adapter]) => adapters[adapter]?.kind === "mcp")
    .map(([adapter, actions]) => {
      const { server } = adapters[adapter].mcp;
      const allowed = listAllowedActions(mcpBridge.allowedActionsByServer, server);
      return { adapter, server, missing: allowed.length > 0 ? actions.filter((action) => !allowed.includes(action)) : [] };
    })
    .filter(({ missing }) => missing.length > 0)
    .map(({ adapter, server, missing }) => ({
      adapter,
      problem: `mcpBridge.allowedActionsByServer.${server} does not contain ${missing.join(", ")}; config/harness.config.real.example.json has the complete list`
    }));
}
