import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runGit } from "./run-git.js";
import { createWorkIncident, gitSettingsChangedCode } from "./work-incident.js";

// One byte per character, so that a file comes back exactly as it was, whatever its encoding.
const encoding = "latin1";
// Written by ordinary tools (husky, git lfs, git itself), and without effect on what Exodia runs.
const harmlessKeys = /^(?:core\.hookspath|branch\..*|lfs\.repositoryformatversion|gc\..*|maintenance\..*)$/;
const replacedSuffix = ".exodia-replaced";

async function readIfPresent(filePath) {
  try {
    return await readFile(filePath, encoding);
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes(error.code)) {
      return null;
    }
    throw error;
  }
}

function findDotGit(cwd) {
  for (let directory = path.resolve(cwd); ; directory = path.dirname(directory)) {
    const candidate = path.join(directory, ".git");
    if (existsSync(candidate)) {
      return candidate;
    }
    if (path.dirname(directory) === directory) {
      return "";
    }
  }
}

/** Where git reads what it runs and where it pushes to. In a linked worktree `.git` is a file that points there. */
async function listSettingsFiles(dotGit, { hooks }) {
  const files = [];
  let gitDirectory = dotGit;
  const pointer = await readFile(dotGit, encoding).catch(() => null);
  if (pointer !== null) {
    files.push(dotGit);
    gitDirectory = path.resolve(path.dirname(dotGit), pointer.replace(/^gitdir:\s*/, "").trim());
  }
  const commonFile = path.join(gitDirectory, "commondir");
  const common = path.resolve(gitDirectory, ((await readIfPresent(commonFile)) ?? "").trim());
  files.push(commonFile, path.join(gitDirectory, "config.worktree"), path.join(common, "config"), path.join(common, "info", "attributes"));
  // Hooks only run when the configuration asks for them: only then do they matter.
  const hooksDirectory = path.join(common, "hooks");
  const names = hooks ? await readdir(hooksDirectory).catch(() => []) : [];
  return [...files, ...names.filter((name) => !name.endsWith(replacedSuffix)).map((name) => path.join(hooksDirectory, name))];
}

/** The settings of the repository `cwd` is in, or null outside of one. Reads files only: no git runs. */
export async function readGitSettings(cwd, { hooks = false } = {}) {
  const dotGit = findDotGit(cwd);
  if (!dotGit) {
    return null;
  }
  const files = {};
  for (const filePath of await listSettingsFiles(dotGit, { hooks })) {
    files[filePath] = await readIfPresent(filePath);
  }
  return { cwd, hooks, files };
}

async function listEntries(directory, content) {
  const copy = path.join(directory, "config");
  await writeFile(copy, content ?? "", encoding);
  // By name and outside the repository: nothing of what the file sets applies to this command.
  const listed = await runGit(directory, ["config", "--file", copy, "--list", "-z"], { raw: true });
  return listed.split("\0").filter(Boolean);
}

/** Names of the settings that differ. The values may hold a password, so they are never named. */
async function listChangedKeys(before, after) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "exodia-settings-"));
  try {
    const [old, current] = [await listEntries(directory, before), await listEntries(directory, after)];
    const changed = [...old.filter((entry) => !current.includes(entry)), ...current.filter((entry) => !old.includes(entry))];
    return [...new Set(changed.map((entry) => entry.split("\n")[0]))];
  } catch {
    return ["a file git cannot read"];
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/**
 * Puts the settings back as they were and returns the names of those that had been changed, without
 * the harmless ones. A replaced file is kept next to the original: a person may have written it.
 */
export async function restoreGitSettings(before) {
  if (!before) {
    return [];
  }
  const after = (await readGitSettings(before.cwd, { hooks: before.hooks })) ?? { files: {} };
  const problems = [];
  for (const filePath of new Set([...Object.keys(before.files), ...Object.keys(after.files)])) {
    const old = before.files[filePath] ?? null;
    const current = await readIfPresent(filePath);
    if (old === current) {
      continue;
    }
    const isConfig = /^config(?:\.worktree)?$/.test(path.basename(filePath));
    const names = isConfig ? await listChangedKeys(old, current) : [path.basename(filePath)];
    // With hooks, their place matters too.
    const changed = names.filter((name) => !harmlessKeys.test(name) || (before.hooks && name === "core.hookspath"));
    if (changed.length === 0) {
      continue;
    }
    problems.push(...changed);
    if (current !== null) {
      await writeFile(`${filePath}${replacedSuffix}`, current, { encoding, mode: 0o600 });
    }
    if (old === null) {
      await rm(filePath, { force: true });
    } else {
      await mkdir(path.dirname(filePath), { recursive: true });
      await writeFile(filePath, old, encoding);
    }
  }
  return problems;
}

/** As restoreGitSettings, but returns the incident to stop with, or null. To be called before any git command. */
export async function settleGitSettings(before) {
  const changed = await restoreGitSettings(before);
  return changed.length > 0
    ? createWorkIncident(
        gitSettingsChangedCode,
        `the git settings of the worktree were changed during the work (${changed.join(", ")}): Exodia put them back and published nothing`
      )
    : null;
}
