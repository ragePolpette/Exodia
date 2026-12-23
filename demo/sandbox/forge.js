// The Bitbucket tools of the Atlassian MCP server (version 2) that Exodia calls. The results have the
// shape of the Bitbucket REST API 2.0, which is what the real server is assumed to pass on.
// Merging and declining are not here: in the demo, as in production, only a person does that.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

export const forgeUrl = "https://forge.example.invalid/demo/invoice-kit";
const botName = "Exodia Bot";

function jsonResult(data) {
  return { content: [{ type: "text", text: JSON.stringify(data) }] };
}

function requirePullRequest(state, id) {
  const pullRequest = state.pullRequests.find((entry) => entry.id === id);
  if (!pullRequest) {
    throw new Error(`Pull request not found: ${id}`);
  }
  return pullRequest;
}

function findCommit(originPath, branch) {
  try {
    return execFileSync("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], {
      cwd: originPath,
      encoding: "utf8",
      windowsHide: true
    }).trim();
  } catch {
    return "";
  }
}

/** Every person of the sandbox has an account id that depends on the name only. */
export function accountIdOf(name) {
  const digest = createHash("sha256").update(name).digest("hex");
  return `712020:${digest.slice(0, 8)}-${digest.slice(8, 12)}-${digest.slice(12, 16)}-${digest.slice(16, 20)}-${digest.slice(20, 32)}`;
}

function describeUser(name) {
  return { type: "user", display_name: name, account_id: accountIdOf(name) };
}

function describePullRequest(pullRequest, originPath) {
  const repository = { type: "repository", full_name: "demo/invoice-kit" };
  const describeBranch = (name) => ({ branch: { name }, commit: { hash: findCommit(originPath, name) }, repository });
  return {
    type: "pullrequest",
    id: pullRequest.id,
    title: pullRequest.title,
    description: pullRequest.description,
    state: pullRequest.state,
    author: describeUser(pullRequest.author),
    source: describeBranch(pullRequest.source_branch),
    destination: describeBranch(pullRequest.destination_branch),
    created_on: pullRequest.created_on,
    updated_on: pullRequest.updated_on,
    links: { html: { href: pullRequest.link } }
  };
}

function describeComment(comment) {
  return {
    type: "pullrequest_comment",
    id: comment.id,
    content: { raw: comment.content, markup: "markdown" },
    user: describeUser(comment.author),
    created_on: comment.created_on,
    deleted: false,
    ...(comment.inline ? { inline: comment.inline } : {}),
    ...(comment.parent_id ? { parent: { id: comment.parent_id } } : {})
  };
}

function paginate(entries, { page = 1, pagelen = 10 }) {
  const values = entries.slice((page - 1) * pagelen, page * pagelen);
  const hasNext = page * pagelen < entries.length;
  return jsonResult({
    values,
    page,
    pagelen,
    size: entries.length,
    ...(hasNext ? { next: `${forgeUrl}?pagelen=${pagelen}&page=${page + 1}` } : {})
  });
}

export function addForgeComment(state, { pullRequestId, author, content, parentId = null }) {
  const comment = {
    id: state.nextCommentId++,
    pullRequestId,
    author,
    content,
    created_on: new Date().toISOString(),
    inline: null,
    parent_id: parentId
  };
  state.comments.push(comment);
  return comment;
}

export function createForgeTools(store, { originPath }) {
  const repository = ["workspaceId", "repoId"];
  const forPullRequest = [...repository, "prId"];
  const paging = ["page", "pagelen"];
  return {
    listBitbucketRepoPullRequests: {
      required: repository,
      optional: ["state", "q", ...paging],
      run: ({ state: wanted = "OPEN", q = "", ...options }) => {
        const branch = /source\.branch\.name = "([^"]*)"/.exec(q)?.[1];
        const found = store
          .read("forge")
          .pullRequests.filter((entry) => entry.state === wanted && (!branch || entry.source_branch === branch));
        return paginate(found.map((entry) => describePullRequest(entry, originPath)), options);
      }
    },
    getBitbucketRepoPullRequest: {
      required: forPullRequest,
      run: ({ prId }) => jsonResult(describePullRequest(requirePullRequest(store.read("forge"), prId), originPath))
    },
    createBitbucketRepoPullRequest: {
      required: [...repository, "title", "sourceBranch"],
      optional: ["description", "targetBranch", "closeSourceBranch", "reviewers", "draft"],
      run: ({ title, sourceBranch, targetBranch = "main", description = "" }) => {
        if (!findCommit(originPath, sourceBranch)) {
          throw new Error(`source.branch: branch "${sourceBranch}" does not exist`);
        }
        const created = store.update("forge", (state) => {
          const id = state.pullRequests.length + 1;
          const now = new Date().toISOString();
          const pullRequest = {
            id,
            title,
            description,
            state: "OPEN",
            author: botName,
            source_branch: sourceBranch,
            destination_branch: targetBranch,
            created_on: now,
            updated_on: now,
            link: `${forgeUrl}/pull-requests/${id}`
          };
          state.pullRequests.push(pullRequest);
          return pullRequest;
        });
        return jsonResult(describePullRequest(created, originPath));
      }
    },
    listBitbucketRepoPullRequestComments: {
      required: forPullRequest,
      optional: paging,
      run: ({ prId, ...options }) => {
        const comments = store.read("forge").comments.filter((comment) => comment.pullRequestId === prId);
        return paginate(comments.map(describeComment), options);
      }
    },
    addBitbucketRepoPullRequestComment: {
      required: [...forPullRequest, "content"],
      optional: ["parentCommentId"],
      run: ({ prId, parentCommentId = null, content }) => {
        const comment = store.update("forge", (state) => {
          requirePullRequest(state, prId);
          return addForgeComment(state, { pullRequestId: prId, author: botName, content, parentId: parentCommentId });
        });
        return jsonResult(describeComment(comment));
      }
    },
    // The repository of the sandbox has no pipelines, as many real ones: its build state is unknown.
    listBitbucketRepoPipelines: {
      required: repository,
      optional: ["sort", ...paging],
      run: (options) => paginate([], options)
    },
    listBitbucketRepoPipelineSteps: {
      required: [...repository, "pipelineId"],
      optional: paging,
      run: (options) => paginate([], options)
    },
    getBitbucketRepoPipelineStepLog: {
      required: [...repository, "pipelineId", "stepId"],
      run: () => {
        throw new Error("Step not found");
      }
    }
  };
}
