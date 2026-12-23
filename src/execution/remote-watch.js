import { runGit } from "../process/run-git.js";
import { createWorkIncident, pushedDuringWorkCode } from "../process/work-incident.js";

const maxNamedRefs = 5;

async function describeObject(workspaceRoot, objectName) {
  return runGit(workspaceRoot, ["cat-file", "-t", objectName]).catch(() => "");
}

async function isAncestor(workspaceRoot, ancestor, commit) {
  return runGit(workspaceRoot, ["merge-base", "--is-ancestor", ancestor, commit]).then(() => true, () => false);
}

/** Whether the history of `objectName` holds a commit that was not public when the work started. */
async function hasNewCommits(workspaceRoot, objectName, publicBefore) {
  const input = [objectName, ...publicBefore.map((known) => `^${known}`)].join("\n");
  return (await runGit(workspaceRoot, ["rev-list", "--max-count=1", "--ignore-missing", "--stdin"], { input })) !== "";
}

/**
 * Nothing is fetched while the agent and the checks work. So an object the remote has now, that is
 * also here and was not public before, came from this repository. What a colleague pushed is not
 * here. A branch that went back to a public commit cannot be told apart by its object, but nobody
 * does that by the way, so it counts too; a new branch at a public commit, or one that caught up
 * with it (a merge), does not. The commit under review is the exception: a branch that gets it
 * while Exodia works on it has skipped the review.
 */
async function isPushedFromHere(workspaceRoot, { before, after, publicBefore, underReview }) {
  const type = await describeObject(workspaceRoot, after);
  if (!type) {
    return false;
  }
  if (!publicBefore.includes(after) && (type !== "commit" || (await hasNewCommits(workspaceRoot, after, publicBefore)))) {
    return true;
  }
  return Boolean(before) && (after === underReview || !(await isAncestor(workspaceRoot, before, after)));
}

/** The refs that differ between two states of the remote, `before` with the `publicBefore` of readRemoteState. */
export async function findRefsPushedFromHere(workspaceRoot, { refs: before, publicBefore, underReview = "" }, after) {
  const pushed = [];
  for (const [ref, objectName] of Object.entries(after)) {
    const change = { before: before[ref], after: objectName, publicBefore, underReview };
    if (before[ref] !== objectName && (await isPushedFromHere(workspaceRoot, change))) {
      pushed.push(ref);
    }
  }
  return pushed;
}

/** What is public before the agent starts: the refs of the remote and what was fetched from it earlier. */
export async function readRemoteState(workspaceRoot, bitbucketAdapter, { underReview = "" } = {}) {
  const refs = await bitbucketAdapter.listRemoteRefs();
  const fetched = await runGit(workspaceRoot, ["for-each-ref", "--format=%(objectname)", "refs/remotes"]);
  return { refs, underReview, publicBefore: [...new Set([...Object.values(refs), ...fetched.split(/\r?\n/).filter(Boolean)])] };
}

/** Throws the incident when the agent or a check pushed something since `state` was read. */
export async function assertNothingPushed(workspaceRoot, bitbucketAdapter, state) {
  const pushed = await findRefsPushedFromHere(workspaceRoot, state, await bitbucketAdapter.listRemoteRefs());
  if (pushed.length > 0) {
    const more = pushed.length > maxNamedRefs ? ` and ${pushed.length - maxNamedRefs} more` : "";
    throw createWorkIncident(
      pushedDuringWorkCode,
      `something was pushed from this repository during the work, and not by Exodia: ${pushed.slice(0, maxNamedRefs).join(", ")}${more}. Exodia stopped; a person has to look at the remote and undo it there`
    );
  }
}
