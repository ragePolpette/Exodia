import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { ChildRegistry } from "../src/process/child-registry.js";
import { isHolderGone } from "../src/scheduling/process-liveness.js";
import { withRunLock } from "../src/scheduling/run-lock.js";

const host = os.hostname();
const now = () => new Date().toISOString();
const deadPid = 2 ** 30;

async function createLockFile(content) {
  const file = path.join(await mkdtemp(path.join(os.tmpdir(), "exodia-lock-")), "run.lock");
  if (content !== undefined) {
    await writeFile(file, typeof content === "string" ? content : JSON.stringify(content));
  }
  return file;
}

test("a holder is gone only when that is certain", () => {
  const alive = () => true;
  const missing = () => {
    throw Object.assign(new Error("no such process"), { code: "ESRCH" });
  };
  const notMine = () => {
    throw Object.assign(new Error("not permitted"), { code: "EPERM" });
  };
  const holder = { pid: 42, host, acquiredAt: now() };

  assert.equal(isHolderGone(holder, { kill: missing }), true);
  assert.equal(isHolderGone(holder, { kill: alive }), false);
  assert.equal(isHolderGone(holder, { kill: notMine }), false);
  assert.equal(isHolderGone({ ...holder, host: "another-machine" }, { kill: missing }), false);
  assert.equal(isHolderGone({ pid: 42 }, { kill: missing }), false);
  assert.equal(isHolderGone(null, { kill: missing }), false);
  // The machine restarted since: the pid may belong to something else now.
  const beforeBoot = { ...holder, acquiredAt: new Date(Date.now() - 3600000).toISOString() };
  assert.equal(isHolderGone(beforeBoot, { kill: alive, uptimeSeconds: 60 }), true);
});

test("the lock of a dead process is recovered once, whoever comes first", async () => {
  const file = await createLockFile({ pid: deadPid, host, acquiredAt: now() });
  const stale = [];
  let inside = 0;
  let most = 0;
  const attempts = await Promise.allSettled(
    Array.from({ length: 5 }, () =>
      withRunLock(
        file,
        async () => {
          inside += 1;
          most = Math.max(most, inside);
          await new Promise((resolve) => {
            setTimeout(resolve, 50);
          });
          inside -= 1;
        },
        { onStaleLock: (holder) => stale.push(holder.pid) }
      )
    )
  );

  assert.equal(most, 1, "never two at a time");
  assert.equal(attempts.some(({ status }) => status === "fulfilled"), true);
  assert.deepEqual([...new Set(stale)], [deadPid]);
  assert.equal(existsSync(file), false);
});

test("a live or unreadable lock stays where it is", async () => {
  for (const content of [{ pid: process.pid, host, acquiredAt: now() }, "not json", { pid: deadPid, host: "another-machine" }]) {
    const file = await createLockFile(content);
    const before = await readFile(file, "utf8");
    await assert.rejects(withRunLock(file, async () => assert.fail("must not run")), { code: "RUN_LOCK_HELD" });
    assert.equal(await readFile(file, "utf8"), before);
  }
});

test("only the very process that was recorded is ended", async () => {
  const file = path.join(await mkdtemp(path.join(os.tmpdir(), "exodia-children-")), "active.json");
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const exited = once(child, "exit");
  await once(child, "spawn");

  new ChildRegistry(file).track(child);
  const { owner, children: [recorded] } = JSON.parse(await readFile(file, "utf8"));
  assert.deepEqual([owner.pid, recorded.pid], [process.pid, child.pid]);
  assert.equal(await new ChildRegistry(file).endLeftovers(), 0, "the run that started it is alive");

  // The pid now belongs to a process that started at another time.
  const deadOwner = { ...owner, pid: deadPid };
  await writeFile(file, JSON.stringify({ owner: deadOwner, children: [{ ...recorded, start: "another start" }] }));
  assert.equal(await new ChildRegistry(file).endLeftovers(), 0);
  assert.equal(child.exitCode, null);

  await writeFile(file, JSON.stringify({ owner: deadOwner, children: [recorded] }));
  assert.equal(await new ChildRegistry(file).endLeftovers(), 1);
  await exited;
  assert.equal(existsSync(file), false);
});
