# What data goes where

Exodia runs on your machine, but the text of tickets and parts of your code leave it: they go to the provider of the model. This page lists every place, how long the data stays there and which setting limits it.

It describes this version of the code and pages read on **23 December 2026**. It is not legal advice and says nothing about whether your use is allowed. The questions for a lawyer are [at the end](#questions-for-a-lawyer), marked **[lawyer]**.

- [In short](#in-short)
- [What leaves the machine](#what-leaves-the-machine)
- [Which account for Claude](#which-account-for-claude)
- [What stays on the machine](#what-stays-on-the-machine)
- [What redaction does and does not do](#what-redaction-does-and-does-not-do)
- [How to send less](#how-to-send-less)
- [Deleting](#deleting)
- [Region](#region)
- [Not verified](#not-verified)
- [Questions for a lawyer](#questions-for-a-lawyer)

## In short

| Recipient | What it gets | Can it be avoided? |
| --- | --- | --- |
| Provider of the model | ticket, comments, memories, the files the agent reads, the diff | no. Without it there is no agent |
| Atlassian | pull request text, commits, answers and questions in comments | no. This is where the result goes |
| Embeddings provider of llm-memory | the text of memories and the search text of each ticket | yes: `MEMORY_EMBEDDING=off`, a local model, or no llm-memory |
| Slack | questions to people | yes: off by default |
| Whatever the tests of your repository call | whatever they send | only by limiting the network of the machine |

Exodia has no server of its own and sends no usage data to its authors.

## What leaves the machine

| What | To whom | How long there | How to limit it | Where to check |
| --- | --- | --- | --- | --- |
| **The prompt.** Summary and description of the ticket, review comments and answers of people, recalled memories, earlier plans, the diff, `EXODIA.md`, and the path of the worktree. **Not redacted**: an email address or a phone number in the ticket is in the prompt | provider of the model, through the Claude Code CLI | see [the account](#which-account-for-claude) | a label in the JQL, so that a person chooses each ticket; `adapters.llmMemory.mcp.recall` | [`claude-code-prompt.js`](../src/agent-runtime/claude-code-prompt.js), [`agent-prompt-context.js`](../src/agent-runtime/agent-prompt-context.js) |
| **Code.** Every file the agent opens or finds while searching, in each of the four phases, and the output of the commands it may run | the same | the same | keep secrets and data out of the worktree. The CLI is told not to read `.env`, `.env.*`, `.npmrc`, `.git/config` and `*.pem`; a test the agent starts is not bound by that | [`claude-code-args.js`](../src/agent-runtime/claude-code-args.js), [`claude-code-config.js`](../src/agent-runtime/claude-code-config.js) |
| **Usage metrics of the CLI.** According to its documentation never code, prompts or file paths [C1] | Anthropic and its logging services | not stated on the page | set `DISABLE_TELEMETRY=1` **and** list the name in `envPassthrough` of the provider. Without the second step the variable does not reach the CLI | [`runtime-process-policy.js`](../src/agent-runtime/runtime-process-policy.js) |
| **Error reports of the CLI**, on for sign-ins with Pro, Max or Ultra [C1] | Anthropic | not stated on the page | the same with `DISABLE_ERROR_REPORTING=1`. `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` covers both | the same file |
| **Commits**: the changed files | Bitbucket | until you delete the branch or the repository | `verification.allowedPathPrefixesByRepo`; `verification.secretScan`, on by default | [`verification-service.js`](../src/verification/verification-service.js) |
| **Pull request**: the ticket's description, analysis, plan, memories used, changed files, results. Redacted | Bitbucket. In a public repository everybody can read it | until you delete it | `security.redaction` | [`execution-agent.js`](../src/agents/execution-agent.js) |
| **Comments**: link to the pull request, the reason why a ticket stopped, questions, answers to reviewers. Redacted | Jira and Bitbucket | until you delete them | `interaction.enabled`, `workflow.commentOnStop`, `followUp.enabled` | [`interaction-service.js`](../src/interaction/interaction-service.js), [`pull-request-comment.js`](../src/tickets/pull-request-comment.js) |
| **Requests to Atlassian**: JQL, keys of tickets, the sign-in | Atlassian's MCP server, `mcp.atlassian.com` | not verified | the rights of the account you give to Exodia | [`codex.mcp.reference.toml`](../config/codex.mcp.reference.toml) |
| **Questions in Slack** | Slack | according to your workspace | off unless `interaction.transports.slack.enabled` | [`interaction-service.js`](../src/interaction/interaction-service.js) |
| **Diagnostic queries**, only with `adapters.llmSqlDb` | your database server. The result can enter the prompt | according to your database | off by default | [Configuration](CONFIGURATION.md#services) |
| **What the tests send.** The tests are code the agent may just have written, and they can use the network | anybody | unknown | a container or a machine with limited network; `allowCommands: false` and `verification.allowNoChecks` without `preflightCommands` | [Threat model](THREAT_MODEL.md#5-agent-written-code-run-by-npm-test) |

### llm-memory and embeddings

llm-memory is optional. It is a separate server, normally on the same machine. Exodia sends it redacted text: short notes about each ticket, answers of people, and a lesson for each merged pull request. It searches with the key, the summary and the first 600 characters of the description, also redacted ([`semantic-insights.js`](../src/memory/semantic-insights.js), [`llm-memory-mcp-adapter.js`](../src/adapters/llm-memory-mcp-adapter.js)).

**From there the text goes on to an embeddings provider, unless you change it.** This is what [llm-memory](https://github.com/ragePolpette/llm-memory) did when its code was read for this page:

| Setting of llm-memory | Default | Effect |
| --- | --- | --- |
| `MEMORY_EMBEDDING` | `on` | the text of every memory and note, and every search text, is sent to the provider, at most 8,000 characters each |
| `MEMORY_EMBEDDING_BASE_URL` | the API of Fireworks AI | who receives it |
| `FIREWORKS_API_KEY` | none | **without a key the text is sent all the same**, only without sign-in. The provider refuses it after receiving it. A missing key is no protection |

To keep it on the machine, choose one:

- `MEMORY_EMBEDDING=off`. The search then uses words only.
- a local model: `MEMORY_EMBEDDING_BASE_URL` with an address on `localhost`. The README of llm-memory has the settings.
- no llm-memory: leave `adapters.llmMemory` out. Exodia uses its own file.

How long the embeddings provider keeps the text: not verified.

## Which account for Claude

The account decides how long the model provider keeps the prompts and whether it may train on them. According to the documentation of Claude Code [C1]:

| | Free, Pro, Max, Ultra | Team, Enterprise, API key |
| --- | --- | --- |
| Terms | consumer terms [C2] | commercial terms [C2] |
| Training on your data | yes, if the setting of the account allows it | no, unless the customer has agreed to it |
| Kept for | 5 years if training is allowed, otherwise 30 days | 30 days |
| No retention at all | no | for some Enterprise customers, on request |

The setting in Exodia is `auth` under `agentRuntime.providers["claude-code"]`: `subscription` is the default and uses the sign-in of the CLI, whichever plan that is. `api-key` uses `ANTHROPIC_API_KEY`. **Exodia does not know which plan is behind a sign-in and does not warn you.**

For work on somebody else's code or tickets, look at these points on the pages [C1] and [C2] before you start:

- the training setting of a consumer account
- the sentence that the limits of Pro, Max and Ultra assume ordinary, individual use
- the rule that nobody may pay for, resell or pass on Claude usage on behalf of their end users

Other providers can be configured, among them models on your own machine. Then this section does not apply, and the rules of that provider do. Unattended work has been tried with Claude Code only.

## What stays on the machine

All files are plain text. They get the default permissions of your system, so on a shared machine other users may be able to read them. Except for the logs they are not redacted: the title of a ticket and the words of the agent are stored as they are. Paths are relative to the configuration file and can be changed. Git ignores `data/`.

| File | Content | How long |
| --- | --- | --- |
| `data/memory.json` | per ticket: decision, reason, branch, link | until you delete it; the newest state replaces the older one |
| `data/agent-artifacts.json`, `data/implementation-artifacts.json` | per ticket: the plan and the result in the words of the agent, which may quote the ticket | the same |
| `data/workflow-state.json` | per ticket: phase, approval, who approved | the same |
| `data/interactions.json` | questions, answers, name and account id of who answered | until you delete it |
| `data/unattended/work-items.json` | per ticket: summary, state, cost, pull request | until you delete it |
| `data/unattended/cycles.json` | the runs with their cost, without text of tickets | the last 100 runs |
| `data/unattended/publications.json` | per ticket: branch and commit | until you delete it |
| `data/unattended/stop-notices.json` | per ticket: the reasons written on it | until you delete it |
| `data/logs/`, only with `logging.file.enabled` | one folder per day: steps, tokens, cost, errors. Redacted. When a call of the CLI fails, the end of its output, up to 4,000 characters | **nothing deletes them** |
| the worktree | your code, branches of Exodia | until you delete it |
| `~/.claude/` | sign-in and settings of the CLI | managed by the CLI |
| `~/.claude/projects/` | transcripts of *your own* sessions, 30 days by default [C1]. Exodia starts the CLI with `--no-session-persistence`, which according to the documentation writes none [C3] | `cleanupPeriodDays` in the settings of the CLI |
| `~/.mcp-auth/`, only for the sign-in with the browser | access to Jira and Bitbucket | until you delete it |
| database of llm-memory, `memory-v2.db` | notes, answers, lessons | notes 60 days (`MEMORY_EPISODE_TTL_DAYS`), unless a lesson refers to them. Lessons and answers have no end: they are closed, not deleted |

The HTTP interface of `serve` listens on this machine only, needs a key and shows redacted text ([threat model](THREAT_MODEL.md#6-another-program-or-web-page-on-the-machine)).

## What redaction does and does not do

`security.redaction` is on by default. It replaces recognised passwords and keys, email addresses, web addresses, Windows user folders, phone numbers and tax ids ([`redaction.js`](../src/security/redaction.js)).

- It works on what Exodia writes: pull requests, questions, memories, logs, reports.
- It does **not** work on the prompt. The model gets the ticket as it was written.
- It works with patterns. It does not recognise names of people, postal addresses, order numbers, or health or bank data in free text.
- It does not change the code the agent writes. A name copied into a test is in the commit.

This was tried with an invented address and phone number in a ticket: both were in every prompt, and neither was in the pull request or in the files under `data/`. In the title of a ticket they would have been in `data/`.

## How to send less

1. Let people choose the tickets: a label in the JQL, set after somebody has looked for personal data.
2. Give Exodia a repository without real data in tests, dumps or configuration.
3. Decide on the Claude account first, and write down which one it is.
4. Set `MEMORY_EMBEDDING=off`, or do not use llm-memory.
5. Switch off the metrics and error reports of the CLI, with `envPassthrough`.
6. Give Exodia an Atlassian account of its own that sees one project and one repository.
7. Delete `data/logs/` at an interval you decide.

## Deleting

There is no command that deletes everything about a ticket or a person. By hand:

- stop Exodia, remove the ticket's entries from the files under `data/`, and delete the logs of the days in question
- delete the branch, the pull request comments and the ticket comments in Bitbucket and Jira
- llm-memory has no operation to delete a memory. With closing, the text stays in the database. To remove it you have to work on the database file
- what the model provider and the embeddings provider have received stays there for the time their terms say

## Region

- Claude API: the documentation names two choices for where the model runs, `global` and `us`. `global` is the default. Data is stored in the `us` workspace region, the only one available [C4]. Exodia has no setting for it.
- The CLI can also use Claude through Amazon Bedrock, Google Cloud or Microsoft Foundry, where the region depends on that service. Their variables would have to be listed in `envPassthrough`. **Nobody has tried this with Exodia.**
- Atlassian and the embeddings provider: not verified.

## Not verified

- how long Atlassian keeps the requests to its MCP server
- how long Fireworks AI keeps texts for embeddings
- whether the CLI, under the options Exodia uses, sends anything its documentation does not mention. The network traffic was not recorded
- whether `cleanupPeriodDays` and other settings in the user's settings file apply when the CLI runs with `--restricted`

## Questions for a lawyer

This page answers none of them. Marked so that nobody mistakes them for technical questions.

| | Question |
| --- | --- |
| **[lawyer]** | Tickets of a support desk often hold personal data of customers. On which basis may it be sent to the provider of the model, and to the embeddings provider? |
| **[lawyer]** | Who is controller and who is processor when a supplier runs Exodia on the tickets of a client? Which agreements are needed with Anthropic, Atlassian and the others, and is there one for the kind of account in use? |
| **[lawyer]** | The data can be processed outside the European Union. What does that require? |
| **[lawyer]** | May an individual plan be used for work on a client's code, given the terms in [C2]? |
| **[lawyer]** | What do the contracts with clients say about giving their code or tickets to third parties? Do they have to be informed or asked? |
| **[lawyer]** | Do people who read the comments and pull requests have to be told that a program wrote them? What follows from the European rules on artificial intelligence for this use? |
| **[lawyer]** | How long may, and how long must, the logs and state files be kept? How is a request for deletion answered when one of the places cannot delete? |
| **[lawyer]** | Review comments are matched with account ids, and `interactions.json` names who answered. What has to be agreed with employees? |
| **[lawyer]** | To whom does the generated code belong, and who answers for it? |

## Sources

Read on 23 December 2026.

- [C1]: Claude Code, data usage
- [C2]: Claude Code, legal and compliance
- [C3]: Claude Code, files on disk
- [C4]: Claude API, data residency
- llm-memory: its README and source code, `src/store_v2/embeddings.py`, `indexer.py` and `store.py`. A request without a key was tried against a local address

[C1]: https://code.claude.com/docs/en/data-usage
[C2]: https://code.claude.com/docs/en/legal-and-compliance
[C3]: https://code.claude.com/docs/en/claude-directory
[C4]: https://platform.claude.com/docs/en/manage-claude/data-residency
