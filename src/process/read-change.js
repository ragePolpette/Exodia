import { copyFile, lstat, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { buildGitEnv, normalizeGitPath, runGit } from "./run-git.js";

const linkModes = new Set(["120000", "160000"]);
const noLinks = "symbolic links and submodules are never published";

/** Entries of `git diff --raw -z`; `from` is the earlier path of a renamed file. */
export function parseRawDiffZ(output) {
  const tokens = output.split("\0").filter(Boolean);
  const entries = [];
  for (let index = 0; index < tokens.length; ) {
    const [oldMode, newMode, , , status] = tokens[index].slice(1).split(" ");
    const isRename = status.startsWith("R") || status.startsWith("C");
    const from = normalizeGitPath(tokens[index + 1]);
    entries.push({ status: status[0], oldMode, newMode, from, path: isRename ? normalizeGitPath(tokens[index + 2]) : from });
    index += isRename ? 3 : 2;
  }
  return entries;
}

/** The paths, or the directories above them, that are symbolic links on disk. Junctions of Windows count. */
async function findLinksOnDisk(cwd, paths) {
  const candidates = new Set();
  for (const entry of paths) {
    const segments = entry.split("/");
    segments.forEach((_segment, index) => candidates.add(segments.slice(0, index + 1).join("/")));
  }
  const links = [];
  for (const candidate of candidates) {
    const stats = await lstat(path.join(cwd, candidate)).catch(() => null);
    if (stats?.isSymbolicLink()) {
      links.push(candidate);
    }
  }
  return links;
}

function findLinkEntries(entries) {
  return entries
    .filter((entry) => entry.status !== "D" && (linkModes.has(entry.newMode) || entry.path === ".gitmodules"))
    .map((entry) => entry.path);
}

function describeLinks(paths) {
  return paths.length === 0 ? "" : `${noLinks}: ${[...new Set(paths)].sort().join(", ")}`;
}

/** The same for what git has staged or committed: `range` is `--cached` or two commits. Empty when it may go on. */
export async function describeCommittedLinks(cwd, range) {
  const raw = await runGit(cwd, ["diff", "--raw", "--no-abbrev", "--no-renames", "--ignore-submodules=none", "-z", ...range], { raw: true });
  return describeLinks(findLinkEntries(parseRawDiffZ(raw)));
}

/**
 * Runs `read` with the arguments of a git diff that shows new files like changed ones. That needs
 * them in an index: a copy, so that the one of the worktree stays as it is. It lists submodules
 * that git would not even add in `nested`.
 */
async function withNewFiles(cwd, prefixes, read) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "exodia-index-"));
  try {
    const env = { ...buildGitEnv(), GIT_INDEX_FILE: path.join(directory, "index") };
    const index = await runGit(cwd, ["rev-parse", "--git-path", "index"]);
    await copyFile(path.resolve(cwd, index), env.GIT_INDEX_FILE).catch((error) => {
      if (error.code !== "ENOENT") {
        throw error;
      }
    });
    // Without a commit everything is new: compared with nothing.
    const base = await runGit(cwd, ["rev-parse", "--verify", "--quiet", "HEAD"]).catch(() =>
      runGit(cwd, ["hash-object", "-t", "tree", "--stdin"])
    );
    const git = (args, options = {}) => runGit(cwd, ["--literal-pathspecs", ...args], { env, raw: true, ...options });

    const untracked = (await git(["ls-files", "--others", "--exclude-standard", "-z", "--", ...prefixes])).split("\0").filter(Boolean);
    const files = untracked.filter((entry) => !entry.endsWith("/"));
    if (files.length > 0) {
      await git(["add", "--intent-to-add", "--pathspec-from-file=-", "--pathspec-file-nul"], { input: files.join("\0") });
    }
    const diff = (args) =>
      git([
        "diff", "--find-renames", "--no-color", "--no-ext-diff", "--no-textconv", "--ignore-submodules=dirty", "--submodule=short",
        ...args, base, "--", ...prefixes
      ]);
    return await read(diff, untracked.filter((entry) => entry.endsWith("/")).map((entry) => entry.slice(0, -1)));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const listEntries = async (diff) => parseRawDiffZ(await diff(["--raw", "--no-abbrev", "-z"]));

/** What would be committed now below `prefixes`, and why the links in it forbid that. */
export async function readChangedEntries(cwd, prefixes) {
  return withNewFiles(cwd, prefixes, async (diff, nested) => {
    const entries = await listEntries(diff);
    const present = entries.filter((entry) => entry.status !== "D").map((entry) => entry.path);
    const links = [...findLinkEntries(entries), ...nested, ...(await findLinksOnDisk(cwd, present))];
    return { entries, linkProblem: describeLinks(links) };
  });
}

/** Every line that would be added below `prefixes`, with its place. Files that call themselves binary included. */
export async function readAddedLines(cwd, prefixes) {
  return withNewFiles(cwd, prefixes, async (diff) => {
    // The patch quotes unusual paths. Its files come in the order of the entries, so it need not be asked for them.
    const paths = (await listEntries(diff)).flatMap((entry) => (entry.status === "T" ? [entry.path, entry.path] : [entry.path]));
    const lines = [];
    let file = -1;
    let number = 0;
    let isHeader = true;
    for (const text of (await diff(["--patch", "--text", "--unified=0"])).split("\n")) {
      if (text.startsWith("diff --git ")) {
        file += 1;
        isHeader = true;
      } else if (text.startsWith("@@ ")) {
        number = Number(/\+(\d+)/.exec(text)?.[1] ?? 0);
        isHeader = false;
      } else if (!isHeader && text.startsWith("+")) {
        lines.push({ path: paths[file], line: number, text: text.slice(1) });
        number += 1;
      }
    }
    return lines;
  });
}
