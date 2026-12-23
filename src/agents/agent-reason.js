/** Why the agent does not simply go on: its own words, with the questions it asks. Empty when it does. */
export function describeAgentReason({ status, feasibility, summary, questions = [] }) {
  if (status === "proposal_ready" && feasibility === "feasible") {
    return "";
  }
  return [summary, ...questions.filter(({ blocking }) => blocking !== false).map(({ question }) => question)].filter(Boolean).join(" ");
}
