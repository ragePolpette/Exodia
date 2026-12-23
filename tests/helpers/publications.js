import { readFile, writeFile } from "node:fs/promises";

import { PublicationStore } from "../../src/execution/publication-store.js";

export const branch = "feat/WEB-1-the-sum-is-wrong";
export const manyTickets = [1, 2, 3, 4].map((n) => ({ key: `WEB-${n}`, projectKey: "WEB", summary: `Fix ${n}`, description: "x" }));

export function publicationsOf(project) {
  return new PublicationStore(project.config.unattended.publicationsFile);
}

/** The state on disk when the process dies before it has noted the pull request. */
export async function forgetPullRequest(project, publication) {
  await publicationsOf(project).save(publication);
  const file = project.config.memory.filePath;
  const records = JSON.parse(await readFile(file, "utf8"));
  Object.assign(records.find((record) => record.ticket_key === publication.ticketKey), {
    last_outcome: "triaged",
    pr_url: "",
    branch_name: "",
    pr_id: undefined,
    updated_at: "2020-01-01T00:00:00.000Z"
  });
  await writeFile(file, JSON.stringify(records));
  await project.workItems.update(publication.ticketKey, { status: "running", pullRequestUrl: "", followUp: null });
}

export function openByHand(project, state) {
  project.state.pullRequests.push({
    id: 41,
    title: "By hand",
    description: "",
    state,
    source_branch: branch,
    destination_branch: "main",
    link: "https://bitbucket.example.invalid/acme/web/pull-requests/41"
  });
}

export async function cycles(project, count, keys = ["WEB-1"]) {
  const results = [];
  for (let index = 0; index < count; index += 1) {
    results.push(await project.cycle());
    for (const key of keys) {
      if (await project.workItems.get(key)) {
        await project.elapse(key);
      }
    }
  }
  return results;
}
