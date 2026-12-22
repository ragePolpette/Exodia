import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

export const defaultFileSystem = { existsSync, readFileSync };

export function pathApi(platform) {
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

function executableNames(command, platform, extensions) {
  if (platform !== "win32" || path.win32.extname(command)) {
    return [command];
  }

  return extensions.map((extension) => `${command}${extension}`);
}

/**
 * Full path of a program on PATH, or an empty string. The lookup is explicit because on Windows a
 * bare name is searched in the current directory of the child first, and that is the worktree.
 */
export function findProgramOnPath(
  command,
  {
    env = process.env,
    platform = process.platform,
    fileSystem = defaultFileSystem,
    extensions = [".exe", ".cmd", ".bat"]
  } = {}
) {
  const directories = listPathDirectories(env, platform);
  for (const name of executableNames(command, platform, extensions)) {
    const match = directories
      .map((directory) => pathApi(platform).join(directory, name))
      .find((candidate) => fileSystem.existsSync(candidate));
    if (match) {
      return match;
    }
  }

  return "";
}
