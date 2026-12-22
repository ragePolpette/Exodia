import { spawnSync } from "node:child_process";

export function isAlive(pid) {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  // In a container nobody may collect an ended orphan: a zombie is not alive.
  return process.platform === "win32" || !/^Z/.test(spawnSync("ps", ["-o", "stat=", "-p", `${pid}`]).stdout.toString().trim());
}
