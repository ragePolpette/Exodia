# Operations

How to run Exodia day to day. All commands run in the root of this repository. The examples use `config/local/harness.local.json`; see [CONFIGURATION.md](CONFIGURATION.md) for how to write it.

- [Before the first run](#before-the-first-run)
- [One cycle](#one-cycle)
- [Running continuously](#running-continuously)
- [From the dashboard](#from-the-dashboard)
- [Pause, stop, kill](#pause-stop-kill)
- [Recovery](#recovery)
- [Windows Task Scheduler](#windows-task-scheduler)
- [cron](#cron)
- [What to look at](#what-to-look-at)
- [Problems](#problems)
- [Sign-in and permission problems](#sign-in-and-permission-problems)
- [All commands](#all-commands)

## Before the first run

```sh
node src/cli.js doctor --config ./config/local/harness.local.json
```

It checks Node.js, git, the Claude Code CLI and its sign-in, the worktree, the policies, and each MCP server. It also compares the Jira and Bitbucket tools your account sees with the ones Exodia calls. It makes no paid call. With `--probe` it makes one small one, to prove that the model answers. The exit code is 1 when a check fails.

## One cycle

```sh
node src/cli.js cycle --config ./config/local/harness.local.json
```

A cycle follows the open pull requests, then takes new tickets if there is room, and ends. Use it for a first try and for schedulers.

| Exit code | Meaning |
| --- | --- |
| 0 | completed, or nothing done because Exodia is paused |
| 1 | the cycle failed, or was skipped because another run holds the lock |
| 130 | stopped with Ctrl+C |

`--json` prints the result as JSON. `--dry-run` plans without writing, whatever the file says; the analysis and the audit are still paid calls.

## Running continuously

```sh
node src/cli.js serve --config ./config/local/harness.local.json
```

`serve` repeats the cycle every `unattended.intervalMinutes`, counted from start to start. A cycle that takes longer than the interval is followed by a pause of at least one minute.

Standard output has one JSON event per line, without ticket text:

```text
{"ts":"…","level":"INFO","event":"exodia.pr.opened","runId":"…","ticketKey":"SHOP-1","status":"pr_opened","pullRequestUrl":"…"}
```

### Admin interface

`serve` listens on `http://127.0.0.1:8786`. `/health` is open. Everything else needs the key in the environment variable `EXODIA_ADMIN_TOKEN`; if it is not set, the admin interface is off. The dashboard sets the key by itself.

| Request | Effect |
| --- | --- |
| `GET /health` | version, state, dry-run or not |
| `GET /admin/status` | state, last and next cycle, queue, spending, memory use |
| `GET /admin/items` | one entry per ticket |
| `GET /admin/runs?limit=20` | latest cycles, at most 100 |
| `POST /admin/pause`, `POST /admin/resume` | see below |
| `POST /admin/cycle` | start a cycle now |
| `POST /admin/shutdown` | orderly stop |

Actions answer 202, or 409 when they do not fit the current state.

```sh
curl -H "Authorization: Bearer $EXODIA_ADMIN_TOKEN" http://127.0.0.1:8786/admin/status
```

The states are `idle`, `running`, `paused` and `stopping`. A pause requested during a cycle shows as state `paused` only when that cycle has ended; the field `paused` in `/health` and `/admin/status` is `true` at once.

## From the dashboard

[mcp-dashboard](https://github.com/ragePolpette/mcp-dashboard#exodia) has an `exodia` service. It expects this repository next to its own, in a folder named `Exodia`, and starts `serve` with `config/local/harness.local.json`. The panel is under *Dettagli > Exodia*.

| Button | Effect |
| --- | --- |
| **Accendi** | starts `serve` |
| **Esegui ciclo** | starts a cycle now |
| **Pausa** / **Riprendi** | stops and restarts new cycles; the process stays on |
| **Spegni Exodia** | orderly stop, and the process ends |

Off means off: Exodia starts again only when a person switches it on, also after a restart of the dashboard. The dashboard waits 30 seconds for the orderly stop and then kills the process.

Whether Exodia writes or only plans is decided in its configuration file, not in the dashboard. The panel shows which one it is.

On Windows, closing the window of `start-dashboard.ps1` ends the services at once. Switch Exodia off first.

## Pause, stop, kill

| You want | Do | What happens |
| --- | --- | --- |
| No new work, but keep it on | pause | a running cycle ends normally, the next one does not start |
| It off now | **Spegni**, Ctrl+C or SIGTERM | the agent and its processes end, the worktree is reset, the claim and the lock are released; a push or a pull request already being created is finished |
| It off this instant | a second Ctrl+C | leaves at once; the next start recovers |

A ticket interrupted by an orderly stop does not lose an attempt. Its code is thrown away, and the next start works on it again at once. What the interrupted calls cost is not reported by the CLI and is counted at the limit of the call.

If the orderly stop takes longer than `unattended.shutdownTimeoutMs`, Exodia ends anyway with exit code 1.

The pause is a file, `paused`, in `unattended.stateDirectory`. It survives restarts, `cycle` respects it too, and you can create or delete it by hand when nothing else works.

## Recovery

After a kill, a crash or a power cut, the next run in real mode tidies up by itself (a dry run leaves the worktree as it is):

1. The lock is taken over if the process that held it no longer exists.
2. Agent processes left running are ended.
3. The claim on the worktree is released.
4. Half-done changes are moved to `git stash`, under the message `exodia: interrupted work on …`. This is done only if Exodia had recorded that it was working there.
5. Commits that were not yet published are pushed and get their pull request, without paying for the work again. See [below](#finished-work-without-a-pull-request).

After a crash, unlike after an orderly stop, `serve` waits for the normal interval, so that a cycle that crashes does not repeat without a break. A kill during paid work costs the ticket an attempt. After `unattended.maxAttemptsPerTicket` of them the ticket goes to a person.

Look at what was set aside with `git stash list` in the worktree. If a person had left commits there that were on no remote branch, Exodia keeps them:

```sh
git for-each-ref refs/exodia/backup/
```

## Windows Task Scheduler

Not yet tried on a real Windows machine. Use `cycle` when you do not want a process that is always on. The lock keeps two cycles from overlapping. Do not schedule `cycle` while `serve` is running with the same configuration: one of the two would be skipped.

Create a task in PowerShell, with the path of this repository in `$repo`:

```powershell
$repo = "C:\path\to\Exodia"
$node = (Get-Command node).Source
$action = New-ScheduledTaskAction -Execute $node -WorkingDirectory $repo `
  -Argument "src\cli.js cycle --config config\local\harness.local.json"
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date) `
  -RepetitionInterval (New-TimeSpan -Minutes 30)
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew `
  -ExecutionTimeLimit (New-TimeSpan -Hours 2)
Register-ScheduledTask -TaskName "Exodia cycle" -Action $action -Trigger $trigger -Settings $settings
```

- The working directory matters: the bridge is found from there.
- Run the task as the user who signed in to Claude Code.
- Variables listed in `mcpBridge.envPassthrough`, such as `ATLASSIAN_EMAIL` and `ATLASSIAN_API_TOKEN`, must be set for that user. A scheduled task does not see those of your open terminal.
- When Task Scheduler ends a task it kills it. The next cycle [recovers](#recovery).

To stop for a while, disable the task, or create the `paused` file.

`scripts/run-exodia.ps1` is something else: it runs a `schedule-run` profile, not a cycle.

## cron

```text
*/30 * * * * cd /path/to/Exodia && /usr/bin/node src/cli.js cycle --config ./config/local/harness.local.json >> /path/to/exodia-cron.log 2>&1
```

cron has a short `PATH`: `claude`, `git` and `npm` must be on it.

## What to look at

| Question | Where |
| --- | --- |
| What is waiting for me? | the panel (*Serve una persona*), or `needs_human` in `/admin/items` |
| Which questions are open? | `node src/cli.js questions --config ./config/local/harness.local.json` |
| What happened lately? | `node src/cli.js monitor --config ./config/local/harness.local.json --limit 20`, with file logging on |
| What did it cost? | the panel, `/admin/status`, or the final report of a run |
| Why did a ticket stop? | the comment on the ticket; also the `reason` of the ticket in the panel or in `/admin/items` |

## Problems

| Symptom | Likely reason |
| --- | --- |
| No new tickets are taken | look at the reason code of the cycle: often `max_open_pull_requests`, so review and merge, or `review_queue_not_clear`; [the others](ARCHITECTURE.md#one-cycle) |
| The cycle failed with a code that starts with `MCP_` | see [below](#sign-in-and-permission-problems) |
| `skipped`, `run_lock_held` | another run is active; a lock left by a dead process is recovered automatically |
| A ticket is never picked up | it is settled, waits for a person, or has used its attempts. Answering a question of Exodia reopens it; editing the ticket does not. See [below](#work-on-a-ticket-again) |
| Review comments are ignored | the account id of the author is not in `followUp.allowedReviewers`. Names do not count |
| Comments are handled but not answered | the server does not offer `addBitbucketRepoPullRequestComment`, or refuses it; `doctor` says which |
| "the state of the builds is unknown" | the pipeline tools are missing or refused, or the answer has a form Exodia does not know |
| A failed build starts no work | it is not a Bitbucket Pipeline, or somebody else made the commit. Ask for the fix in a comment |
| `EXECUTION_POLICY_MISMATCH`, or `doctor` reports `allowedRepositories` | the list does not contain the `repoId`, written without the workspace |
| `MCP_ACTION_NOT_ALLOWED` | `mcpBridge.allowedActionsByServer` lacks an action this run needs; the message names it |
| The push is refused before it starts | `origin` does not lead to `workspaceId`/`repoId`, or its host is not in `allowedRemoteHosts` |
| `needs_human`, `PUSHED_DURING_WORK` | the agent or a check pushed the branch or tag that the reason names, past Exodia. Look at it on the server and undo it there. Then make sure that the base branch is protected |
| `needs_human`, `GIT_SETTINGS_CHANGED` | the agent or a check changed the git settings of the worktree that the reason names, or you did while Exodia worked. They are back as they were. What was there is kept next to the file, with the ending `.exodia-replaced` |
| `blocked`, changed paths outside allowlist | the change needs a folder that `allowedPathPrefixesByRepo` does not contain |
| `blocked`, symbolic links and submodules are never published | the change adds or alters one. Make that change yourself |
| `doctor` warns that the checks do not pass without any change | run the command in the worktree. Often its dependencies are not installed, or a test fails on the base branch: Exodia would stop every ticket there |
| `blocked`, secret scan failed | the reason names the file and the line. If the value is harmless, such as an example key, put it into `verification.secretScan.allowedValues` |
| `needs_human`, the change deletes tests | decide whether the tests may go. Delete them yourself, or set `verification.allowDeletedTestFiles` |
| A ticket stopped and has no comment that says why | `workflow.commentOnStop` is off, the run was a dry run, or Jira refused the comment: the log says so. A refused comment is tried again by the next cycles |
| Tests pass by hand but fail in Exodia | they need a variable that is not passed on: `verification.envPassthrough` |
| The worktree is not clean | somebody worked in it. Commit or stash; Exodia does not touch changes that are not its own |
| `memory.degraded` | llm-memory was unreachable; the run went on without it |

### Sign-in and permission problems

Exodia checks the Atlassian server at the start of every run, and tries to read the pull requests before the first paid call. If that fails, the cycle ends with a code, no ticket is touched, and the next cycle tries again.

| Code | Meaning | What to do |
| --- | --- | --- |
| `MCP_SIGN_IN_REQUIRED` | the email address or the token is missing, wrong or expired, or the browser sign-in has ended | set a new token in the dashboard and restart Exodia; or sign in once more in a terminal, with the command in the message |
| `MCP_PERMISSION_DENIED` | signed in, but the account may not use a tool | the message names the permission group and the scope. The scopes of a token cannot be added later: create a new one |
| `MCP_SERVER_UNAVAILABLE` | the server does not answer | wait |
| `MCP_CONTRACT_MISMATCH` | the server lacks a tool Exodia needs, or a tool has other arguments | run `doctor`. If the address in the registry is right, Atlassian has changed something and Exodia needs an update |

Whether the account may *write* shows only when it writes. Try one ticket under supervision first.

If the server fails in the middle of a ticket, the ticket becomes `deferred_unavailable` and is tried again later. Nothing is counted against it unless paid work was lost. After `unattended.maxAttemptsPerTicket` such losses it goes to a person.

### Finished work without a pull request

The commit is made, but the push or the pull request fails. Exodia keeps the work and tries again in every cycle, without a model call. After `unattended.maxAttemptsPerTicket` attempts, or at once when the push itself is refused, the ticket goes to a person, with the name of the branch in its `reason`. Exodia goes on trying. The same holds for a round of changes on an open pull request whose push fails.

New tickets wait, with the reason code `pull_requests_not_opened`, as long as they would end the same way. A single refusal may be the fault of one ticket, such as a commit message the remote does not accept, so new tickets wait from the second one on. A server that is down or a missing permission stops them at once.

What you can do:

- Remove the reason. The next cycle, `run` or `execute` publishes the work without a model call.
- Open the pull request yourself. The next cycle takes it over, also if you have merged it by then.
- Drop the work. Open its pull request and decline it, or switch Exodia off and delete the entry of the ticket from `data/unattended/publications.json`.

### Work on a ticket again

There is no command for this. Switch Exodia off, delete the entry of the ticket from `data/memory.json`, `data/workflow-state.json`, `data/unattended/work-items.json` and `data/unattended/publications.json` (next to your configuration file unless configured), and switch it on. Close its old pull request first. If the entry in `publications.json` stays and its work was never published, Exodia publishes that work instead of starting again.

## All commands

| Command | Purpose |
| --- | --- |
| `doctor` | check the setup |
| `cycle` | one unattended cycle |
| `serve` | repeated cycles with the admin interface |
| `triage` | assess tickets, no execution |
| `run`, `execute` | assess and execute all tickets found, without the queue rules of `cycle` |
| `questions` | open questions to people |
| `monitor` | summary of recent runs |
| `schedule-run` | a profile from `scheduling.profiles` |
| `audit`, `review` | hygiene and publish checks of this repository |

`node src/cli.js --help` lists the options, and `--version` shows the version.

| Exit code | Meaning |
| --- | --- |
| 0 | done; also when a ticket stopped or when Exodia is paused |
| 1 | the command failed; `doctor`, `audit` or `review` found a problem; `monitor` found failed runs; `cycle` was skipped |
| 2 | a mistake on the command line; nothing was started |
| 130 | stopped by a signal |
