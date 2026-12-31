const allowedFields = ["runId", "ticketKey", "status", "durationMs", "costUsd", "pullRequestUrl", "reasonCode"];

/**
 * One JSON object per line for the program that supervises Exodia. Only the listed fields get
 * through: ticket text, comments and error messages stay in the local log files.
 */
export function createEventEmitter(write) {
  return (name, { level = "INFO", ...fields } = {}) => {
    const event = { ts: new Date().toISOString(), level, event: `exodia.${name}` };
    for (const field of allowedFields) {
      if (fields[field] !== undefined && fields[field] !== null && fields[field] !== "") {
        event[field] = fields[field];
      }
    }
    write(`${JSON.stringify(event)}\n`);
  };
}
