import { readGitSettings, settleGitSettings } from "./git-settings.js";
import { runGit } from "./run-git.js";
import { runProcess } from "./run-process.js";

// What signs git in, also when the configuration passes it through.
const signInVariables = /^(?:SSH_AUTH_SOCK|SSH_AGENT_PID|SSH_ASKPASS\w*|GIT_ASKPASS|GIT_SSH\w*|GIT_CONFIG\w*|GIT_PROXY_COMMAND|BITBUCKET_GIT_\w+|GCM_\w+)$/i;
// Git looks for a program of this name, finds none and says so: the name is the explanation.
const blockedAddress = "exodia-blocks-push://";
const networkAddresses = ["https://", "http://", "ssh://", "git://", "git@"];

// Windows accepts both separators in a path, and the comparison of git does not.
const spellings = (address) =>
  process.platform === "win32" ? [...new Set([address, address.replaceAll("\\", "/"), address.replaceAll("/", "\\")])] : [address];

/** The addresses of the remotes, by what git does with them: a push address is taken as it is. */
async function listRemoteAddresses(cwd) {
  const listed = await runGit(cwd, ["config", "--null", "--get-regexp", "^remote\\..*\\.(push)?url$"], { raw: true }).catch(() => "");
  return listed.split("\0").filter(Boolean).flatMap((entry) => {
    const [name, ...value] = entry.split("\n");
    const isPushAddress = name.endsWith(".pushurl");
    return spellings(value.join("\n")).filter(Boolean).map((address) => ({ isPushAddress, address }));
  });
}

/**
 * The environment of the agent and of the checks: git finds no push address and no way to sign in.
 * The settings are only in this environment, not in a file, so nothing has to be undone. A program
 * can undo them for itself; what it pushes then is noticed (see RemoteWatch).
 */
export async function withoutPublishing(env, cwd) {
  const settings = [
    ["credential.helper", ""],
    ...networkAddresses.map((address) => [`url.${blockedAddress}.pushInsteadOf`, address]),
    ...(await listRemoteAddresses(cwd)).map(({ isPushAddress, address }) => [
      `url.${blockedAddress}.${isPushAddress ? "insteadOf" : "pushInsteadOf"}`,
      address
    ])
  ];
  return {
    ...Object.fromEntries(Object.entries(env).filter(([name]) => !signInVariables.test(name))),
    GIT_TERMINAL_PROMPT: "0",
    // Empty: git asks no program. A missing one would let it ask the one of its settings.
    GIT_ASKPASS: "",
    SSH_ASKPASS_REQUIRE: "never",
    GIT_SSH_COMMAND: "exodia-blocks-ssh",
    GCM_INTERACTIVE: "never",
    GIT_CONFIG_COUNT: `${settings.length}`,
    ...Object.fromEntries(
      settings.flatMap(([key, value], index) => [[`GIT_CONFIG_KEY_${index}`, key], [`GIT_CONFIG_VALUE_${index}`, value]])
    )
  };
}

/**
 * Runs `start(env)`, which starts the agent or a check in `cwd`, without a way to publish.
 * `incident` is set when the git settings of the worktree were changed: they are back as they were
 * before this returns, and thus before Exodia's own git reads them.
 */
export async function guardWorktree(cwd, env, start, { hooks = false } = {}) {
  const settings = await readGitSettings(cwd, { hooks });
  let result;
  let failure = null;
  try {
    result = await start(await withoutPublishing(env, cwd));
  } catch (error) {
    failure = error;
  }
  const incident = await settleGitSettings(settings);
  if (failure && !incident) {
    throw failure;
  }
  return { result, incident };
}

/** runProcess for the agent and the checks, whose outcome also has the `incident` of guardWorktree. */
export async function runUntrusted({ env, hooks = false, ...options }) {
  const { result, incident } = await guardWorktree(options.cwd, env, (guarded) => runProcess({ ...options, env: guarded }), { hooks });
  return { ...result, incident };
}
