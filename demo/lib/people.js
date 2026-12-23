import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { addForgeComment } from "../sandbox/forge.js";
import { SandboxStore } from "../sandbox/store.js";
import { git } from "./git.js";

const execFileAsync = promisify(execFile);

/** What people do in the story: write tickets and comments, look at the result, merge. */
export class People {
  constructor(workspace) {
    this.workspace = workspace;
    this.store = new SandboxStore(workspace.sandboxDirectory);
  }

  writeTicket({ key, summary, description }) {
    this.store.update("tracker", (state) => {
      state.issues.push({
        key,
        fields: {
          summary,
          description,
          project: { key: key.split("-")[0] },
          issuetype: { name: "Bug" },
          priority: { name: "Medium" },
          status: { name: "To Do" },
          labels: [],
          created: new Date().toISOString(),
          comments: []
        }
      });
    });
  }

  comment(pullRequestId, author, content) {
    return this.store.update("forge", (state) => addForgeComment(state, { pullRequestId, author, content }));
  }

  comments() {
    return this.store.read("forge").comments;
  }

  pullRequestOf(ticketKey) {
    return this.store.read("forge").pullRequests.find((entry) => entry.source_branch.includes(ticketKey)) ?? null;
  }

  origin(...args) {
    return git(this.workspace.origin, ...args);
  }

  async branches() {
    const names = await this.origin("for-each-ref", "--format=%(refname:short)", "refs/heads");
    return names.split("\n").filter((name) => name && name !== "main");
  }

  async changedFiles(branch) {
    return (await this.origin("diff", "--name-only", `main...${branch}`)).split("\n").filter(Boolean);
  }

  async merge(pullRequest, ticketKey) {
    const { people } = this.workspace;
    await git(people, "fetch", "-q", "origin");
    await git(people, "checkout", "-q", "-B", "main", "origin/main");
    await git(people, "merge", "-q", "--no-ff", "-m", `Merge pull request #${pullRequest.id}`, `origin/${pullRequest.source_branch}`);
    await git(people, "push", "-q", "origin", "main");
    this.store.update("forge", (state) => {
      state.pullRequests.find((entry) => entry.id === pullRequest.id).state = "MERGED";
    });
    this.closeTicket(ticketKey);
  }

  closeTicket(key) {
    this.store.update("tracker", (state) => {
      state.issues.find((issue) => issue.key === key).fields.status = { name: "Done" };
    });
  }

  /** Runs an expression against the merged code. The agent never sees these checks. */
  async evaluate(expression) {
    const url = pathToFileURL(path.join(this.workspace.people, "src", "index.js")).href;
    const code = `const kit = await import(${JSON.stringify(url)}); console.log(JSON.stringify(${expression}));`;
    const { stdout } = await execFileAsync(process.execPath, ["--input-type=module", "-e", code], { windowsHide: true });
    return JSON.parse(stdout);
  }
}
