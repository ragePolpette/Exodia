import { existsSync } from "node:fs";
import path from "node:path";
import { findProgramOnPath } from "../process/find-program.js";

const cliFiles = { npm: "npm-cli.js", npx: "npx-cli.js" };

/**
 * On Windows npm is a .cmd file, which node cannot start without a shell. The script it wraps sits
 * next to node.exe, so it is started directly. Other bare names become full paths: Windows would look
 * for them in the worktree first. A program that is not found has an empty `command`.
 */
export function resolveNodeToolCommand(
  command,
  args = [],
  { platform = process.platform, execPath = process.execPath, exists = existsSync, env = process.env } = {}
) {
  if (platform !== "win32" || /[\\/]/.test(command)) {
    return { command, args };
  }

  if (Object.hasOwn(cliFiles, command)) {
    const script = path.win32.join(path.win32.dirname(execPath), "node_modules", "npm", "bin", cliFiles[command]);
    if (exists(script)) {
      return { command: execPath, args: [script, ...args] };
    }
  }
  return {
    command: findProgramOnPath(command, { env, platform, fileSystem: { existsSync: exists }, extensions: [".exe"] }),
    args
  };
}
