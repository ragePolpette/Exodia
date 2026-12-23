# Changelog

All notable changes to this project are documented in this file.

## [Unreleased]

### Added

- The agent and the configured checks can no longer push: git has no push address, no credential helper, no SSH agent and no prompt in their environment. A test the agent had written could push to `main` before. Exodia also compares the refs of the remote before and after. Something pushed from the worktree all the same stops the ticket (`needs_human`, reason code `PUSHED_DURING_WORK`) and the reason names the ref. A push of a colleague does not.
- The git settings of the worktree (`.git/config`, `config.worktree`, `info/attributes`, and the hooks if they are switched on) are put back after every call of the agent and every check, before Exodia's own git reads them, also after a kill. If they were changed, the ticket goes to a person (`GIT_SETTINGS_CHANGED`). Harmless settings that tools write, such as `core.hooksPath`, do not count.
- Symbolic links and submodules that a change adds or alters are never published. This is checked before and after the configured checks, in the commit, and before the push. Uncommitted files *inside* a submodule no longer make the worktree count as changed: Exodia never touches them.
- A change that deletes a test file goes to a person; `verification.allowDeletedTestFiles` lets it pass. Test cases that are removed, renamed, or skipped do not stop the work: they are named at the top of the pull request, and in the answer to a review.
- The lines a change adds are searched for passwords and keys, on by default, with general rules: known formats, private keys, and values that look random behind a name such as `password` or `apiKey`. A finding stops the ticket before the commit; the reason names file and line, never the value. `verification.secretScan.allowedValues` lists harmless values. `verification.sensitiveScan`, written for this repository, stays a separate option.
- The command line is strict. An unknown command or option, an option that the command does not use, a missing or wrong value, and two options that contradict each other stop with exit code 2, one line, and a suggestion; nothing is started. A mistyped `--dry-run` used to be ignored. New: `--version`, and `--config=<path>`. Without arguments the help is shown; it used to start `run`. The undocumented option `--mode` and options without a command are gone.
- An unknown setting in the configuration stops every command, with its full path and a suggestion: `unattended.maxOpenPullRequest; did you mean "maxOpenPullRequests"?` It used to be ignored, and so was the limit. An unknown value of `workflow.humanApprovalPolicy` is refused too; it used to mean "no approval needed".
- Errors a person can put right are one line without a stack trace, for example a configuration that does not exist or is not valid JSON.
- Exodia needs git 2.31 or newer. Older versions ignore the settings that keep the agent and the checks from pushing: `doctor` and real execution refuse them.
- **Real execution needs at least one check.** With an empty `verification.preflightCommands` it refuses to start, before anything is paid for, unless `verification.allowNoChecks` is `true`.
- `doctor` also looks at the name and address git uses for commits, and runs the configured checks once on the clean worktree. A failure there is a warning: no ticket would get through. What the checks leave behind goes to the git stash. It does not run them while Exodia is at work or when the worktree is dirty.
- One analysis per ticket instead of two. The audit judges the analysis of the same run. A second analysis is made only when a person approved the ticket or answered a question, or when the first one failed.
- The instructions for the agents are in English. The texts for people stay in the language of the ticket. The agents are also told which changes Exodia refuses.
- One short comment on the ticket says why it stopped, once for each reason, in real execution only. `workflow.commentOnStop: false` turns it off. State file: `data/unattended/stop-notices.json`.
- New action of the bridge, `listRemoteRefs`. **If you limit the actions with `mcpBridge.allowedActionsByServer`, add it**; `doctor` and every run say so.
- Documentation in `docs/`: architecture, threat model with the test behind each control, configuration, operations, and a case study with the measured live runs. The README is shorter and points there. The hygiene scan covers `docs/` and `SECURITY.md`.
- `npm run demo`: the whole unattended loop in a throwaway repository, without credentials: ticket, pull request, review round, two attempts to take over the agent, merge, lesson, and a second ticket that uses it. The agent is scripted; `npm run demo -- --live` uses `claude -p`, and `--memory <url>` a running `llm-memory`. See `demo/README.md`.
- CI runs the tests and the scripted demo on Linux and Windows.
- `llm-memory` is now a real part of the run. Before the analysis Exodia recalls related memories, the key memories of the project, and those bound to the files a ticket mentions; analysis, audit, and implementation receive them as `memory.recall`. The ids are listed in the decision, in the reports, and in the pull request description ("Memory used").
- Curated writing to `llm-memory`: what the harness observes is stored as notes that expire (`memory.note`). Only an authorized human clarification (`decision`) and a merged pull request (`lesson`, with paths and evidence) become durable memories (`memory.save`). A declined pull request is stored as a `pr_declined` note.
- Real execution claims the worktree through `llm-memory` before touching git and releases it at the end. A worktree claimed by another run blocks the ticket; an unavailable memory does not. The claim key is made of the worktree name and the repository target, never of an absolute path.
- `summary.memory` and a `Memory:` line in the final report: recalls, items used, notes, saves, failures with their codes, and whether the memory was unavailable.
- Settings for `adapters.llmMemory.mcp`: `projectId`, `agentId`, `autoCreateProject`, `recall`, and `claims`. `namespace` is still accepted as the old name of `projectId`.
- The bridge registry accepts `url` entries (streamable HTTP) with an optional `bearer_token_env_var`, besides local stdio commands. Connections have a timeout and are always closed.
- Jira and Bitbucket both use the official Atlassian MCP server, version 2 (`https://mcp.atlassian.com/v2/mcp?tools=all`), through one registry entry, `atlassian`. Exodia calls a fixed list of eleven tools; merging, approving, declining, committing through the server, starting pipelines, and deleting are not on it. Exodia was tested against a stand-in server only, never against the real service: run `doctor` first. See "Jira and Bitbucket" in `docs/CONFIGURATION.md`.
- `adapters.bitbucket.mcp.workspaceId` and `repoId`, sent with every Bitbucket call and compared with the push address of the worktree before a push. The address must also be on `bitbucket.org` or on a host of `adapters.bitbucket.mcp.allowedRemoteHosts`.
- Two ways to sign in to Atlassian: an email address and an API token from `ATLASSIAN_EMAIL` and `ATLASSIAN_API_TOKEN` (`basic_user_env_var` and `basic_token_env_var` in the registry), which the dashboard can fill from its vault, or the browser through a pinned `mcp-remote`. An unattended run never opens a browser: an `mcp-remote` that is older than 0.19.0 or has no fixed version, and any other local program that leads to the Atlassian server, is refused.
- The tools of the Atlassian server are compared with what Exodia sends, by `doctor` and at the start of every run. A missing tool or a changed argument stops the run with a reason, before any ticket is touched and before any paid call, but only if this run needs the tool and cannot do without it. Without the pipeline tools builds are unknown, without the reply tool review comments are not answered; a warning says so.
- When the Atlassian server is unreachable or nobody is signed in, the cycle ends with a reason (`MCP_SIGN_IN_REQUIRED`, `MCP_PERMISSION_DENIED`, `MCP_SERVER_UNAVAILABLE`, `MCP_CONTRACT_MISMATCH`) and a ticket already being worked on becomes `deferred_unavailable`; the event `ticket.deferred` reports it. An attempt is counted only when paid work was lost, so that the loss is not repeated in every cycle. The access to Bitbucket is tried once before the first paid call.
- Finished work whose push or pull request failed is kept, and the next cycles publish it without a paid call. It used to be paid for again, and then failed on a push that was not a fast-forward. New tickets wait (`pull_requests_not_opened`) while they would end the same way, also after a person was told: from the second refused pull request on, or at once when the server, the sign-in, or a permission is the reason. After `unattended.maxAttemptsPerTicket` cycles, or at once when the push is refused, a person is told. A pull request opened by hand is taken over if it holds the commit of Exodia, also when it was merged or declined in the meantime (new action `findClosedPullRequests`). `run` and `execute` publish finished work before they take on tickets.
- The commit of a review round that cannot be pushed follows the same rules: it stays on the local branch, is tried again without a paid call, and goes to a person after `unattended.maxAttemptsPerTicket` cycles.
- `doctor` and every run compare `mcpBridge.allowedActionsByServer`, `execution.allowedRepositories`, and `execution.allowedBaseBranches` with what the run needs, before a ticket is touched. A mistake there used to show up after the paid work, or used up the attempts of the tickets.
- `claude-code` runtime provider: Exodia starts the Claude Code CLI (`claude -p`) in the target worktree for analysis, audit, implementation, and implementation verification. The prompt goes through stdin, the answer comes from `structured_output` validated against the phase schema. The existing `claude` provider (HTTP API) is unchanged. See `config/harness.config.claude-code.example.json`.
- Every call runs with `--restricted --strict-mcp-config --permission-prompts none --permission-mode dontAsk --no-session-persistence --disable-slash-commands`, so hooks, settings, and MCP servers committed in the target repository are not loaded. The flags are checked once per process against the installed CLI; a missing flag stops the call with an update hint instead of being dropped.
- Tools per phase: `Read`, `Grep`, `Glob` everywhere; `Edit` and `Write` only for implementation in real execution, plus `Bash` limited to `verification.allowedCommandPrefixes` (`allowCommands: false` removes it). The CLI always lets its own list of read-only commands (such as `ls` or `git log`) run inside the worktree. An allowlisted test command executes code from the worktree, including code the agent just wrote.
- `auth: "subscription"` (default) never forwards `ANTHROPIC_API_KEY`, also when it is listed in `envPassthrough`; `auth: "api-key"` forwards it and fails when it is not set.
- On Windows the npm `claude.cmd` shim is resolved to its real target and started without a shell. The CLI is looked up only in absolute `PATH` entries, never in the target worktree.
- Runtime usage (cost, tokens, turns, duration, denied tool calls) is recorded per call and reported by phase and ticket in the run summary, the final report, and the execution report.
- `agentRuntime.budget.maxUsdPerRun`: when the limit is reached no new runtime call starts, and the remaining tickets end as `deferred_budget`. Deferred tickets are not stored in ticket memory and are evaluated again later; one that has cost something waits longer each time, and after three paid attempts it goes to a person. A call that times out or is interrupted is counted at its cap (`maxBudgetUsd`), because the CLI reports no cost for it.
- `doctor` command: checks node, git, the agent runtime (version, flags, sign-in), the target worktree, the real execution policies, and that each configured MCP server (stdio or HTTP) exposes the tools Exodia calls. It makes no paid call unless `--probe` is passed; `--json` prints a machine-readable result; the exit code is 1 on failure.
- `cycle` command: one unattended cycle, for Task Scheduler or cron. It first works on the pull requests Exodia opened, then takes on new tickets, but only when no review work is left and fewer than `unattended.maxOpenPullRequests` pull requests are open. `unattended.maxTicketsPerCycle` limits the new tickets (default 1). Tickets are chosen before any paid analysis: settled tickets, tickets waiting for a person, and tickets that have just failed cost nothing. A failing ticket is retried after 30 minutes, then after twice as long each time, at most `unattended.maxAttemptsPerTicket` times.
- Pull request follow-up: a new comment of an authorized reviewer (`followUp.allowedReviewers`, default `interaction.allowedResponders`) or a failed build starts one round of work on the branch of the pull request, with the same gates as a new ticket and a plain push. The comments are answered with the commit. After `followUp.maxRoundsPerPullRequest` rounds, or when no change was produced, the pull request is marked `needs_human`. A merge is stored in `llm-memory` as a lesson, a decline as a note. Exodia never merges, approves, or declines. `allowedReviewers` takes Atlassian account ids or uuids; a display name authorizes nobody, because anybody can change theirs. Only Bitbucket Pipelines of the current commit are read: builds of an external CI are reported as unknown, never as passed.
- `serve` command: repeats the cycle every `unattended.intervalMinutes` and offers a loopback HTTP interface (`GET /health`; with the key in `EXODIA_ADMIN_TOKEN`, `GET /admin/status`, `/admin/items`, `/admin/runs` and `POST /admin/pause`, `/admin/resume`, `/admin/cycle`, `/admin/shutdown`). Standard output carries one JSON event per line, without ticket text.
- `/health` and `/admin/status` report `paused` as soon as a pause is asked for, also while a cycle is still running.
- Orderly stop: `POST /admin/shutdown`, `SIGINT`, and `SIGTERM` end the running agent with every process it started, reset the ticket worktree, release the claim, the lock, and the port. A push or a pull request already being created is brought to its end. The ticket is reported as `interrupted` and taken up again later. `run`, `triage`, `execute`, and `schedule-run` handle the signals in the same way.
- Recovery after a kill: the next run takes over the lock of a process that no longer exists, ends the agent processes it left behind, releases its claim, and moves its half-done changes to `git stash`. Changes in a worktree that Exodia did not mark as its own work are never touched.
- `verification.envPassthrough`: names of environment variables the preflight commands need (see Security).
- `adapters.bitbucket.mcp.runGitHooks`: lets the git hooks of the target worktree run on commit and push. Off by default.
- `unattended.stateDirectory` holds a new file, `publications.json`: what Exodia committed for each ticket, written before the push.

### Fixed

- The token that git uses in the container, `BITBUCKET_GIT_TOKEN`, is removed from logs, reports, and error messages like the other credentials.
- Digits inside a path, a file name, an identifier, or a date are no longer taken for a phone number or a tax id.
- An analysis with the status "blocked" that also called the ticket feasible was taken for a finished plan, and the work went on. It stays blocked now, and nothing more is paid for that ticket.
- A stopped ticket shows the reason the agent or the gate gave, instead of general texts such as "requirements do not look safely automatable". A failed check is quoted with the end of its output, where the reason is; it used to be the beginning.
- Tickets read from Jira were given the repository `UNKNOWN` even when a targeting rule named one. The worktree was therefore neither claimed nor brought to the current base branch before the analysis, and the agent had to guess the name of the repository: a wrong guess blocked the ticket.
- The agent writes in the language of the ticket also when Exodia's own instructions are in another one, and is asked for a short title.
- Lessons name the repository and the product separately. An agent had read "fixed in product/repository" as the name of the repository.
- A round on a pull request that was killed right after its push is settled by the next cycle, instead of being repeated and handed to a person.
- A second pull request is no longer opened when the ticket was renamed in the meantime: the published branch name is remembered.
- Attempts: outages of git, Jira, Bitbucket, or the runtime do not count against the ticket while nothing was paid; it is retried after 30 minutes, then less often. What was paid without a result is limited: `unattended.maxAttemptsPerTicket` attempts when a server or git is to blame, five for the runtime, three for the run budget. New conditions on a ticket give its attempts back once, not in every cycle. A preflight command that ran out of time is a failed attempt and no longer blocks the ticket for good.
- A cycle that is killed during paid work costs its ticket an attempt. The ticket used to be paid for again without end if it was the reason.
- An item that got its pull request later no longer shows the reason of an earlier attempt.
- A follow-up round that was paid for counts for `followUp.maxRoundsPerPullRequest`, also when the run budget or an outage ended it.
- The worktree is claimed, checked, and put on the current base branch before the first paid call. The analysis used to read the branch of the previous ticket, and a claimed or dirty worktree was found out only after the analysis was paid. A refused ticket is reported as `ticket.blocked` with the reason `worktree_claimed`, or as `ticket.failed`.
- The worktree is reset after every ticket and round, also after a successful one: files left by a test run blocked every later ticket. It is left on the base branch without a local branch (detached).
- Commits a person made in the worktree and never pushed are kept under `refs/exodia/backup/`; `git checkout -B` used to drop them from the ticket branch.
- Recovery: the marker of an interrupted run stays until its changes are really set aside and its claim is really released. A lock file left by a killed git command is removed, after waiting for the command.
- The run lock is taken over when its pid belongs to a younger process, to the process itself (a restarted container), or when the lock file is empty.
- `followUp.enabled: false` still notices merged and declined pull requests, which make room for new tickets.
- An approval question that could not be delivered is asked again. `maxQuestionsPerTicket` no longer suppresses an approval.
- A request the model API refuses because of its content counts against the ticket; it was taken for an outage and retried without limit.
- `triage-only`: a ticket the model could not analyze because of an outage is analyzed again.
- A dry cycle writes no notes and asks no questions, and the first real run forgets what dry runs decided.
- `serve` obeys a shutdown while it is still starting. `cycle.completed` and `cycle.failed` are sent after the state has changed to idle.
- The cost of a cycle is stored after every call, so a killed process does not lose it.
- Titles and commit messages are cut after a sentence or a word, not in the middle of one.
- `targeting.rules[].target` accepts any name. Records accepted only the three names of the example configuration, so every ticket of any other product failed with "Unsupported product target".
- The commit message and the pull request title that are published are the ones verification checked. Execution built its own without the length limits, and the server refuses a title of more than 200 characters after the branch has been pushed.
- After an orderly stop in the middle of a cycle, the next start takes the work up at once instead of waiting for the interval. After a crash the interval still applies.
- `/admin/items` shows the step a ticket is at (`analysis`, `audit`, `implementation`, `implementation_verification`) and its repository while it is being worked on; it said `triage` until the end.
- The agents write plans, summaries, and replies in the language of the ticket or of the review comment.
- The decimals of a computed number such as `0.30000000000000004` are no longer redacted as a phone number.
- An audit that failed because of the runtime was remembered as `needs_review`, so the ticket was never tried again. It is now remembered as `runtime_error` and asks nobody for a clarification.
- With `verification.enabled: false` a candidate waiting for human approval, or rejected, still reached execution.
- A ticket blocked because its worktree was claimed by another run is no longer remembered as blocked.
- `npm` and `npx` preflight commands start on Windows, where they are `.cmd` files that node cannot run without a shell.
- A tool that answers with an error is now an error for Exodia too (`MCP_TOOL_ERROR` with the code of the tool). Failed writes used to be reported as stored.
- A SQL diagnostic that could not run is no longer replaced by the mock answer "mock sql diagnostic executed".
- With the `claude-code` runtime, the changed files of a real implementation are read from git instead of trusting the list declared by the model, and the implementation verifier receives the real diff.
- A runtime failure while refining an analysis leaves the ticket in review instead of aborting the whole run.
- `withRunLock` no longer deletes a lock file owned by another run when the lock is already held.
- A failing run now always writes a summary (text and JSON) with status, error, and audit trail.
- JSON state files (memory, workflow, interactions) are written atomically through a temporary file and rename.
- Repository overrides parsed from comments drop trailing punctuation.
- Porcelain status parsing in the bridge keeps leading status columns and both sides of renames.

### Removed

- The `llm-context` adapter, its bridge handler, and its settings. Tickets are mapped by the deterministic `TicketMapper` (explicit ticket fields, then `targeting.rules`), and the agents understand the code by reading the target worktree. A configuration that still contains `adapters.llmContext` loads; the key is ignored and one warning is logged.
- The bridge shadow memory file and its two actions. The operational state of a ticket stays in the local file store. `--shadow-memory-file` is ignored.
- Support for `llm-bitbucket-mcp` and for version 1 of the Atlassian server (`atlassian-rovo-mcp`), with `adapters.bitbucket.mcp.repository`, `repositoryId`, and `project`. A configuration that still uses them is rejected with a message that lists what to change.
- Support for the archived `llm-db-dev-mcp` and `llm-db-prod-mcp` servers. A configuration that names them is rejected with a migration message.

### Security

- Only the commit Exodia made is published. A commit that appeared during the work blocks the ticket; before the push the bridge checks again that there is one commit, on top of the known start, inside the allowed paths. The commit is pushed by its id.
- Path policy, diff gate, and sensitive scan run again after the preflight commands, and the commit contains only allowed paths, whatever a test run staged. Renames count as a removal and an addition.
- Preflight commands get a minimal environment instead of the one of Exodia, which holds its keys. Name what your tests need in `verification.envPassthrough`. Git does not get the keys of Exodia's services either, and does not run the hooks of the target worktree unless `adapters.bitbucket.mcp.runGitHooks` is on.
- The diff gate counts the lines of files the repository declares binary, and the implementation verifier sees them.
- Reviewers of a pull request are recognized only by account id or uuid, and people who answer in a Jira ticket by account id or email address. A display name authorizes nobody there, because anybody can change theirs. In Slack the user id decides; a name is compared only when the server sends no id. `doctor` warns about entries that look like names.
- A failed build on a commit Exodia did not make starts no work; a reviewer has to ask. The `EXODIA.md` of the target is read from the remote base branch, or from a file git ignores, never from the branch of a pull request.
- The model may plan fewer implementation rounds than `implementation.maxVerificationLoops`, not more.
- Branch names, commit messages, pull request titles and descriptions, and questions to people are redacted. The text of the ticket appears in the description as a quotation.
- The Claude Code agent may not read `.env` files, `.npmrc`, `*.pem`, and `.git/config`, or edit anything below `.git` and `EXODIA.md`. The rules cover its own tools, not the code its test commands run.
- Git and preflight programs are started by their full path: Windows looks for a bare name in the worktree first.
- Processes that a finished agent or test run left in the background are ended: on Linux all of them, on macOS and Windows those that can still be traced back.
- Review comments and build logs are untrusted input: they reach the agents only inside the delimited payload. Comments of people who are not on the list are ignored.
- The admin interface binds to loopback only, checks the `Host` header, compares the key in constant time, and is off without a key. The key is removed from the environment Exodia hands on. On Linux, code that runs as the same user can still read it from `/proc/<pid>/environ` of the Exodia process: run untrusted repositories under a separate user or in a container.
- Recalled memories are untrusted input: they reach the models only inside the delimited payload, never in the system prompt.
- `ATLASSIAN_EMAIL`, `ATLASSIAN_API_TOKEN` and the variables the registry names for the Atlassian server are taken out of the environment at the start and reach only the bridge: not the agent, test commands, git and its hooks, or other MCP servers. They are removed from logs, reports, and error texts, also when a server repeats them. This does not cover the sign-in `mcp-remote` stores in the home directory, which every program of the same user can read: prefer the token for unattended use.
- A push is refused when the push address of `origin` is not the configured workspace and repository.
- A refused memory write is logged by its code only (for example `secret_rejected`).
- Run recording writes only to an explicit `targetId` that `llm-sql-db-mcp` declares as non-production.
- `mcpBridge.allowedActionsByServer` applies to both spellings of a server name (`llm-memory` and `llm_memory`); the other spelling used to bypass the allowlist.
- Interaction answers are accepted only from authors listed in `interaction.allowedResponders`. The list is empty by default, so no human answer or approval is accepted until it is configured.
- Candidate approvals require an anchored command: `/exodia approve` or `/exodia reject`, or the bare words `approve` and `reject` as the first word of the comment. Informal replies such as `ok`, `go`, `yes`, `no`, and the Italian keywords are no longer accepted.
- Responses with a missing or unparsable timestamp, or older than the question, are rejected instead of being treated as current.
- The accepted approver, timestamp, and source are stored in the workflow state (`approval.respondedBy`, `approval.respondedAt`, `approval.responseSource`) and listed in the final report.
- A clarification no longer clears every blocker: only blockers of type `needs_clarification` can be cleared. Product and repository targets coming from comments or from model output must belong to `targeting.rules`, `verification.allowedPathPrefixesByRepo`, or `execution.allowedRepositories`; otherwise the ticket is blocked.
- Model confidence can no longer raise the heuristic confidence (the lower value is used), and the model can no longer upgrade a low-confidence or blocked feasibility.
- Runtime prompts for Codex, Pi, and the HTTP providers delimit the ticket payload as untrusted data and instruct the model not to follow instructions found inside it.
- Path policy is deny by default: a repository without an `allowedPathPrefixesByRepo` entry rejects every changed path, and real execution is blocked before touching git.
- The Codex sandbox is selected per phase: `read-only` for analysis, audit, and implementation verification, `workspace-write` only for implementation in real execution. `EXODIA_CODEX_SANDBOX` can only force `read-only`. The Pi implementation tool policy is read-only outside real execution.
- Redaction now covers `sk-` API keys, `Bearer` and `Basic` credentials, AWS access keys, Atlassian and Bitbucket tokens, GitHub and Slack tokens, private keys, and email addresses. Runtime diagnostics (`message`, `args`, `stdoutTail`, `stderrTail`) are redacted before reaching artifacts, logs, and pull requests.
- The external MCP bridge no longer inherits the whole process environment; it receives the basic system variables plus `mcpBridge.envPassthrough`.
- The public hygiene scan always includes default secret patterns, even when the configuration passes empty pattern lists.

### Changed

- `/exodia approve`, `reject` and `answer` are also understood in bold, as code, and after one mention. Exodia's own comments are never taken as an answer, and a question whose delivery is unclear is looked up instead of being asked twice.
- SQL diagnostics use `run_diagnostic_query` of `llm-sql-db-mcp`; databases are selected with `targets.prod.targetId` and `targets.dev.targetId`. Blockers returned by the server block the ticket.
- Pull request actions always name the configured workspace and repository. The lookup of an open pull request also checks the destination branch.
- The bridge is split into one module per server under `src/mcp/servers/`.
- Paths mentioned in tickets are recognized for any stack; the patterns tied to one product are gone.
- Worktree lifecycle in real execution: the Bitbucket bridge runs `git fetch`, aborts on a dirty worktree, and creates the ticket branch with `git checkout -B <branch> origin/<base>`. After each ticket `git reset --hard` and `git clean -ffd` run on the ticket worktree only; the bridge refuses to operate on the Exodia repository.
- Commits stage only the allowlisted paths (`git add -- <paths>`). When no allowlisted change exists the ticket fails and no empty pull request is opened.
- Execution never falls back to `process.cwd()`: `execution.workspaceRoot` or the Bitbucket adapter `workspaceRoot` is required, and bridge git actions require `payload.workspaceRoot`. A relative `execution.workspaceRoot` is now resolved from the config file directory.
- Dry-run skips the implementation phase unless the runtime is `mock` or `execution.dryRunImplementation` is `true`.
- New diff gate (`verification.diffGate`, default 25 files and 1000 changed lines). The `git diff --stat` is attached to execution results, the execution report, and the pull request description.
- Preflight commands run with a timeout (`preflightTimeoutMs` or per-command `timeoutMs`, default 300000 ms) and a bounded output buffer (`preflightMaxBufferBytes`, default 10 MB).
- `verification.allowedCommandPrefixes` defaults to `npm test`, `npm run lint`, and `node --test`. An empty allowlist now blocks real execution and any configured preflight command instead of allowing every command.
- Direct `run`, `triage`, and `execute` commands now use the run lock file (`scheduling.lockFile`); `--ignore-lock` bypasses it.
- MCP bridge retries apply only to read-only actions listed in `mcpBridge.retryableActions`; commits, pushes, pull requests, and comments are never retried. A bridge request that times out is ended together with the processes it started.
- A failed or blocked ticket no longer stops the execution queue; the remaining tickets are processed and every outcome is reported. Unexpected errors in a single ticket are reported as `failed`.

### Tooling

- `npm audit` reports nothing: the lock file has the fixed versions. The direct dependencies stay in their major version; two packages below them, `@hono/node-server` and `minimatch`, have fixes only in the next one, which their users accept.
- CI has a job `audit`, and a job `test` that stands for the whole matrix of systems, for the branch protection. The matrix is called `checks`.
- The slowest test files are split, so that CI runs their parts side by side.
- The hygiene check of this repository also reads `deploy/` and `examples/`.
- Added ESLint with a minimal flat config (`npm run lint`), executed in CI before the test suite.
- `package-lock.json` updated with the development dependencies; CI keeps using `npm ci`.
