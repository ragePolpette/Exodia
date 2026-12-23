/**
 * Something the agent or a check did that no other try would make right: Exodia stops working on
 * the ticket, publishes nothing and tells a person.
 */
export const pushedDuringWorkCode = "PUSHED_DURING_WORK";
export const gitSettingsChangedCode = "GIT_SETTINGS_CHANGED";

const incidentCodes = new Set([pushedDuringWorkCode, gitSettingsChangedCode]);

export function createWorkIncident(code, message) {
  return Object.assign(new Error(message), { code });
}

export function isWorkIncident(error) {
  return incidentCodes.has(error?.code);
}
