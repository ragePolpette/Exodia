/**
 * Credentials that only the bridge may see. The names are fixed: the dashboard fills them from its
 * vault when it starts Exodia.
 */
export const bridgeCredentialVariables = Object.freeze([
  "ATLASSIAN_EMAIL",
  "ATLASSIAN_API_TOKEN",
  "ATLASSIAN_SERVICE_ACCOUNT_KEY"
]);
// Git signs in with this one in the container. It stays in the environment, but not in texts.
const gitCredentialVariable = "BITBUCKET_GIT_TOKEN";
const hiddenText = "[redacted:secret]";
const minimumLength = 6;

const held = new Map();
let gitCredential = "";
let secrets = [];
let hiddenValues = [];

/**
 * Takes the credentials out of the environment, which every process started from here inherits: the
 * agent, test commands, git and its hooks. Only createBridgeEnv() gives them back.
 */
export function takeBridgeCredentials(processEnv = process.env, names = bridgeCredentialVariables) {
  for (const name of names) {
    if (processEnv[name] !== undefined) {
      held.set(name, processEnv[name]);
      delete processEnv[name];
    }
  }
  gitCredential = processEnv[gitCredentialVariable] || gitCredential;
  const values = [...new Set([...held.values(), gitCredential].map((value) => value.trim()))].filter((value) => value.length >= minimumLength);
  const encodedPairs = values.flatMap((user) => values.map((token) => Buffer.from(`${user}:${token}`, "utf8").toString("base64")));
  const longestFirst = (list) => list.sort((left, right) => right.length - left.length);
  hiddenValues = longestFirst([...encodedPairs, ...values]);
  secrets = hiddenValues.filter((value) => value !== held.get("ATLASSIAN_EMAIL")?.trim());
}

export function createBridgeEnv(processEnv = process.env) {
  return { ...processEnv, ...Object.fromEntries(held) };
}

/**
 * Removes the secrets from what a server answered. The email address stays: in Jira it also names
 * the person who wrote a comment.
 */
export function hideSecretsInAnswer(text) {
  return secrets.reduce((result, value) => result.replaceAll(value, hiddenText), text);
}

/** Removes the credentials from a text, whatever put them there, e.g. a server that repeats a request. */
export function hideBridgeCredentials(text) {
  return typeof text === "string" ? hiddenValues.reduce((result, value) => result.replaceAll(value, hiddenText), text) : text;
}
