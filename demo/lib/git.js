import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export async function git(cwd, ...args) {
  const { stdout } = await execFileAsync("git", args, { cwd, windowsHide: true });
  return stdout.trim();
}

/** Keeps the settings of whoever runs the demo (signing, hooks, line endings) out of its repositories. */
export async function setIdentity(directory, name) {
  const settings = {
    "user.name": name,
    "user.email": `${name.toLowerCase().replaceAll(" ", ".")}@example.invalid`,
    "commit.gpgsign": "false",
    "core.autocrlf": "false",
    "core.hooksPath": ".git/no-hooks"
  };
  for (const [key, value] of Object.entries(settings)) {
    await git(directory, "config", key, value);
  }
}
