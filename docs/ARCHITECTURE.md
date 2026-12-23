# Architecture

Exodia is a Node.js program without a server-side component. One process runs one cycle at a time against one target worktree. Everything that thinks (the coding agent) and everything that is remote (Jira, Bitbucket, memory) sits behind an adapter.

- [Components](#components)
- [One cycle](#one-cycle)
- [One ticket](#one-ticket)
- [Agent runtime](#agent-runtime)
- [MCP bridge](#mcp-bridge)
- [Memory](#memory)
- [State on disk](#state-on-disk)
- [Design decisions](#design-decisions)
- [Source map](#source-map)

## Components

```mermaid
flowchart LR
    operator["Operator"] --> dashboard["mcp-dashboard"]
    dashboard -->|"loopback HTTP + key"| serve
    operator --> cli["Command line"]

    subgraph exodia["Exodia process"]
        serve["serve<br/>scheduler and admin interface"] --> cycle["Cycle"]
        cli --> cycle
        cycle --> workflow["Follow-up, triage, audit,<br/>execution, verification"]
        workflow --> runtime["Agent runtime adapter"]
        workflow --> client["MCP client"]
    end

    runtime -->|"stdin and stdout"| claude["claude -p"]
    client -->|"one process per request"| bridge["run-bridge.js"]
    bridge --> git["git in the worktree"]
    bridge --> atlassian["Atlassian MCP server<br/>Jira and Bitbucket"]
    bridge --> memory["llm-memory"]
    bridge --> sql["SQL MCP server<br/>optional, off by default"]
    claude --> worktree[("Target worktree")]
    git --> worktree
```

`claude -p` has no connection to Jira, Bitbucket or the memory. It receives text and returns a structured answer. Every call to those services is made by Exodia.

## One cycle

`cycle` runs this once; `serve` repeats it. The code is in `src/orchestration/run-cycle.js`.

1. **Lock.** A second run on the same lock file is skipped.
2. **Recover.** Work left by a killed run is tidied up. See [recovery](OPERATIONS.md#recovery).
3. **Check the servers.** The tools of the Atlassian server, and the actions the configuration allows, are compared with what this run can need. If nobody is signed in or something is missing, the cycle ends here, before it touches a ticket. See [sign-in problems](OPERATIONS.md#sign-in-and-permission-problems).
4. **Follow up.** For each pull request Exodia opened: read its state, comments and build. A merge becomes a lesson. New comments of an authorized reviewer, or a failed build on a commit made by Exodia, start one round of work on the same branch.
5. **Publish what is finished.** A commit whose push or pull request failed earlier is published now. No model is called. A pull request for it that a person has opened is taken over, also when it is merged or declined already.
6. **Decide whether to take new work.** New tickets wait when any of these holds:

   | Reason code | Meaning |
   | --- | --- |
   | `pull_requests_not_opened` | finished work cannot be pushed or has no pull request yet, and new work would end the same way. One refused pull request or push may be the fault of its ticket, so new tickets wait from the second one on; anything else, such as a server that is down or a missing permission, stops them at once. This also holds after a person was told |
   | `pull_requests_unreadable` | the state of a pull request could not be read |
   | `review_queue_not_clear` | a pull request still has something to do |
   | `max_open_pull_requests` | `unattended.maxOpenPullRequests` are open |
   | `budget_exhausted` | the cycle has reached its spending limit |
   | `stopping` | an orderly stop was requested |

7. **Select tickets.** At most `unattended.maxTicketsPerCycle`. Tickets that are settled, wait for a person, or have just failed are dropped here, before any paid call.
8. **Work on them**, as described below.

### Retries

A failed ticket is retried after 30 minutes. The wait doubles each time, up to 24 hours, and after `unattended.maxAttemptsPerTicket` attempts the ticket is left alone. An unreachable server or an exhausted budget is not a failure of the ticket. It costs no attempt when nothing was paid, and the ticket is tried again later. When paid work is lost, the wait grows as well, and in the end a person is asked:

| What went wrong after paid work | Limit |
| --- | --- |
| Jira, Bitbucket or git could not be used | `unattended.maxAttemptsPerTicket` attempts |
| the agent runtime was unavailable | 5 attempts |
| the spending limit of the cycle was reached | 3 attempts |

One module decides this for the servers: `src/mcp/service-outage.js`. Finished work is not paid for again, neither by a cycle nor by `run`. It waits in `publications.json` until it can be published.

A cycle that is killed during paid work costs its ticket an attempt too, because the ticket may be the reason. A kill in the instant between the commit and its entry in `publications.json` is not covered: the work is done again.

## One ticket

1. **Prepare the worktree** (real execution). Once per run, try to read the pull requests. Then claim it in llm-memory, check that it is clean, and check out the commit at the tip of `origin/<base>`, so that the analysis reads current code. All of this happens before the first paid call.
2. **Recall.** Related memories, the key memories of the project, and those bound to files the ticket mentions.
3. **Analysis.** Rules in `targeting.rules` map the ticket to a repository and give a first assessment. The agent then reads the code and returns feasibility, a proposed fix and a plan. A repository it names must exist in the configuration.
   There is one analysis per ticket. A second one follows only when a person approved the ticket or answered a question about it, or when the first one failed.
4. **Audit.** A separate agent call challenges the analysis and the plan. It can ask for a refinement, at most `agentRuntime.audit.maxRefinementIterations` times.
5. **Approval**, optional. `workflow.humanApprovalPolicy` can require a person before any code is written.
6. **Branch.** `fix/…` or `feat/…` from the base branch.
7. **Implementation and verification.** One agent call writes. Another, read-only, checks the result and can send it back, at most `agentRuntime.implementation.maxVerificationLoops` times.
8. **Gates.** No model takes part:
   - the branch still starts from the commit Exodia prepared
   - every changed path is in the allowlist of the repository
   - the change adds or alters no symbolic link and no submodule, and deletes no test file
   - no line that the change adds contains a password or a key
   - the diff is within the file and line limits
   - the configured commands, normally the tests, pass
   - the paths and the diff are checked again after the commands ran
9. **Publish.** Commit the allowlisted paths, write the commit id to disk, push that commit, open the pull request, and comment on the ticket if possible.
10. **Tidy up.** Reset the worktree and release the claim.

A follow-up round goes through steps 7 to 9 on the existing branch. After `followUp.maxRoundsPerPullRequest` rounds, or when a round changes nothing, the pull request is marked `needs_human`.

When a ticket stops, its state, the log and one short comment on the ticket give the reason in the words of the agent or of the gate that stopped it (`src/orchestration/stop-notices.js`). An analysis that says "blocked" ends the work there: neither the audit nor the implementation is paid for.

In dry-run a cycle stops after the audit: it writes no code, no notes and no comments. The model calls of the analysis and the audit are real.

## Agent runtime

The agent is behind one interface with four phases: `analysis`, `audit`, `implementation` and `implementation_verification`. Each has a schema for its answer. An answer that does not match is an error, not a guess.

For unattended work the provider is `claude-code`, which starts the Claude Code CLI:

- The prompt goes through stdin. The answer is the CLI's structured output.
- The working directory is the target worktree.
- Every call has `--restricted --strict-mcp-config --permission-prompts none --permission-mode dontAsk --no-session-persistence --disable-slash-commands`. Exodia looks for these flags in the installed CLI first and stops if one is missing.
- `Read`, `Grep` and `Glob` are available in every phase. `Edit`, `Write`, and `Bash` limited to `verification.allowedCommandPrefixes`, only in a real implementation.
- Cost, tokens, turns and denied tool calls are recorded per call.

The other providers are listed in [CONFIGURATION.md](CONFIGURATION.md#other-providers). Only `claude-code` reports its cost, so spending limits work only with it.

## MCP bridge

Exodia starts `src/mcp/run-bridge.js` for each request, writes one JSON envelope to its stdin and reads one JSON answer. The bridge finds the server in a TOML registry (stdio or streamable HTTP), calls the tool, and turns the result into the shape Exodia uses. The git commands that change the target worktree also run there.

Consequences:

- The bridge receives only the environment variables you list, so the agent runtime and the bridge hold different credentials. The Atlassian credentials are taken out of Exodia's own environment at the start, and git does not get them from the bridge.
- For Atlassian the bridge knows eleven tools and calls no other. `src/mcp/servers/atlassian-contract.js` lists them with their arguments and says where each name comes from: Atlassian's documentation, the reports of others, or an assumption.
- The agent and the checks run without a push address and without a sign-in for git (`src/process/run-untrusted.js`). The refs of the remote and the git settings of the worktree are compared before and after (`src/execution/remote-watch.js`, `src/process/git-settings.js`).
- Before a push the bridge compares the address of `origin` with the configured workspace and repository.
- Read-only actions can be retried. Writes are never retried automatically, because a timeout does not say whether the write happened.

## Memory

Two different things are called memory.

**Ticket memory** is a local JSON file: what happened to each ticket. It keeps Exodia from working twice on the same one.

**llm-memory** is a separate service with knowledge that outlives a ticket. What Exodia writes there depends on who vouches for it:

| Event | Stored as |
| --- | --- |
| Something Exodia observed: a triage, a result, a declined pull request | a note, which expires |
| An authorized person answered a question | a durable `decision` |
| A person merged the pull request | a durable `lesson`, with paths and evidence |

If the service is unavailable the run goes on and is reported as degraded, unless `fallbackToMockOnError` is off.

## State on disk

All paths can be configured. The defaults are relative to the configuration file.

| File | Content |
| --- | --- |
| `data/memory.json` | ticket memory |
| `data/workflow-state.json` | phase and approval of each ticket |
| `data/interactions.json` | questions asked and answers received |
| `data/run.lock` | who is running now |
| `data/unattended/work-items.json` | one row per ticket: state, attempts, cost, pull request, follow-up |
| `data/unattended/cycles.json` | finished cycles and totals |
| `data/unattended/publications.json` | commits made but not yet published |
| `data/unattended/stop-notices.json` | which reasons were written on which ticket, and comments still to be written |
| `data/unattended/active-work.json` | what the current run holds; present only while it works |
| `data/unattended/active-processes.json` | agent processes to end after a crash |
| `data/unattended/paused` | present while Exodia is paused |

`publications.json` is written before the push it describes, and `active-work.json` before Exodia touches the worktree, so that a crash in between can be sorted out.

## Design decisions

**Exodia does the git work, not the agent.** An agent with push rights would have to be trusted with every branch. Here the agent edits files, and a program decides what becomes a commit. The cost is that Exodia needs a clone of its own.

**Review work comes before new work.** Otherwise an unattended tool produces pull requests faster than people review them. The queue has a limit for the same reason.

**A separate call checks the work.** The verifier does not share the conversation of the implementer. It is the same kind of model and can share its mistakes, which is why the gates without a model come last.

**Files, not a database.** One process writes them, they can be read with an editor, and a cycle handles few tickets. This would not hold for several workers at once.

**One process per bridge request.** It is slower than a persistent connection, but a request cannot hang longer than its timeout, and no connection has to survive a sleep of the machine.

**No merge.** `execution.allowMerge: true` is an error. The setting exists to say so clearly.

## Source map

| Directory | Responsibility |
| --- | --- |
| `src/cli.js` | commands and options |
| `src/orchestration/` | cycle, ticket intake, state stores |
| `src/followup/` | open pull requests: comments, builds, rounds |
| `src/config/`, `src/contracts/` | loading and defaults, shapes shared by the stages |
| `src/triage/`, `src/targeting/`, `src/tickets/` | mapping and assessment of tickets |
| `src/agents/` | triage, audit, implementation and verification stages |
| `src/agent-runtime/`, `src/prompts/` | providers, tool policy, usage ledger, prompts |
| `src/execution/`, `src/verification/` | execution policy, worktree, gates, publication |
| `src/adapters/`, `src/mcp/` | external services and the bridge |
| `src/memory/` | recall, notes, lessons, worktree claims |
| `src/interaction/` | questions to people and their answers |
| `src/serve/` | scheduler, admin interface, event stream |
| `src/scheduling/`, `src/process/` | lock, child processes, git runner |
| `src/security/`, `src/review/` | redaction, hygiene scan, publish review |
| `src/doctor/`, `src/monitoring/`, `src/reporting/`, `src/logging/` | checks, reports and logs |
| `demo/` | the demo: sandbox servers, scripted agent, sample repository |
