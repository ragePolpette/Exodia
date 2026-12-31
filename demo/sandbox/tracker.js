// The Jira tools Exodia calls, with the names, arguments and result shape of the Atlassian server
// (version 2).
const botName = "Exodia Bot";

function textResult(data) {
  return { content: [{ type: "text", text: JSON.stringify(data) }] };
}

function findIssue(state, key) {
  const issue = state.issues.find((entry) => entry.key === key);
  if (!issue) {
    throw new Error(`Issue does not exist: ${key}`);
  }
  return issue;
}

function describeIssue({ key, fields: { comments: _comments, ...fields } }) {
  return { key, fields };
}

export function createTrackerTools(store) {
  return {
    searchJiraIssuesUsingJql: {
      required: ["cloudId", "jql"],
      optional: ["maxResults", "responseContentFormat", "fields", "nextPageToken"],
      // The sandbox holds one project, so the query itself is not evaluated.
      run: ({ maxResults = 50 }) => {
        const open = store.read("tracker").issues.filter((issue) => issue.fields.status.name !== "Done");
        return textResult({ issues: open.slice(0, maxResults).map((issue) => describeIssue(issue)), isLast: true });
      }
    },
    listJiraIssueComments: {
      required: ["cloudId", "issueIdOrKey"],
      optional: ["startAt", "maxResults", "responseContentFormat"],
      run: ({ issueIdOrKey, startAt = 0, maxResults = 50 }) => {
        const { comments } = findIssue(store.read("tracker"), issueIdOrKey).fields;
        return textResult({ comments: comments.slice(startAt, startAt + maxResults), startAt, maxResults, total: comments.length });
      }
    },
    addOrEditJiraIssueComment: {
      required: ["cloudId", "issueIdOrKey", "commentBody"],
      optional: ["commentId", "contentFormat", "responseContentFormat"],
      run: ({ issueIdOrKey, commentBody }) =>
        textResult(
          store.update("tracker", (state) => {
            const comment = {
              id: `${state.nextCommentId++}`,
              author: { displayName: botName, accountId: "exodia-bot" },
              body: commentBody,
              created: new Date().toISOString()
            };
            findIssue(state, issueIdOrKey).fields.comments.push(comment);
            return comment;
          })
        )
    }
  };
}
