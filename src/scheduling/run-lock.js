import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import { describeCurrentProcess, isHolderGone } from "./process-liveness.js";

export const runLockHeldCode = "RUN_LOCK_HELD";
const heldLocks = new Map();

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

async function createLock(lockFile, content) {
  const handle = await open(lockFile, "wx");
  try {
    await handle.writeFile(content, "utf8");
  } finally {
    await handle.close();
  }
}

async function acquire(lockFile, content, onStaleLock) {
  try {
    await createLock(lockFile, content);
    return;
  } catch (error) {
    if (error?.code !== "EEXIST") {
      throw error;
    }

    const existing = await readFile(lockFile, "utf8").catch(() => "");
    const holder = parseHolder(existing);
    if (!isHolderGone(holder) || !(await removeStaleLock(lockFile, existing))) {
      throw buildHeldError(lockFile, error);
    }
    onStaleLock?.(holder);
  }

  try {
    await createLock(lockFile, content);
  } catch (error) {
    throw error?.code === "EEXIST" ? buildHeldError(lockFile, error) : error;
  }
}

/** Runs the callback while holding the lock. A lock left by a process that no longer exists is recovered. */
export async function withRunLock(lockFile, callback, { onStaleLock } = {}) {
  const resolvedLockFile = path.resolve(lockFile);
  await mkdir(path.dirname(resolvedLockFile), { recursive: true });
  const content = JSON.stringify({ ...describeCurrentProcess(), token: randomUUID() }, null, 2);
  await acquire(resolvedLockFile, content, onStaleLock);
  heldLocks.set(resolvedLockFile, content);

  try {
    return await callback();
  } finally {
    heldLocks.delete(resolvedLockFile);
    await rm(resolvedLockFile, { force: true }).catch(() => {});
  }
}

/** Last resort for a forced exit, where the pending callback can no longer reach its finally block. */
export function releaseHeldLocksSync() {
  for (const lockFile of heldLocks.keys()) {
    rmSync(lockFile, { force: true });
  }
  heldLocks.clear();
}
