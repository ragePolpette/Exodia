// The Jira tools Exodia calls, with the names, arguments and result shape of the Atlassian server.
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

function describeIssue(issue, fields = []) {
  const { comments, ...details } = issue.fields;
  return {
    key: issue.key,
    fields: { ...details, ...(fields.includes("comment") ? { comment: { comments, total: comments.length } } : {}) }
  };
}

export function createTrackerTools(store) {
  return {
    searchJiraIssuesUsingJql: {
      required: ["cloudId", "jql"],
      optional: ["maxResults", "responseContentFormat", "fields", "nextPageToken"],
      // The sandbox holds one project, so the query itself is not evaluated.
      run: ({ maxResults = 50, fields }) => {
        const open = store.read("tracker").issues.filter((issue) => issue.fields.status.name !== "Done");
        return textResult({ issues: open.slice(0, maxResults).map((issue) => describeIssue(issue, fields)), isLast: true });
      }
    },
    getJiraIssue: {
      required: ["cloudId", "issueIdOrKey"],
      optional: ["fields", "responseContentFormat"],
      run: ({ issueIdOrKey, fields }) => textResult(describeIssue(findIssue(store.read("tracker"), issueIdOrKey), fields))
    },
    addCommentToJiraIssue: {
      required: ["cloudId", "issueIdOrKey", "commentBody"],
      optional: ["contentFormat", "responseContentFormat"],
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
