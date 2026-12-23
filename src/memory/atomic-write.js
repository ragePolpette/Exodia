import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout } from "node:timers/promises";

// On Windows a reader or a virus scanner that has the file open makes the rename fail for a moment.
// The waits add up to about 1.3 seconds.
async function renameWithRetry(source, target) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await rename(source, target);
      return;
    } catch (error) {
      if (attempt >= 12 || !["EPERM", "EACCES", "EBUSY"].includes(error?.code)) {
        throw error;
      }
      await setTimeout(attempt * 20);
    }
  }
}

export async function writeFileAtomic(filePath, content, { mode } = {}) {
  const directory = path.dirname(filePath);
  await mkdir(directory, { recursive: true });
  const tempPath = path.join(directory, `.${path.basename(filePath)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    await writeFile(tempPath, content, { encoding: "utf8", mode });
    await renameWithRetry(tempPath, filePath);
  } catch (error) {
    await rm(tempPath, { force: true });
    throw error;
  }
}
