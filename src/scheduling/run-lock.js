import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { link, mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { describeCurrentProcess, isHolderGone, isOwnRecord } from "./process-liveness.js";

export const runLockHeldCode = "RUN_LOCK_HELD";
const heldLocks = new Set();

// The locks written by this process, from before they appear on disk until they are gone.
const ownTokens = new Set();

// A lock is complete from its first moment. One that cannot be read after this time is damaged.
const unreadableLockMs = 10000;

function buildHeldError(lockFile, cause) {
  const error = new Error(`Another run is already holding the lock file: ${lockFile}`, { cause });
  error.code = runLockHeldCode;
  return error;
}

function parseHolder(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** Sets a dead run's lock aside. Returns false when the file no longer is the one that was inspected. */
async function removeStaleLock(lockFile, staleContent) {
  const aside = `${lockFile}.stale-${randomUUID()}`;
  try {
    await rename(lockFile, aside);
  } catch (error) {
    return error?.code === "ENOENT";
  }

  // Another process may have recovered the lock in the meantime: give its lock back.
  const moved = await readFile(aside, "utf8").catch(() => "");
  if (moved !== staleContent) {
    await rename(aside, lockFile).catch(() => {});
    return false;
  }

  await rm(aside, { force: true });
  return true;
}

/** Appears with its content, so that no other run can find it empty. */
async function createLock(lockFile, content) {
  const draft = `${lockFile}.new-${randomUUID()}`;
  await writeFile(draft, content, "utf8");
  try {
    await link(draft, lockFile);
  } catch (error) {
    if (error?.code === "EEXIST") {
      throw error;
    }
    // Some file systems have no hard links.
    const handle = await open(lockFile, "wx");
    try {
      await handle.writeFile(content, "utf8");
    } finally {
      await handle.close();
    }
  } finally {
    await rm(draft, { force: true });
  }
}

async function isStale(lockFile, holder) {
  if (!holder) {
    const { mtimeMs } = await stat(lockFile).catch(() => ({ mtimeMs: Date.now() }));
    return mtimeMs + unreadableLockMs < Date.now();
  }
  // With this pid but not held here: written by a dead process whose pid this one got.
  return isOwnRecord(holder) ? !ownTokens.has(holder.token) : isHolderGone(holder);
}

async function acquire(lockFile, content, onStaleLock) {
  try {
    await createLock(lockFile, content);
    heldLocks.add(lockFile);
    return;
  } catch (error) {
    if (error?.code !== "EEXIST") {
      throw error;
    }

    const existing = await readFile(lockFile, "utf8").catch(() => "");
    const holder = parseHolder(existing);
    if (!(await isStale(lockFile, holder)) || !(await removeStaleLock(lockFile, existing))) {
      throw buildHeldError(lockFile, error);
    }
    onStaleLock?.(holder);
  }

  try {
    await createLock(lockFile, content);
    heldLocks.add(lockFile);
  } catch (error) {
    throw error?.code === "EEXIST" ? buildHeldError(lockFile, error) : error;
  }
}

/** Runs the callback while holding the lock. A lock left by a process that no longer exists is recovered. */
export async function withRunLock(lockFile, callback, { onStaleLock } = {}) {
  const resolvedLockFile = path.resolve(lockFile);
  await mkdir(path.dirname(resolvedLockFile), { recursive: true });
  const token = randomUUID();
  ownTokens.add(token);
  try {
    await acquire(resolvedLockFile, JSON.stringify({ ...describeCurrentProcess(), token }, null, 2), onStaleLock);
    try {
      return await callback();
    } finally {
      heldLocks.delete(resolvedLockFile);
      await rm(resolvedLockFile, { force: true }).catch(() => {});
    }
  } finally {
    ownTokens.delete(token);
  }
}

/** Last resort for a forced exit, where the pending callback can no longer reach its finally block. */
export function releaseHeldLocksSync() {
  for (const lockFile of heldLocks) {
    rmSync(lockFile, { force: true });
  }
  heldLocks.clear();
}
