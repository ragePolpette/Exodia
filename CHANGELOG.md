# Changelog

All notable changes to this project are documented in this file.

## [Unreleased]

### Added

- `llm-memory` is now a real part of the run. Before the analysis Exodia recalls related memories, the key memories of the project, and those bound to the files a ticket mentions; analysis, audit, and implementation receive them as `memory.recall`. The ids are listed in the decision, in the reports, and in the pull request description ("Memory used").
- Curated writing to `llm-memory`: what the harness observes is stored as notes that expire (`memory.note`). Only an authorized human clarification (`decision`) and a merged pull request (`lesson`, with paths and evidence) become durable memories (`memory.save`). A declined pull request is stored as a `pr_declined` note.
- Real execution claims the worktree through `llm-memory` before touching git and releases it at the end. A worktree claimed by another run blocks the ticket; an unavailable memory does not. The claim key is made of the worktree name and the repository target, never of an absolute path.
- `summary.memory` and a `Memory:` line in the final report: recalls, items used, notes, saves, failures with their codes, and whether the memory was unavailable.
- Settings for `adapters.llmMemory.mcp`: `projectId`, `agentId`, `autoCreateProject`, `recall`, and `claims`. `namespace` is still accepted as the old name of `projectId`.
- The bridge registry accepts `url` entries (streamable HTTP) with an optional `bearer_token_env_var`, besides local stdio commands. Connections have a timeout and are always closed.
- `adapters.bitbucket.mcp.repositoryId`: the repository id configured in `llm-bitbucket-mcp`, when it differs from `repository`.

### Removed

- The `llm-context` adapter, its bridge handler, and its settings. Tickets are mapped by the deterministic `TicketMapper` (explicit ticket fields, then `targeting.rules`), and the agents understand the code by reading the target worktree. A configuration that still contains `adapters.llmContext` loads; the key is ignored and one warning is logged.
- The bridge shadow memory file and its two actions. The operational state of a ticket stays in the local file store. `--shadow-memory-file` is ignored.
- Support for the archived `llm-db-dev-mcp` and `llm-db-prod-mcp` servers. A configuration that names them is rejected with a migration message.

### Security

- Recalled memories are untrusted input: they reach the models only inside the delimited payload, never in the system prompt.
- A refused memory write is logged by its code only (for example `secret_rejected`).
- Run recording writes only to an explicit `targetId` that `llm-sql-db-mcp` declares as non-production.
- `mcpBridge.allowedActionsByServer` applies to both spellings of a server name (`llm-memory` and `llm_memory`); the other spelling used to bypass the allowlist.
- Interaction answers are accepted only from authors listed in `interaction.allowedResponders` (Jira account id, email, or display name). The list is empty by default, so no human answer or approval is accepted until it is configured.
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

- SQL diagnostics use `run_diagnostic_query` of `llm-sql-db-mcp`; databases are selected with `targets.prod.targetId` and `targets.dev.targetId`. Blockers returned by the server block the ticket.
- Pull request actions send `repository_id` to `llm-bitbucket-mcp`, so the configured repository is used instead of the server default. The lookup of an open pull request also checks the destination branch.
- The bridge is split into one module per server under `src/mcp/servers/`.
- Paths mentioned in tickets are recognized for any stack; the patterns tied to one product are gone.
- Worktree lifecycle in real execution: the Bitbucket bridge runs `git fetch`, aborts on a dirty worktree, and creates the ticket branch with `git checkout -B <branch> origin/<base>`. Blocked or failed tickets trigger `git reset --hard` and `git clean -fd` on the ticket worktree only; the bridge refuses to operate on the Exodia repository.
- Commits stage only the allowlisted paths (`git add -- <paths>`). When no allowlisted change exists the ticket fails and no empty pull request is opened.
- Execution never falls back to `process.cwd()`: `execution.workspaceRoot` or the Bitbucket adapter `workspaceRoot` is required, and bridge git actions require `payload.workspaceRoot`. A relative `execution.workspaceRoot` is now resolved from the config file directory.
- Dry-run skips the implementation phase unless the runtime is `mock` or `execution.dryRunImplementation` is `true`.
- New diff gate (`verification.diffGate`, default 25 files and 1000 changed lines). The `git diff --stat` is attached to execution results, the execution report, and the pull request description.
- Preflight commands run with a timeout (`preflightTimeoutMs` or per-command `timeoutMs`, default 300000 ms) and a bounded output buffer (`preflightMaxBufferBytes`, default 10 MB).
- `verification.allowedCommandPrefixes` defaults to `npm test`, `npm run lint`, and `node --test`. An empty allowlist now blocks real execution and any configured preflight command instead of allowing every command.
- Direct `run`, `triage`, and `execute` commands now use the run lock file (`scheduling.lockFile`); `--ignore-lock` bypasses it.
- MCP bridge retries apply only to read-only actions listed in `mcpBridge.retryableActions`; commits, pushes, pull requests, and comments are never retried. Bridge timeouts terminate the whole process tree on Windows.
- A failed or blocked ticket no longer stops the execution queue; the remaining tickets are processed and every outcome is reported. Unexpected errors in a single ticket are reported as `failed`.

### Fixed

- A tool that answers with an error is now an error for Exodia too (`MCP_TOOL_ERROR` with the code of the tool). Failed writes used to be reported as stored.
- A SQL diagnostic that could not run is no longer replaced by the mock answer "mock sql diagnostic executed".
- `withRunLock` no longer deletes a lock file owned by another run when the lock is already held.
- A failing run now always writes a summary (text and JSON) with status, error, and audit trail.
- JSON state files (memory, workflow, interactions) are written atomically through a temporary file and rename.
- Repository overrides parsed from comments drop trailing punctuation.
- Porcelain status parsing in the bridge keeps leading status columns and both sides of renames.

### Tooling

- Added ESLint with a minimal flat config (`npm run lint`), executed in CI before the test suite.
- `package-lock.json` updated with the development dependencies; CI keeps using `npm ci`.
