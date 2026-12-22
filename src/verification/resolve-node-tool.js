import { existsSync } from "node:fs";
import path from "node:path";

const cliFiles = { npm: "npm-cli.js", npx: "npx-cli.js" };

/**
 * On Windows npm is a .cmd file, which node cannot start without a shell. The script it wraps sits
 * next to node.exe, so it is started directly. Everything else is returned unchanged.
 */
export function resolveNodeToolCommand(
  command,
  args = [],
  { platform = process.platform, execPath = process.execPath, exists = existsSync } = {}
) {
  if (platform !== "win32" || !Object.hasOwn(cliFiles, command)) {
    return { command, args };
  }

  const script = path.win32.join(path.win32.dirname(execPath), "node_modules", "npm", "bin", cliFiles[command]);
  return exists(script) ? { command: execPath, args: [script, ...args] } : { command, args };
}
