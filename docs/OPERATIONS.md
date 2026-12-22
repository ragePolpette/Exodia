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
- [All commands](#all-commands)

## Before the first run

```sh
node src/cli.js doctor --config ./config/local/harness.local.json
```

It checks Node.js, git, the Claude Code CLI and its sign-in, the worktree, the policies, and each MCP server. It makes no paid call. With `--probe` it makes one small one, to prove that the model answers. The exit code is 1 when a check fails.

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
5. Commits that were not yet published are pushed and get their pull request, without paying for the work again.

After a crash, unlike after an orderly stop, `serve` waits for the normal interval, so that a cycle that crashes does not repeat without a break.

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
- Variables listed in `mcpBridge.envPassthrough` must be set for that user. A scheduled task does not see those of your open terminal.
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
| Why did a ticket stop? | the `reason` of the ticket in the panel or in `/admin/items` |

## Problems

| Symptom | Likely reason |
| --- | --- |
| No new tickets are taken | look at the reason code of the cycle: often `max_open_pull_requests`, so review and merge, or `review_queue_not_clear` |
| `skipped`, `run_lock_held` | another run is active; a lock left by a dead process is recovered automatically |
| A ticket is never picked up | it is settled, waits for a person, or has used its attempts. Answering a question of Exodia reopens it; editing the ticket does not. See [below](#work-on-a-ticket-again) |
| Review comments are ignored | the author is not in `followUp.allowedReviewers`, written as Bitbucket shows the name |
| Comments are handled but not answered | `reply_to_pull_request_comment` is not enabled in llm-bitbucket-mcp |
| `blocked`, changed paths outside allowlist | the change needs a folder that `allowedPathPrefixesByRepo` does not contain |
| Tests pass by hand but fail in Exodia | they need a variable that is not passed on: `verification.envPassthrough` |
| The worktree is not clean | somebody worked in it. Commit or stash; Exodia does not touch changes that are not its own |
| `memory.degraded` | llm-memory was unreachable; the run went on without it |

### Work on a ticket again

There is no command for this. Switch Exodia off, delete the entry of the ticket from `data/memory.json`, `data/workflow-state.json` and `data/unattended/work-items.json` (next to your configuration file unless configured), and switch it on. Close its old pull request first.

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

`node src/cli.js --help` lists the options.
