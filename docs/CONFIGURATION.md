# Configuration

One JSON file holds the whole configuration. Pass it with `--config`; without it Exodia uses `config/harness.config.example.json`, which only touches mock data.

- [Where files go](#where-files-go)
- [A complete example](#a-complete-example)
- [Real execution](#real-execution)
- [MCP servers](#mcp-servers)
- [Instructions for the agent: EXODIA.md](#instructions-for-the-agent-exodiamd)
- [Reference](#reference)
- [Other providers](#other-providers)
- [Example files](#example-files)

## Where files go

Real values belong in files git ignores: `config/local/` and `config/*.local.json` or `config/*.local.toml`. The dashboard looks for `config/local/harness.local.json`.

Paths in the configuration are resolved from the folder of the configuration file. There are three exceptions:

- `adapters.bitbucket.mcp.workspaceRoot` must be absolute
- `mcpBridge.args` and the paths in it are resolved from the folder you start Exodia in; start it in the root of this repository
- state files that are not configured go to a `data/` folder next to the configuration file

A configuration never contains a password or a token. It contains names of environment variables, and the process that starts Exodia sets them.

## A complete example

For Claude Code, llm-memory, Jira and one Bitbucket repository. Copy it to `config/local/harness.local.json` and change `shop`, `SHOP`, the site, the reviewer and the two kinds of paths. It starts in dry-run.

```json
{
  "agentRuntime": {
    "enabled": true,
    "provider": "claude-code",
    "workspaceRoot": "/path/to/worktree",
    "budget": { "maxUsdPerRun": 5 },
    "providers": {
      "claude-code": {
        "model": "sonnet",
        "maxBudgetUsd": 2
      }
    }
  },
  "adapters": {
    "jira": {
      "kind": "mcp",
      "mcp": {
        "server": "atlassian-rovo-mcp",
        "cloudId": "your-site.atlassian.net",
        "jql": "project = SHOP AND labels = exodia AND statusCategory != Done ORDER BY priority DESC"
      }
    },
    "llmMemory": {
      "kind": "mcp",
      "mcp": { "server": "llm-memory", "projectId": "shop" }
    },
    "bitbucket": {
      "kind": "mcp",
      "mcp": {
        "server": "llm-bitbucket-mcp",
        "repository": "shop",
        "workspaceRoot": "/path/to/worktree"
      }
    }
  },
  "mcpBridge": {
    "mode": "external",
    "command": "node",
    "args": ["./src/mcp/run-bridge.js", "--registry", "./config/codex.mcp.reference.toml"],
    "timeoutMs": 60000,
    "envPassthrough": []
  },
  "targeting": {
    "rules": [
      {
        "target": "shop",
        "repoTarget": "shop",
        "projectKeys": ["SHOP"],
        "feasibility": "feasible"
      }
    ]
  },
  "execution": {
    "dryRun": true,
    "trustLevel": "mcp-readonly",
    "allowRealPrs": false,
    "baseBranch": "main",
    "allowedRepositories": ["shop"],
    "allowedBaseBranches": ["main"],
    "workspaceRoot": "/path/to/worktree"
  },
  "verification": {
    "allowedPathPrefixesByRepo": { "shop": ["src", "test"] },
    "allowedCommandPrefixes": [["npm", "test"]],
    "preflightCommands": [{ "label": "unit tests", "command": "npm", "args": ["test"] }]
  },
  "workflow": { "humanApprovalPolicy": "skip" },
  "followUp": { "allowedReviewers": ["Name Shown By Bitbucket"] },
  "unattended": {
    "intervalMinutes": 15,
    "maxOpenPullRequests": 3,
    "maxTicketsPerCycle": 1
  },
  "logging": { "includeTimestamp": true, "file": { "enabled": true } }
}
```

Three choices in it are worth a second look:

- The JQL asks for a label, so that Exodia sees only tickets a person has chosen for it. This is the simplest control over what it works on.
- `preflightCommands` is empty unless you set it. Without it Exodia runs no tests of its own before it opens a pull request.
- `allowedPathPrefixesByRepo` should not contain places where a change acts outside the program itself: CI definitions, `package.json`, deployment scripts.

On Windows write paths with double backslashes, for example `"C:\\work\\shop"`.

## Real execution

Run a few cycles in dry-run and read the plans. Then change three values under `execution`:

```json
{
  "execution": {
    "dryRun": false,
    "trustLevel": "mcp-write",
    "allowRealPrs": true
  }
}
```

Run `doctor` again. In real mode it also fails when the path allowlist, the command allowlist or the Bitbucket adapter is missing, or when the worktree is dirty. It warns when a list of people is empty, when a display name is used instead of an account, and when spending has no limit.

The option `--real-run` only turns dry-run off for one command. It does not replace the other two settings. `--dry-run` always wins over the file.

## MCP servers

Exodia finds the servers in a TOML registry. [`config/codex.mcp.reference.toml`](../config/codex.mcp.reference.toml) has the default addresses. If yours differ, copy it to `config/codex.mcp.local.toml` and change the path in `mcpBridge.args`.

| Adapter | Server | Address in the reference registry |
| --- | --- | --- |
| `jira` | Atlassian's MCP server, through `mcp-remote` | `https://mcp.atlassian.com/v2/mcp` |
| `bitbucket` | [llm-bitbucket-mcp](https://github.com/ragePolpette/llm-bitbucket-mcp) | `http://127.0.0.1:8783/mcp` |
| `llmMemory` | [llm-memory](https://github.com/ragePolpette/llm-memory) | `http://127.0.0.1:8767/mcp` |
| `llmSqlDb`, optional | [llm-sql-db-mcp](https://github.com/ragePolpette/llm-sql-db-mcp) | `http://127.0.0.1:8784/mcp` |

`doctor` connects to each configured server and names the tools it does not find.

**Jira.** The proxy opens a browser for the sign-in the first time. Run its command from the registry once by hand before the first unattended start. Exodia calls `searchJiraIssuesUsingJql`, `getJiraIssue` and `addCommentToJiraIssue`. These calls have been tested only with sandbox servers, and Atlassian can rename its tools: if `doctor` reports one as missing, that part does not work with your server.

**Bitbucket.** `repository` is the name of the repository, and `repositoryId` the id configured in llm-bitbucket-mcp when the two differ. To answer review comments, the server needs a tool that is off by default. Naming the write tools replaces its default list, which is a good occasion to leave out merging:

```sh
export MCP_BB_ENABLED_WRITE_TOOLS=create_pull_request,reply_to_pull_request_comment
```

**llm-memory.** The project named in `projectId` is created at the first use. Unless you configure it otherwise, llm-memory sends the text of memories to an embeddings provider when a key is present. `MEMORY_EMBEDDING=off` keeps everything local and uses full-text search only.

**Servers with a token.** Uncomment `bearer_token_env_var` in the registry, and list the same variable in `mcpBridge.envPassthrough`. The bridge does not see it otherwise, and `doctor` says so.

## Instructions for the agent: EXODIA.md

The agent gets two instruction files in every phase:

- **General:** how to work under Exodia. This is [`EXODIA.md.example`](../EXODIA.md.example) in this repository, or your own `EXODIA.md` next to it if you want to change the rules. Git ignores the copy.
- **About the target:** `EXODIA.md` in the root of the target repository. Describe the layout, the conventions and how to check a change, as you would for a new colleague. The demo has a [short one](../demo/template/EXODIA.md).

Commit the second file on the base branch, or keep it out of git with the `.gitignore` of the target. Otherwise it is not used once the base branch exists on the remote. The version on a pull request branch is never used. With `agentRuntime.requireTargetInstructions: true` Exodia refuses to work without it.

## Reference

Defaults are in [`src/config/load-config.js`](../src/config/load-config.js), [`src/config/unattended-config.js`](../src/config/unattended-config.js) and [`src/agent-runtime/claude-code-config.js`](../src/agent-runtime/claude-code-config.js).

### Mode and execution

| Setting | Default | Meaning |
| --- | --- | --- |
| `mode` | `triage-and-execution` | `triage-only` stops after the plan |
| `execution.enabled` | `true` | `false` turns off everything after the triage |
| `execution.dryRun` | `true` | plan only; this setting decides, not the top-level `dryRun` of older files |
| `execution.trustLevel` | from the other settings | `mock`, `mcp-readonly` or `mcp-write` |
| `execution.allowRealPrs` | `false` | required for real pull requests |
| `execution.allowMerge` | `false` | `true` is refused: Exodia never merges |
| `execution.baseBranch` | none | branch that work starts from and returns to |
| `execution.allowedRepositories`, `execution.allowedBaseBranches` | `[]` | when not empty, anything else is refused |
| `execution.workspaceRoot` | none | the clone Exodia works in; the same folder as `agentRuntime.workspaceRoot` |
| `execution.reuseOpenPullRequests` | `true` | use an open pull request of the same branch instead of a new one |
| `execution.dryRunImplementation` | `false` | lets `run` and `execute` call the implementation phase in dry-run |

### Agent runtime

| Setting | Default | Meaning |
| --- | --- | --- |
| `agentRuntime.enabled` | `false` | without it, only the rules assess tickets |
| `agentRuntime.provider` | `mock` | see [Other providers](#other-providers) |
| `agentRuntime.workspaceRoot` | none | folder the agent works in |
| `agentRuntime.requireTargetInstructions` | `false` | refuse to work without `EXODIA.md` in the target |
| `agentRuntime.budget.maxUsdPerRun` | `0`, no limit | spending limit of one cycle or run; `claude-code` only |
| `agentRuntime.audit.maxRefinementIterations` | `2` | how often the audit can send a plan back |
| `agentRuntime.implementation.maxVerificationLoops` | `3` | how often the verifier can send the code back |
| `agentRuntime.enabledPhases` | all four | phases that use the agent |
| `agentRuntime.fallbackToHeuristics` | `true` | when an analysis call fails, go on with the earlier assessment; a failed audit always stops the ticket |

Under `agentRuntime.providers["claude-code"]`:

| Setting | Default | Meaning |
| --- | --- | --- |
| `command` | `claude` | name on `PATH`, or a full path |
| `args` | `[]` | launcher arguments such as a script path; CLI options are refused |
| `model` | the CLI's default | model or alias |
| `phaseModels` | none | a different model per phase |
| `effort` | the CLI's default | `low`, `medium`, `high`, `xhigh`, `max` |
| `maxTurns` | 40, 25, 80, 30 | limit for `analysis`, `audit`, `implementation`, `implementation_verification` |
| `maxBudgetUsd` | `0`, no limit | spending limit of one call |
| `timeoutMs` | `900000` | time limit of one call |
| `allowCommands` | `true` | `false` removes `Bash` from the implementation |
| `auth` | `subscription` | `subscription` uses the CLI's sign-in and never forwards `ANTHROPIC_API_KEY`; `api-key` requires and forwards it |
| `envPassthrough` | `[]` | additional variables for the agent, for example `HTTPS_PROXY` |

### Verification

| Setting | Default | Meaning |
| --- | --- | --- |
| `verification.allowedPathPrefixesByRepo` | `{}` | allowed folders and files per repository; `default` applies to the others; nothing is allowed without an entry |
| `verification.allowedCommandPrefixes` | `npm test`, `npm run lint`, `node --test` | commands the agent and the preflight may run |
| `verification.preflightCommands` | `[]` | checks Exodia runs: `label`, `command`, `args`, `cwd`, `timeoutMs`, `allowedExitCodes`, `enabled` |
| `verification.preflightTimeoutMs` | `300000` | time limit of one command |
| `verification.preflightMaxBufferBytes` | `10485760` | output limit of one command |
| `verification.envPassthrough` | `[]` | additional variables for these commands |
| `verification.diffGate.maxFiles` | `25` | largest number of changed files |
| `verification.diffGate.maxChangedLines` | `1000` | largest number of changed lines |
| `verification.minConfidence` | `0.75` | below this, a ticket does not go on by itself |
| `verification.maxCommitMessageLength`, `verification.maxPullRequestTitleLength` | `120` | longer names are refused |
| `verification.sensitiveScan.enabled` | `false` | scan the target for secrets and forbidden text before the commit |

The scan was written for this repository, so its defaults expect Exodia's own example files. To use it on another repository, set `includePaths` to your folders and `exampleFiles` to at least one file that exists there, for example `[{ "path": "package.json" }]`. `forbiddenLiteralPatterns` and `forbiddenRegexPatterns` add your own rules.

### Tickets and people

| Setting | Default | Meaning |
| --- | --- | --- |
| `targeting.rules` | placeholders | which project keys and words belong to which repository |
| `workflow.humanApprovalPolicy` | `skip` | `always`, or `on_low_confidence`, asks a person before any code is written |
| `interaction.enabled` | `false` | ask questions in the ticket or in Slack |
| `interaction.allowedResponders` | `[]` | who may answer and approve; empty means nobody |
| `interaction.destinations` | `["ticket"]` | `ticket`, `slack` or both |
| `interaction.maxQuestionsPerTicket` | `1` | |
| `interaction.transports.slack` | off | `server`, `postAction`, `collectRepliesAction` and `channel` of your Slack MCP server |
| `followUp.enabled` | `true` | answer review comments and failed builds |
| `followUp.allowedReviewers` | `interaction.allowedResponders` | whose comments start work |
| `followUp.maxRoundsPerPullRequest` | `3` | 1 to 20, then a person is asked |

People are matched by account id or email address, without regard to case. A display name counts only when the source sends neither, which is the case for llm-bitbucket-mcp today. The [threat model](THREAT_MODEL.md#2-somebody-who-comments) explains what that means.

An approval needs a command at the start of a comment: `/exodia approve` or `/exodia reject`. The bare words `approve` and `reject` also work as the first word; `ok` and `yes` do not. A clarification can start with `/exodia answer`.

### Unattended operation

| Setting | Default | Meaning |
| --- | --- | --- |
| `unattended.intervalMinutes` | `15` | 1 to 1440, from start to start |
| `unattended.maxOpenPullRequests` | `3` | no new tickets above this number |
| `unattended.maxTicketsPerCycle` | `1` | |
| `unattended.maxAttemptsPerTicket` | `3` | failures before a ticket is left alone |
| `unattended.shutdownTimeoutMs` | `20000` | 1000 to 600000; keep it below the dashboard's 30 seconds |
| `unattended.stateDirectory` | `./data/unattended` | |
| `unattended.http.host`, `unattended.http.port` | `127.0.0.1`, `8786` | loopback only |

### Services

| Setting | Default | Meaning |
| --- | --- | --- |
| `adapters.<name>.kind` | `mock` | `mcp` uses the real server; `<name>` is `jira`, `llmMemory`, `llmSqlDb` or `bitbucket` |
| `adapters.jira.mcp.jql`, `filterId`, `maxResults` | none, none, `50` | which tickets are read |
| `adapters.llmMemory.mcp.recall` | on, `limit` 6, `budgetChars` 6000 | how much is recalled per ticket |
| `adapters.llmMemory.mcp.claims` | on, `ttlMinutes` 120 | claim on the worktree |
| `adapters.llmMemory.mcp.fallbackToMockOnError` | `true` | continue when the memory is unavailable |
| `adapters.bitbucket.mcp.runGitHooks` | `false` | run the git hooks of the target on commit and push |
| `adapters.llmSqlDb.mcp` | off | read-only diagnostics when a ticket asks for them |
| `mcpBridge.mode` | `fixture` | `external` starts the bridge |
| `mcpBridge.envPassthrough` | `[]` | variables the MCP servers need; the bridge gets no others |
| `mcpBridge.allowedActionsByServer` | `{}` | limit the actions per server |
| `mcpBridge.timeoutMs`, `mcpBridge.retries` | `30000`, `0` | retries apply to reads only |

`adapters.llmContext`, from earlier versions, is ignored with a notice.

### Logs, lock and redaction

| Setting | Default | Meaning |
| --- | --- | --- |
| `logging.file.enabled`, `logging.file.rootDir` | `false`, `./data/logs` | one folder per run; `monitor` reads them |
| `scheduling.lockFile` | `./data/run.lock` | one run at a time per lock file |
| `scheduling.profiles` | `triage`, `run-safe`, `execute-readonly` | profiles for `schedule-run`; all three are dry-run |
| `security.redaction` | on | emails and secrets, and with `redactUrls`, `redactPaths`, `redactPhones` and `redactTaxIds` also those |

## Other providers

Unattended operation was built and tested with `claude-code`. The other providers implement the same four phases. Their tests use stand-ins; none has been run live for this version. None reports its cost, so `maxUsdPerRun` has no effect with them.

| Provider | How it is reached | Notes |
| --- | --- | --- |
| `claude-code` | `claude -p` in the worktree | recommended |
| `codex-cli` | a command that reads and writes JSON | use the included wrapper, see below |
| `pi` | a local process | see [`config/harness.config.pi.example.json`](../config/harness.config.pi.example.json) |
| `openai`, `claude`, `openrouter` | HTTP API | key in the variable named by `apiKeyEnvVar` |
| `ollama`, `lmstudio` | HTTP on `127.0.0.1`, ports 11434 and 1234 | a running server and a model name |
| `mock` | none | fixed answers for tests |

For `codex-cli`, set `command` to `node` and `args` to `["./scripts/agent-runtime-codex-wrapper.mjs"]`. The wrapper runs with `--sandbox read-only` in every phase except a real implementation, which uses `workspace-write`. It reads `EXODIA_CODEX_COMMAND`, `EXODIA_CODEX_MODEL`, `EXODIA_CODEX_PROFILE`, `EXODIA_CODEX_SANDBOX`, `EXODIA_CODEX_TIMEOUT_MS`, `EXODIA_CODEX_KEEP_TEMP`, `EXODIA_CODEX_USE_OSS` and `EXODIA_CODEX_LOCAL_PROVIDER`. `EXODIA_CODEX_SANDBOX` can only force `read-only`.

The HTTP providers receive text and return text. They cannot open files in the worktree by themselves.

## Example files

| File | For |
| --- | --- |
| [`harness.config.example.json`](../config/harness.config.example.json) | mock data, no network; used by the npm scripts |
| [`harness.config.claude-code.example.json`](../config/harness.config.claude-code.example.json) | every `claude-code` setting, other services mocked |
| [`harness.config.mcp.example.json`](../config/harness.config.mcp.example.json) | MCP adapters |
| [`harness.config.real.example.json`](../config/harness.config.real.example.json) | the settings of real execution, with placeholders |
| [`harness.config.triage.codex-local.example.json`](../config/harness.config.triage.codex-local.example.json) | triage with a local model through `codex-cli` |
| [`harness.config.pi.example.json`](../config/harness.config.pi.example.json) | the `pi` provider |
| [`codex.mcp.reference.toml`](../config/codex.mcp.reference.toml) | server registry |
