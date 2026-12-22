import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const defaultFileSystem = { existsSync, readFileSync };
const nodeScriptPattern = /\.(?:js|mjs|cjs)$/i;
const windowsShimPattern = /\.(?:cmd|bat)$/i;
const windowsPackageTargets = [
  ["node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"],
  ["node_modules", "@anthropic-ai", "claude-code", "cli.js"]
];

export class ClaudeCodeLauncherError extends Error {
  constructor(message) {
    super(message);
    this.name = "ClaudeCodeLauncherError";
  }
}

function pathApi(platform) {
  return platform === "win32" ? path.win32 : path.posix;
}

function listPathDirectories(env, platform) {
  const api = pathApi(platform);
  const rawPath = platform === "win32" ? env.Path ?? env.PATH ?? "" : env.PATH ?? "";
  // Relative entries would resolve inside the target worktree, whose content is not trusted.
  return `${rawPath}`
    .split(api.delimiter)
    .map((entry) => entry.trim().replace(/^"(.*)"$/, "$1"))
    .filter((entry) => entry && api.isAbsolute(entry));
}

// npm writes `"%dp0%\...\target" %*` (current cmd-shim) or `"%~dp0\...\target" %*` (older ones).
export function parseWindowsShimTarget(content = "") {
  const matches = [...`${content}`.matchAll(/"%(?:~dp0|dp0%)\\?([^"%]+)"\s+%\*/gi)];
  return matches.at(-1)?.[1] ?? "";
}

function resolveWindowsShim(shimPath, fileSystem) {
  const api = path.win32;
  const directory = api.dirname(shimPath);
  const declaredTarget = parseWindowsShimTarget(fileSystem.readFileSync(shimPath, "utf8"));
  const candidates = [
    declaredTarget ? api.resolve(directory, declaredTarget) : "",
    ...windowsPackageTargets.map((segments) => api.join(directory, ...segments))
  ].filter(Boolean);

  const target = candidates.find(
    (candidate) => /\.(?:exe|js|mjs|cjs)$/i.test(candidate) && fileSystem.existsSync(candidate)
  );
  if (!target) {
    throw new ClaudeCodeLauncherError(
      `cannot resolve the program behind ${shimPath}; set agentRuntime.providers["claude-code"].command to the full path of claude.exe`
    );
  }

  return target;
}

function toLauncher(program, { platform, fileSystem, nodePath }) {
  const resolvedProgram =
    platform === "win32" && windowsShimPattern.test(program) ? resolveWindowsShim(program, fileSystem) : program;
  return nodeScriptPattern.test(resolvedProgram)
    ? { command: nodePath, prefixArgs: [resolvedProgram] }
    : { command: resolvedProgram, prefixArgs: [] };
}

function executableNames(command, platform) {
  if (platform !== "win32" || path.win32.extname(command)) {
    return [command];
  }

  return [`${command}.exe`, `${command}.cmd`, `${command}.bat`];
}

/**
 * Resolves the configured command to a program that can be spawned without a shell.
 * Lookup is explicit because on Windows a bare name is searched in the child cwd first
 * (the target worktree) and `.cmd` shims cannot be spawned safely with model-facing arguments.
 */
export function resolveClaudeCodeLauncher({
  command = "claude",
  env = process.env,
  platform = process.platform,
  fileSystem = defaultFileSystem,
  nodePath = process.execPath
} = {}) {
  const api = pathApi(platform);
  const requested = `${command ?? ""}`.trim() || "claude";
  const options = { platform, fileSystem, nodePath };

  if (/[\\/]/.test(requested)) {
    if (!api.isAbsolute(requested)) {
      throw new ClaudeCodeLauncherError(
        `Claude Code command must be a program name on PATH or an absolute path: ${requested}`
      );
    }
    if (!fileSystem.existsSync(requested)) {
      throw new ClaudeCodeLauncherError(`Claude Code command does not exist: ${requested}`);
    }
    return toLauncher(requested, options);
  }

  const directories = listPathDirectories(env, platform);
  for (const name of executableNames(requested, platform)) {
    const match = directories.map((directory) => api.join(directory, name)).find((candidate) => fileSystem.existsSync(candidate));
    if (match) {
      return toLauncher(match, options);
    }
  }

  throw new ClaudeCodeLauncherError(
    `Claude Code CLI not found on PATH (${requested}); install it, run "claude" once to sign in, or set agentRuntime.providers["claude-code"].command to its full path`
  );
}
