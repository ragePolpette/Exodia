# Configuration

One JSON file holds the whole configuration. Pass it with `--config`; without it Exodia uses `config/harness.config.example.json`, which only touches mock data.

- [Where files go](#where-files-go)
- [A complete example](#a-complete-example)
- [Real execution](#real-execution)
- [MCP servers](#mcp-servers)
- [Jira and Bitbucket](#jira-and-bitbucket)
- [Credentials](#credentials)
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

A setting that Exodia does not know stops every command and is named with its full path. The names are checked, not every value.

A configuration never contains a password or a token. It contains names of environment variables, and the process that starts Exodia sets them.

## A complete example

For Claude Code, llm-memory, Jira and one Bitbucket repository. Copy it to `config/local/harness.local.json` and change `shop`, `SHOP`, the site, the workspace, the account id of the reviewer and `/path/to/worktree`. It starts in dry-run.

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
        "server": "atlassian",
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
        "server": "atlassian",
        "workspaceId": "your-workspace",
        "repoId": "shop",
        "workspaceRoot": "/path/to/worktree"
      }
    }
  },
  "mcpBridge": {
    "mode": "external",
    "command": "node",
    "args": ["./src/mcp/run-bridge.js", "--registry", "./config/codex.mcp.reference.toml"],
    "timeoutMs": 90000,
    "envPassthrough": ["ATLASSIAN_EMAIL", "ATLASSIAN_API_TOKEN"]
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
  "followUp": { "allowedReviewers": ["your-reviewer-account-id"] },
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
- `preflightCommands` are the tests that Exodia runs itself before it opens a pull request. Real execution refuses to start without any, unless you set `verification.allowNoChecks`.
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

Run `doctor` again. In real mode it also fails when the path allowlist, the command allowlist or the Bitbucket adapter is missing, or when the worktree is dirty. It fails when git does not know who commits, and when no check is configured. It runs the configured checks once on the worktree as it is, and warns when they do not pass there; this takes as long as your tests do. It also warns when a list of people is empty or contains something that is no account id, and when spending has no limit.

The option `--real-run` only turns dry-run off for one command. It does not replace the other two settings. `--dry-run` always wins over the file.

## MCP servers

Exodia finds the servers in a TOML registry. [`config/codex.mcp.reference.toml`](../config/codex.mcp.reference.toml) has the default addresses. If yours differ, copy it to `config/codex.mcp.local.toml` and change the path in `mcpBridge.args`.

| Adapter | Server | Address in the reference registry |
| --- | --- | --- |
| `jira` and `bitbucket` | Atlassian's own MCP server, version 2 | `https://mcp.atlassian.com/v2/mcp?tools=all` |
| `llmMemory` | [llm-memory](https://github.com/ragePolpette/llm-memory) | `http://127.0.0.1:8767/mcp` |
| `llmSqlDb`, optional | [llm-sql-db-mcp](https://github.com/ragePolpette/llm-sql-db-mcp) | `http://127.0.0.1:8784/mcp` |

`doctor` connects to each configured server and names the tools it does not find. It calls none of them.

**llm-memory.** The project named in `projectId` is created at the first use. Unless you configure it otherwise, llm-memory sends the text of memories to an embeddings provider, **also when no key is set**. `MEMORY_EMBEDDING=off` keeps everything local and uses full-text search only; so does an address on your machine in `MEMORY_EMBEDDING_BASE_URL`, with vector search. See [Your data](DATA.md#llm-memory-and-embeddings).

**llm-memory or llm-sql-db-mcp with a token.** Uncomment `bearer_token_env_var` in the registry, and list the same variable in `mcpBridge.envPassthrough`. The bridge does not see it otherwise, and `doctor` says so.

## Jira and Bitbucket

**Exodia has never run against the real Atlassian service.** It was tested with a stand-in server. The names of the tools come from Atlassian's documentation. Some argument names and the form of the Bitbucket answers are assumptions, because Atlassian does not publish them. If one is wrong, Exodia stops with a reason: `doctor` and the start of every run compare the tools the server lists with what Exodia sends, and an answer in an unknown form is an error, never an empty list. Run `doctor` before anything else.

Both adapters use one entry of the registry, `atlassian`. Exodia can call eleven tools of that server and no others. Merging, approving, declining, deleting and starting pipelines are not among them.

### Which repository

`workspaceId` and `repoId` are the two parts of `bitbucket.org/<workspaceId>/<repoId>`. The address `origin` pushes to must end with the same two parts and be on `bitbucket.org`. Otherwise Exodia does not push. If your remote has another host name, such as an alias in `~/.ssh/config`, list it in `adapters.bitbucket.mcp.allowedRemoteHosts`. The value `"local"` allows a folder of the same machine; the demo uses it.

Git signs in to Bitbucket by itself, with the SSH key or the credential helper of your user. The token below is only for the MCP server; git never receives it.

### Sign-in with an API token

This is the way to go for unattended use.

1. An administrator of your Atlassian organization allows sign-in with API tokens for the MCP server.
2. The Bitbucket workspace is linked to that organization, and the administrator enables the permission groups `read_jira`, `search_jira`, `write_jira`, `read_bitbucket` and `write_bitbucket`.
3. You create an API token with the scopes `read:jira`, `search:jira`, `write:jira`, `read:bitbucket` and `write:bitbucket`, each followed by `:agent-interface`.
4. You give the email address of the account and the token to Exodia, as described under [Credentials](#credentials).

Use an account of its own for Exodia if you can. Its rights are the most Exodia can do in Jira and Bitbucket.

The key of a service account works too. In your copy of the registry, replace the two `basic_…` lines with `bearer_token_env_var = "ATLASSIAN_SERVICE_ACCOUNT_KEY"`, and name that variable in `envPassthrough`. According to Atlassian's documentation such a key also needs the scopes `read:me` and `read:account`.

If `doctor` finds the Jira tools but not the Bitbucket ones, check the link and the permission groups first. The documentation says that a token is enough for Bitbucket. One user has reported that it was not; then try the browser.

### Sign-in with the browser

For the command line, without the dashboard. The registry has a commented entry that starts `mcp-remote`. Use it in place of the other one, and sign in once by hand with the command shown there.

- `mcp-remote` stores the sign-in in `~/.mcp-auth` and renews it. **Every program that runs as your user can read that folder: the agent, and the tests it has written.** Whoever reads it can act in Jira and Bitbucket with your account. A token leaves no such file.
- Exodia never opens a browser. It starts only `mcp-remote` 0.19.0 or newer, with the version written out, and refuses any other program that leads to Atlassian.
- An expired sign-in is reported as `MCP_SIGN_IN_REQUIRED`. See [Operations](OPERATIONS.md#sign-in-and-permission-problems).

### Reviews and builds

- Answers to a review comment go into its thread.
- Exodia reads Bitbucket Pipelines, and only for the current commit. When they cannot be read, the review goes on, and the ticket says that the state of the builds is unknown.
- The server has no tool for the results of another CI, such as Jenkins. They are reported as unknown and start no work. A review comment can ask for the fix.

### Coming from an older configuration

Exodia refuses to start with the settings of the servers it used before, and names what to change:

- set `server` to `atlassian` in both adapters, and name the site in `adapters.jira.mcp.cloudId`
- replace `repository`, `repositoryId` and `project` of the Bitbucket adapter with `workspaceId` and `repoId`
- move the entries of `mcpBridge.allowedActionsByServer` to one list named `atlassian`, and add the new ones: `config/harness.config.real.example.json` has the complete list
- write only the `repoId` in `execution.allowedRepositories`, without the workspace
- replace names of people with account ids, in `followUp.allowedReviewers` and `interaction.allowedResponders`

## Credentials

A credential takes this way:

1. **The dashboard** has an option for the email address and one for the token. Put the token into its vault and give the option a reference that starts with `vault://`: then only the reference is saved. When the dashboard starts Exodia it puts the values into the variables `ATLASSIAN_EMAIL` and `ATLASSIAN_API_TOKEN`. Exodia never resolves such a reference itself. If one arrives unresolved, the sign-in fails and the message says so.
2. **Without the dashboard**, set the two variables in the environment of the process that starts Exodia, from a secret manager or your shell. A scheduled task needs them too.
3. **Exodia** takes them out of its own environment at the start of every command. The agent, your tests, git and its hooks, and the other MCP servers do not inherit them. The agent, the tests and git do not get the other keys of Exodia either.
4. **The bridge** receives the variables listed in `mcpBridge.envPassthrough`. Both names must be there. The registry says which header they go into.

If your registry names other variables for the Atlassian server, Exodia treats those in the same way. The values are removed from logs, reports and error messages, also when a server repeats them. What this does not stop is described in the [threat model](THREAT_MODEL.md#5-agent-written-code-run-by-npm-test).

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
| `execution.allowedRepositories`, `execution.allowedBaseBranches` | `[]` | when not empty, anything else is refused before a ticket is touched. A repository is named by its `repoId` alone |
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
| `envPassthrough` | `[]` | additional variables for the agent, for example `HTTPS_PROXY`, or `DISABLE_TELEMETRY` and `DISABLE_ERROR_REPORTING`, which do not reach the CLI otherwise |

### Verification

| Setting | Default | Meaning |
| --- | --- | --- |
| `verification.allowedPathPrefixesByRepo` | `{}` | allowed folders and files per repository; `default` applies to the others; nothing is allowed without an entry |
| `verification.allowedCommandPrefixes` | `npm test`, `npm run lint`, `node --test` | commands the agent and the preflight may run |
| `verification.preflightCommands` | `[]` | checks Exodia runs: `label`, `command`, `args`, `cwd`, `timeoutMs`, `allowedExitCodes`, `enabled` |
| `verification.allowNoChecks` | `false` | `true` lets real execution work without any of these commands |
| `verification.preflightTimeoutMs` | `300000` | time limit of one command |
| `verification.preflightMaxBufferBytes` | `10485760` | output limit of one command |
| `verification.envPassthrough` | `[]` | additional variables for these commands; what signs git in is never passed on |
| `verification.diffGate.maxFiles` | `25` | largest number of changed files |
| `verification.diffGate.maxChangedLines` | `1000` | largest number of changed lines |
| `verification.allowDeletedTestFiles` | `false` | `true` publishes a change that deletes a test file; the pull request then says so first. Otherwise the ticket goes to a person |
| `verification.minConfidence` | `0.75` | below this, a ticket does not go on by itself |
| `verification.maxCommitMessageLength`, `verification.maxPullRequestTitleLength` | `120` | longer names are refused |
| `verification.secretScan.enabled` | `true` | look for passwords and keys in the lines a change adds; a finding stops the ticket and nothing is committed |
| `verification.secretScan.allowedValues` | `[]` | exact values that are harmless, such as the example keys in the documentation of a provider |
| `verification.sensitiveScan.enabled` | `false` | also scan whole files of the target for forbidden text |

The agent and these commands cannot sign in with git. A check that fetches a dependency from a private git repository fails: install it in the worktree beforehand.

The second scan, `sensitiveScan`, was written for this repository, so its defaults expect Exodia's own example files. To use it on another repository, set `includePaths` to your folders and `exampleFiles` to at least one file that exists there, for example `[{ "path": "package.json" }]`. `forbiddenLiteralPatterns` and `forbiddenRegexPatterns` add your own rules.

### Tickets and people

| Setting | Default | Meaning |
| --- | --- | --- |
| `targeting.rules` | placeholders | which project keys and words belong to which repository |
| `workflow.humanApprovalPolicy` | `skip` | `always`, or `on_low_confidence`, asks a person before any code is written |
| `workflow.commentOnStop` | `true` | when a ticket stops for good, write the reason on it, once for each reason; only in real execution. Tickets that are out of scope get no comment |
| `interaction.enabled` | `false` | ask questions in the ticket or in Slack |
| `interaction.allowedResponders` | `[]` | who may answer and approve: account ids or email addresses, in Slack user ids; empty means nobody |
| `interaction.destinations` | `["ticket"]` | `ticket`, `slack` or both |
| `interaction.maxQuestionsPerTicket` | `1` | |
| `interaction.transports.slack` | off | `server`, `postAction`, `collectRepliesAction` and `channel` of your Slack MCP server |
| `followUp.enabled` | `true` | answer review comments and failed builds |
| `followUp.allowedReviewers` | `interaction.allowedResponders` | whose comments start work: Atlassian account ids or uuids |
| `followUp.maxRoundsPerPullRequest` | `3` | 1 to 20, then a person is asked |

People are named by account id, without regard to case. A display name authorizes nobody in Jira or Bitbucket, because anybody can change theirs. In a Jira ticket the email address counts too, but Jira often hides it. For reviews only the account id or the uuid counts. `doctor` warns about entries of another kind. You see an account id in the address of the person's Jira profile.

An approval needs a command at the start of a comment: `/exodia approve` or `/exodia reject`. The bare words `approve` and `reject` also work as the first word; `ok` and `yes` do not. The command may be in bold or marked as code, and one mention may come before it. A quoted command does not count. A clarification can start with `/exodia answer`.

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
| `adapters.<name>.mcp.server` | from the example | name of the server in the registry; `atlassian` for `jira` and `bitbucket` |
| `adapters.jira.mcp.cloudId` | none, required | the site, for example `your-site.atlassian.net` |
| `adapters.jira.mcp.jql`, `filterId`, `maxResults` | none, none, `50` | which tickets are read |
| `adapters.bitbucket.mcp.workspaceId`, `repoId` | none, required | the repository; compared with `origin` before every push |
| `adapters.bitbucket.mcp.workspaceRoot` | none | the clone Exodia works in, absolute |
| `adapters.bitbucket.mcp.allowedRemoteHosts` | `[]` | hosts of `origin` other than `bitbucket.org`; `"local"` for a folder |
| `adapters.llmMemory.mcp.recall` | on, `limit` 6, `budgetChars` 6000 | how much is recalled per ticket |
| `adapters.llmMemory.mcp.claims` | on, `ttlMinutes` 120 | claim on the worktree |
| `adapters.llmMemory.mcp.fallbackToMockOnError` | `true` | continue when the memory is unavailable |
| `adapters.bitbucket.mcp.runGitHooks` | `false` | run the git hooks of the target on commit and push |
| `adapters.llmSqlDb.mcp` | off | read-only diagnostics when a ticket asks for them |
| `mcpBridge.mode` | `fixture` | `external` starts the bridge |
| `mcpBridge.envPassthrough` | `[]` | variables the MCP servers need; the bridge gets no others |
| `mcpBridge.allowedActionsByServer` | `{}` | limit the actions per server. `doctor` and every run say which action is missing for what they have to do |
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
