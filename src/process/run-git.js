import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { findProgramOnPath } from "./find-program.js";

const execFileAsync = promisify(execFile);
const maxBuffer = 50 * 1024 * 1024;

// This directory does not exist: git finds no hook in it.
const noHooks = path.join(import.meta.dirname, "no-git-hooks");

// A replaced object would show Exodia another content than the one it pushes. The inside of a submodule
// has settings of its own, which git would follow there; Exodia never publishes what is in it.
const ownView = ["-c", "core.useReplaceRefs=false", "-c", "diff.ignoreSubmodules=dirty"];

// Keys of Exodia's own services. Git needs the rest of the environment for its credential helpers.
const serviceKeyPattern = /^(?:MCP_|ATLASSIAN_|EXODIA_|ANTHROPIC_|OPENAI_|OPENROUTER_|CLAUDE_CODE_)/i;

const withheldNames = new Set();

let gitProgram = "";

function resolveGit() {
  gitProgram ||= findProgramOnPath("git", { extensions: [".exe"] });
  if (!gitProgram) {
    const error = new Error("git is not available: it was not found on PATH");
    error.code = "GIT_NOT_FOUND";
    throw error;
  }
  return gitProgram;
}

/** Names more variables that git, and what git starts, must not see. */
export function withholdFromGit(names) {
  names.filter(Boolean).forEach((name) => withheldNames.add(name));
}

export function buildGitEnv(processEnv = process.env) {
  return Object.fromEntries(
    Object.entries(processEnv).filter(([name]) => !withheldNames.has(name) && !serviceKeyPattern.test(name))
  );
}

function describeFailure(args, { stderr = "", message }) {
  const [reason] = [stderr.trim(), message].filter(Boolean);
  return `git ${args.join(" ")} failed: ${reason}`;
}

/**
 * Runs git in a worktree whose content is not trusted: by full path, without the keys of Exodia's
 * services and, unless `hooks` asks for them, without the hooks and the monitor of the repository.
 */
export async function runGit(cwd, args, { raw = false, hooks = false, env = buildGitEnv(), input = "" } = {}) {
  const hardening = [...(hooks ? [] : ["-c", `core.hooksPath=${noHooks}`]), "-c", "core.fsmonitor=false", ...ownView];
  const options = { cwd, env, windowsHide: true, maxBuffer };
  try {
    const running = execFileAsync(resolveGit(), [...hardening, ...args], options);
    // Git may end before it has read everything; its exit code tells the story.
    running.child.stdin?.on("error", () => {});
    running.child.stdin?.end(input);
    const { stdout } = await running;
    return raw ? stdout : stdout.trim();
  } catch (error) {
    // Without this the message repeats the whole command line, with the paths of this machine.
    if (error.stderr !== undefined) {
      error.message = describeFailure(args, error);
    }
    throw error;
  }
}

/** Older versions ignore the settings that keep the agent and the checks from pushing, and say nothing. */
export function assertGitVersion(description) {
  const [, major, minor] = (/(\d+)\.(\d+)/.exec(description) ?? []).map(Number);
  if (!(major > 2 || (major === 2 && minor >= 31))) {
    throw new Error(`${description} is too old: git 2.31 or later is required`);
  }
}

export function normalizeGitPath(value) {
  return `${value ?? ""}`.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+/g, "/");
}

export function parsePorcelainZ(output) {
  const tokens = `${output ?? ""}`.split("\0").filter(Boolean);
  const paths = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const entry = tokens[index];
    const status = entry.slice(0, 2);
    paths.push(entry.slice(3));
    if (status[0] === "R" || status[0] === "C") {
      index += 1;
      if (tokens[index]) {
        paths.push(tokens[index]);
      }
    }
  }

  return [...new Set(paths.map((entry) => entry.replace(/\\/g, "/")))];
}

/** Every path that differs from HEAD, staged or not. A rename counts as a removal and an addition. */
export async function listChangedPaths(cwd) {
  return parsePorcelainZ(
    await runGit(cwd, ["status", "--porcelain", "-z", "--no-renames", "--untracked-files=all", "--ignore-submodules=dirty"], { raw: true })
  );
}

export function isInsidePaths(entry, prefixes) {
  return prefixes.some((prefix) => entry === prefix || entry.startsWith(`${prefix}/`));
}

/** Abbreviated on one side or the other, the shorter hash must be the beginning of the longer one. */
export function isSameCommit(left, right) {
  const [short, long] = [`${left ?? ""}`, `${right ?? ""}`].sort((one, other) => one.length - other.length);
  return short.length >= 7 && long.toLowerCase().startsWith(short.toLowerCase());
}
