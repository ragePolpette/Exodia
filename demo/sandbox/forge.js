// The pull request tools of llm-bitbucket-mcp that Exodia calls, with their arguments and results.
// Merging and declining are not here: in the demo, as in production, only a person does that.
import { execFileSync } from "node:child_process";

export const forgeUrl = "https://forge.example.invalid/demo/invoice-kit";
const botName = "Exodia Bot";

function jsonResult(data) {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

function requirePullRequest(state, id) {
  const pullRequest = state.pullRequests.find((entry) => entry.id === id);
  if (!pullRequest) {
    throw new Error(`Pull request not found: ${id}`);
  }
  return pullRequest;
}

function summarize({ description: _description, ...summary }) {
  return summary;
}

function assertBranchExists(originPath, branch) {
  try {
    execFileSync("git", ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: originPath, windowsHide: true });
  } catch {
    throw new Error(`source.branch: branch "${branch}" does not exist`);
  }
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
  const forRepository = { optional: ["repository_id"] };
  const forPullRequest = { required: ["pr_id"], ...forRepository };
  return {
    find_open_pull_request: {
      required: ["source_branch"],
      optional: ["repository_id", "destination_branch"],
      run: ({ source_branch: source, destination_branch: destination }) => {
        const match = store
          .read("forge")
          .pullRequests.find(
            (entry) =>
              entry.state === "OPEN" &&
              entry.source_branch === source &&
              (!destination || entry.destination_branch === destination)
          );
        return jsonResult({ pull_request: match ? summarize(match) : null, truncated: false });
      }
    },
    create_pull_request: {
      required: ["title", "source_branch"],
      optional: ["repository_id", "description", "destination_branch", "close_source_branch", "reviewers"],
      run: ({ title, source_branch: source, destination_branch: destination = "main", description = "" }) => {
        assertBranchExists(originPath, source);
        const created = store.update("forge", (state) => {
          const id = state.pullRequests.length + 1;
          const now = new Date().toISOString();
          const pullRequest = {
            id,
            title,
            description,
            state: "OPEN",
            author: botName,
            source_branch: source,
            destination_branch: destination,
            created_on: now,
            updated_on: now,
            link: `${forgeUrl}/pull-requests/${id}`
          };
          state.pullRequests.push(pullRequest);
          return pullRequest;
        });
        return jsonResult({
          id: created.id,
          title: created.title,
          link: created.link,
          source_branch: created.source_branch,
          destination_branch: created.destination_branch
        });
      }
    },
    get_pull_request: {
      ...forPullRequest,
      run: ({ pr_id: id }) => jsonResult(requirePullRequest(store.read("forge"), id))
    },
    get_pull_request_comments: {
      ...forPullRequest,
      run: ({ pr_id: id }) => {
        const comments = store
          .read("forge")
          .comments.filter((comment) => comment.pullRequestId === id)
          .map(({ pullRequestId: _pullRequestId, ...comment }) => comment);
        return jsonResult({ count: comments.length, truncated: false, comments });
      }
    },
    get_pull_request_statuses: {
      ...forPullRequest,
      run: () => jsonResult({ count: 0, truncated: false, statuses: [] })
    },
    get_pull_request_pipeline_failure_output: {
      ...forPullRequest,
      run: () => jsonResult({ pipeline_count: 0, failure_count: 0, failures: [] })
    },
    reply_to_pull_request_comment: {
      required: ["pr_id", "parent_id", "content"],
      ...forRepository,
      run: ({ pr_id: id, parent_id: parentId, content }) => {
        const reply = store.update("forge", (state) => {
          const { link } = requirePullRequest(state, id);
          return { ...addForgeComment(state, { pullRequestId: id, author: botName, content, parentId }), link };
        });
        return jsonResult({
          success: true,
          comment_id: reply.id,
          parent_id: parentId,
          link: `${reply.link}#comment-${reply.id}`
        });
      }
    }
  };
}
