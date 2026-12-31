import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

const emptyState = {
  tracker: { issues: [], nextCommentId: 1 },
  forge: { pullRequests: [], comments: [], nextCommentId: 1 },
  memory: { projects: [], memories: [], episodes: [], claims: [], nextId: 1 }
};

/**
 * State of the sandbox, one JSON file per service. The bridge starts a new server process for
 * every request, so nothing may live in memory only.
 */
export class SandboxStore {
  constructor(directory) {
    this.directory = directory;
    mkdirSync(directory, { recursive: true });
  }

  file(service) {
    return path.join(this.directory, `${service}.json`);
  }

  read(service) {
    try {
      return JSON.parse(readFileSync(this.file(service), "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") {
        throw error;
      }
      return structuredClone(emptyState[service]);
    }
  }

  /** Reads, lets `change` modify the state, writes it back and returns what `change` returned. */
  update(service, change) {
    const state = this.read(service);
    const result = change(state);
    const temporary = `${this.file(service)}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(state, null, 2));
    renameSync(temporary, this.file(service));
    return result;
  }
}
