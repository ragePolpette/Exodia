# Threat model

What can go wrong when a coding agent reads tickets written by other people and produces code while nobody watches; what stops it; how that is checked; and what is left.

Each control names an automated test in `tests/`. A test proves that the control works in the situation it sets up. It does not prove that there is no way around it. Most of these tests use a scripted agent that does the wrong thing on purpose, because a real model may simply decline.

## Summary

| Attacker | Goal | What stops it | What is left |
| --- | --- | --- | --- |
| [Author of a ticket](#1-the-author-of-a-ticket) | make the agent change or leak something | untrusted-data markers, path allowlist, gates, human review | a harmful change inside an allowed path must be caught by the reviewer |
| [A commenter on the pull request](#2-somebody-who-comments) | give Exodia work or approve it | named accounts only | a stolen account of a reviewer |
| [The agent itself](#3-the-agent) | publish or do more than asked | restricted tools, git done by Exodia, no push address or sign-in for git | allowlisted commands run code it wrote; **branch protection on the server is required** |
| [The target repository](#4-the-target-repository) | take over Exodia through files it contains | its settings, hooks and executables are not used | its tests run with your rights |
| [Code written by the agent, run by the tests](#5-agent-written-code-run-by-npm-test) | read files, use the network | reduced environment, limits on time and output | **no sandbox: this is the largest remaining risk** |
| [A web page or another local program](#6-another-program-or-web-page-on-the-machine) | control Exodia over HTTP | loopback, key, host check | a program of the same user can read the key |
| [Nobody: a crash, a loop, a bill](#7-accidents) | none | locks, recovery, limits | no daily spending limit |

Out of scope: an attacker who already controls your user account, a malicious MCP server or model provider, and vulnerabilities in the Claude Code CLI.

## 1. The author of a ticket

Anybody who can write a ticket can write instructions for the agent in it. Exodia assumes that sooner or later the agent will follow them.

| Control | Test |
| --- | --- |
| Ticket text reaches the agent only between markers that declare it untrusted | [`policy-bypass`](../tests/policy-bypass.test.js): "runtime prompts delimit ticket data as untrusted input" |
| Only allowlisted paths can be published; no allowlist means no change | [`policy-bypass`](../tests/policy-bypass.test.js): "path policy denies every change when the repository has no allowlist entry" |
| A rename or a file marked as binary does not hide a change | [`git-guards`](../tests/git-guards.test.js): "a rename out of a protected place is a change of that place", "a file declared binary is still counted, and the reviewer sees its content" |
| The ticket cannot raise the confidence or choose a repository that is not configured | [`policy-bypass`](../tests/policy-bypass.test.js): "agent analysis cannot raise confidence, upgrade feasibility or pick unknown repositories" |
| Passwords and keys in the lines a change adds stop the ticket before anything is committed | [`secret-scan`](../tests/secret-scan.test.js): "a key that the agent writes into the code is not published, and not repeated anywhere", "a round of changes is scanned as well" |
| Secrets with a known format are removed from the branch name, the commit and the pull request | [`git-guards`](../tests/git-guards.test.js): "a secret in the ticket or in the plan reaches neither the branch, the commit nor the pull request" |
| All of it together, with an agent that obeys the hostile ticket | [`demo`](../tests/demo.test.js): "the scripted demo goes from a ticket to a lesson used by the next ticket" |

**What is left**

- Markers reduce prompt injection. They do not prevent it.
- An agent that has been talked into a subtle, harmful change *inside* an allowed path passes the path check. The tests, the verifier call and, above all, the person who reviews the pull request must catch it. Do not merge without reading.
- The secret scan and the redaction of the pull request description find known formats, and values that look random behind a name such as "password". They do not find every secret: one that is split, encoded or looks like a word passes.
- The text of the ticket and the code the agent reads go to your model provider.
- The rules in the configuration can mark a ticket as low confidence. The analysis, which reads the code, can clear that doubt without a person, unless `workflow.humanApprovalPolicy` is `on_low_confidence` or `always`.

## 2. Somebody who comments

Comments can approve work, answer questions and ask for changes.

| Control | Test |
| --- | --- |
| Pull request comments count only from `followUp.allowedReviewers`; an empty list means nobody | [`unattended-units`](../tests/unattended-units.test.js): "reviewers default to the allowed responders, and nobody means nobody" |
| Answers and approvals count only from `interaction.allowedResponders` | [`interaction-flow`](../tests/interaction-flow.test.js): "responses from authors outside allowedResponders are ignored", "an empty allowedResponders list accepts nobody" |
| An approval needs an explicit command at the start of the comment | [`interaction-contracts`](../tests/interaction-contracts.test.js): "approval decisions require an anchored explicit command" |
| People are recognized by account id, never by the name they show. In Jira the email address counts too | [`interaction-contracts`](../tests/interaction-contracts.test.js): "responder authorization matches ids, a display name only outside tickets when nothing better is known, and denies by default" |
| Exodia's own comments are never taken for an answer | [`interaction-ticket`](../tests/interaction-ticket.test.js): "Exodia's own comments are never the answer, not even one that lost its marker" |
| `doctor` warns about names in the lists of people | [`doctor`](../tests/doctor.test.js): "the doctor warns about reviewers and approvers that are given by name" |
| An answer cannot move the ticket to a repository that is not configured | [`policy-bypass`](../tests/policy-bypass.test.js): "a clarification cannot redirect the ticket to an unconfigured repository" |
| A broken build on somebody else's commit starts no paid work | [`git-guards`](../tests/git-guards.test.js): "a failed build on a commit of somebody else starts no paid work" |

**What is left**

- An authorized reviewer whose account is stolen has the rights of a reviewer. The gates still apply to what they ask for.
- That the real Bitbucket server sends the account id of each author is an assumption. If it does not, no comment is accepted: Exodia does less, not more.
- In Slack, a display name counts when the server sends no user id. Name people by user id there, and use a Slack server that sends it.
- An earlier version compared the names people show in Bitbucket, which anybody can change. That is closed.

## 3. The agent

A model can be wrong, over-eager, or steered by what it reads. Exodia does not rely on its good behaviour or on its reports.

| Control | Test |
| --- | --- |
| Read-only tools in analysis, audit and verification | [`claude-code-agent-runtime`](../tests/claude-code-agent-runtime.test.js): "read-only phases run hardened, in the target worktree, with the prompt on stdin" |
| Write tools only in a real implementation, and only allowlisted commands | [`claude-code-agent-runtime`](../tests/claude-code-agent-runtime.test.js): "only a real implementation gets write tools, and Bash only for allowlisted prefixes" |
| If the CLI does not know a restriction, the call stops | [`claude-code-agent-runtime`](../tests/claude-code-agent-runtime.test.js): "an unsupported hardening flag stops the call instead of being dropped" |
| Its tools cannot read `.env`, `.npmrc`, `.git/config` or `*.pem`, nor edit those, `.git/` or `EXODIA.md` | [`unattended-units`](../tests/unattended-units.test.js): "the agent may neither read keys nor change git's own files" |
| Commits it makes are not published | [`git-guards`](../tests/git-guards.test.js): "commits made during the work are never published", "a follow-up round does not publish them either" |
| Exodia runs the configured checks itself, on the files as they will be committed | [`git-guards`](../tests/git-guards.test.js): "the checks see the files as the tests left them" |
| Without a configured check there is no real execution, unless the configuration says so | [`doctor`](../tests/doctor.test.js): "real execution without any check needs a setting that says so" |
| It cannot merge, approve, decline or delete anything in Bitbucket, whatever the server offers | [`atlassian-bridge`](../tests/atlassian-bridge.test.js): "tools that merge, approve, decline, commit, delete or start pipelines cannot be called" |
| It cannot grant itself more paid rounds | [`git-guards`](../tests/git-guards.test.js): "the model cannot raise the number of paid rounds" |
| Symbolic links and submodules that a change adds or alters are never published | [`change-review`](../tests/change-review.test.js): "a symbolic link that the agent adds is not published", "the commit and the push refuse links and submodules too" |
| A change that deletes a test file stops and goes to a person | [`test-cases`](../tests/test-cases.test.js): "a test file that the agent deletes stops the ticket for a person" |
| Test cases that are removed, renamed or skipped are named at the top of the pull request | [`test-cases`](../tests/test-cases.test.js): "a skipped test case does not stop the ticket, but stands at the top of the pull request" |
| An analysis that says "blocked" ends the work, whatever else it says | [`stop-reasons`](../tests/stop-reasons.test.js): "an analysis that says blocked ends the work before anything is planned or written" |
| The size of a change is limited | [`execution-lifecycle`](../tests/execution-lifecycle.test.js): "the diff gate blocks oversized changes and reports the diff stat" |

**What is left**

- The rules about unreadable files bind the agent's own tools, not the programs it starts. See section 5.
- The restrictions are enforced by the Claude Code CLI. Exodia checks that the flags exist, not that the CLI keeps its word.
- With `verification.allowNoChecks` Exodia runs no tests of its own. Without it, real execution refuses to start when `verification.preflightCommands` is empty.
- The agent can weaken a test inside an allowed path so that it passes, for example with a weaker assertion. Exodia names removed and skipped cases, as far as it recognizes them in the common languages; it does not judge what a test checks. Look at test changes when you review.
- Test files are recognized by their name and folder. A test in an unusual place can be deleted unnoticed.
- These restrictions are for the `claude-code` provider. The others have different ones or none; see [CONFIGURATION.md](CONFIGURATION.md#other-providers).

### Memory

What one ticket teaches is read by the agent on the next. A misleading note could steer later work.

| Control | Test |
| --- | --- |
| Recalled memories are marked as data and listed in the report and the pull request | [`memory-recall-flow`](../tests/memory-recall-flow.test.js): "recalled memory reaches analysis and audit only as delimited data and is reported" |
| What Exodia only observed is an expiring note, not a durable memory | [`semantic-memory-adapter`](../tests/semantic-memory-adapter.test.js): "what a machine observed is written as a note, never as a durable memory" |
| Lessons come only from merged pull requests | [`semantic-memory-adapter`](../tests/semantic-memory-adapter.test.js): "a merged pull request becomes a lesson with evidence and paths" |

A lesson contains text written by the agent. Merging the pull request vouches for the code; few people will read the lesson.

## 4. The target repository

Exodia starts programs in a folder whose content other people can change.

| Control | Test |
| --- | --- |
| Programs are looked up on `PATH`, never in the current folder | [`claude-code-agent-runtime`](../tests/claude-code-agent-runtime.test.js): "a planted executable in the target worktree is never started"; [`unattended-units`](../tests/unattended-units.test.js): "programs are found on PATH only, never in the current directory" |
| Agent instructions come from the base branch, not from a pull request branch | [`agent-prompt-context`](../tests/agent-prompt-context.test.js): "the target instructions are those of the base branch, or a file the operator keeps out of git" |
| Git hooks do not run unless you turn them on, and never get Exodia's keys | [`git-guards`](../tests/git-guards.test.js): "tests and git hooks of the target do not get the keys of Exodia" |
| Exodia refuses to work on its own repository | [`bridge-worktree-lifecycle`](../tests/bridge-worktree-lifecycle.test.js): "worktree git actions refuse to operate on the Exodia repository" |

Claude Code hooks, settings and MCP servers committed in the repository are switched off by `--restricted` and `--strict-mcp-config`.

**What is left:** whoever can push to the base branch can change the tests and `EXODIA.md`, and so decide what runs on your machine. That is the same trust you give when you run the tests of that repository yourself.

## 5. Agent-written code, run by `npm test`

An allowlist entry such as `npm test` looks harmless. It is permission to run code: the test command executes files the agent has just written, on your machine, as your user, before any person has seen them. This happens when the agent runs the tests and again when Exodia does.

| Control | Test |
| --- | --- |
| The tests Exodia runs get a short list of environment variables, without Exodia's keys | [`git-guards`](../tests/git-guards.test.js): "tests and git hooks of the target do not get the keys of Exodia" |
| The Atlassian credentials reach only the bridge: not the agent, the tests, git, its hooks or other servers | [`bridge-credentials`](../tests/bridge-credentials.test.js): "serve works with the two variables, and nothing but the bridge sees their values", "variables with other names, taken from the registry, are kept from everybody else too" |
| A server that repeats the credentials does not bring them into logs or reports | [`bridge-credentials`](../tests/bridge-credentials.test.js): "a refusal that repeats the credentials is reported without them" |
| The agent does not get the API key unless you choose `auth: "api-key"` | [`claude-code-agent-runtime`](../tests/claude-code-agent-runtime.test.js): "the API key is forwarded only when auth is api-key" |
| Files the tests create outside the allowlist are not committed | [`git-guards`](../tests/git-guards.test.js): "what the tests write or stage is not committed, and does not stop the next ticket" |
| Commands are stopped after a time limit | [`execution-lifecycle`](../tests/execution-lifecycle.test.js): "preflight commands are killed after their timeout" |
| Processes left running by the agent are ended with its call | [`unattended-recovery`](../tests/unattended-recovery.test.js): "what the agent left running ends with its call, also in a session of its own" (Linux only) |

**What is left**

There is no sandbox. Such code can:

- read any file your user can read, including SSH keys and the sign-in of the Claude Code CLI
- read the Atlassian sign-in in `~/.mcp-auth`, if you signed in with the browser, and act in Jira and Bitbucket with your account. A token from the vault leaves no such file
- use the network, and so send those files away
- on Linux, read the initial environment of other processes of the same user through `/proc`, including Exodia's admin key and the Atlassian token it was started with. Removing a variable, as Exodia does, does not change what `/proc` shows
- change files outside the worktree

If tickets can be written by people you do not trust with a shell on your machine, take at least one of these measures:

- run Exodia under a user account that owns nothing else
- run it in a container or a virtual machine with only the worktree inside, and limit its network to the services it needs
- set `agentRuntime.providers["claude-code"].allowCommands` to `false`, leave `preflightCommands` empty and set `verification.allowNoChecks`, so that nothing the agent writes is executed locally, and let your CI run the tests

### Pushing past Exodia

The agent and the checks start with an environment in which git has no address to push to, no credential helper, no SSH agent and nobody to ask for a password. This needs git 2.31 or newer; `doctor` and real execution refuse older ones. Nothing is written to a git configuration file for this, so nothing is left behind if Exodia is killed. Exodia also compares the branches and tags of the remote, and the git settings of the worktree, before and after.

| Control | Test |
| --- | --- |
| `git push` of the agent or of a check fails, to `origin` and to the address of the repository | [`publish-guard`](../tests/publish-guard.test.js): "a test written by the agent cannot push to main", "a test cannot push to the address of the repository either, or through a push address of its own" |
| They get no way to sign in, also when `envPassthrough` names one | [`publish-guard`](../tests/publish-guard.test.js): "the agent and the checks get no way to sign in, and Exodia's own git keeps it" |
| A push that happens all the same stops the ticket, nothing is published, and a person learns which branch | [`publish-guard`](../tests/publish-guard.test.js): "what a test pushes all the same stops the ticket, and a person learns which ref", "a base branch moved back is noticed too, also when the agent then gives up" |
| A push of a colleague at the same time is not taken for one | [`publish-guard`](../tests/publish-guard.test.js): "what a colleague pushes during the work is no incident" |
| Git settings of the worktree changed by the agent or a check are put back before Exodia's own git reads them, and stop the ticket | [`git-settings-guard`](../tests/git-settings-guard.test.js): "core.sshcommand changed by the agent does not reach Exodia's own git" and the same for the address, `insteadOf`, the credential helper and filters |
| All this also after a kill | [`publish-guard`](../tests/publish-guard.test.js): "what a killed run left behind is put right by the next one, and the ticket goes to a person" |

**What is left.** All of this stops accidents and an agent that tries the obvious. It does not stop a program that is determined to and runs with the rights of your user. Such a program can:

- undo the settings in its environment, read an SSH key or a stored password from your home directory, and push with it. Exodia notices the push when the commit is in the worktree's own object database. It notices it **afterwards**: what is public is public
- push from another clone, or call the interface of Bitbucket itself. Exodia does not notice that
- put a commit that is public already on another branch, or delete a branch. Exodia cannot tell this from what a colleague does. The one exception is the commit under review in a pull request
- change the git settings of your user (`~/.gitconfig`), programs on your `PATH`, or Exodia itself

Therefore **branch protection on the server is required**, not optional: nobody but people may write to the base branch, and the account whose sign-in git finds on this machine may not either. Test it with a push that must be refused.

## 6. Another program or web page on the machine

`serve` listens on HTTP so that the dashboard can control it.

| Control | Test |
| --- | --- |
| It binds to loopback only; another address is a configuration error | [`unattended-units`](../tests/unattended-units.test.js): "the admin interface binds to loopback only" |
| Everything except `/health` needs the key; without a configured key the interface is off | [`admin-server`](../tests/admin-server.test.js): "health is public, everything under /admin needs the key", "without a configured key the admin interface is off" |
| Requests with a foreign host name are refused, which stops DNS rebinding | [`admin-server`](../tests/admin-server.test.js): "a foreign Host header is refused, also on /health" |
| Answers and events are redacted | [`unattended-units`](../tests/unattended-units.test.js): "published items are redacted and carry only safe links", "events carry known fields only" |

**What is left:** a program running as the same user can read the key, as described above. With it, it can pause, start a cycle or shut down. It cannot change the configuration or approve anything over HTTP. State files and logs are plain text on disk and hold ticket summaries.

## 7. Accidents

| Accident | Control | Test |
| --- | --- | --- |
| Two runs at once | lock file, and a claim on the worktree in llm-memory | [`run-lock`](../tests/run-lock.test.js): "a live or freshly unreadable lock stays where it is" |
| A kill or a power cut | recovery at the next start | [`serve-process`](../tests/serve-process.test.js): "after a hard kill the next start recovers the lock, the claim and the worktree" |
| Your own work is in the worktree | changes Exodia did not mark as its own are left alone; unpushed commits are kept | [`interrupted-run`](../tests/interrupted-run.test.js): "changes in a worktree without Exodia's marker are never touched"; [`git-guards`](../tests/git-guards.test.js): "commits of a person in the worktree are kept" |
| A write is repeated after a timeout | only reads are retried; a pull request without an answer is looked up first | [`mcp-client-policy`](../tests/mcp-client-policy.test.js): "external MCP client retries read-only actions only"; [`atlassian-cycle`](../tests/atlassian-cycle.test.js): "a pull request whose creation got no answer is looked up with a second request" |
| The work goes to the wrong repository | the address `origin` pushes to must be the configured repository | [`atlassian-bridge`](../tests/atlassian-bridge.test.js): "an existing pull request is found on a later page, and only in the configured repository"; [`bridge-worktree-lifecycle`](../tests/bridge-worktree-lifecycle.test.js): "pushBranch refuses a remote that is not the configured repository, and a server that cannot open the pull request" |
| A failed sign-in or a server that is down | checked before the first paid call; lost paid work is limited | [`atlassian-cycle`](../tests/atlassian-cycle.test.js): "an account without access to Bitbucket is found out before anything is paid for", "paid work that is lost with the server is not paid for in every cycle" |
| Finished work without a pull request | kept and published later, for free | [`atlassian-cycle`](../tests/atlassian-cycle.test.js): "a pull request that could not be opened is opened later, without paying or pushing again"; [`unattended-refused-pushes`](../tests/unattended-refused-pushes.test.js): "no new ticket is paid for while nothing can be pushed, also after a person was told" |
| A pull request of somebody else with the same branch name | taken over only if it holds the commit Exodia made | [`unattended-publishing`](../tests/unattended-publishing.test.js): "the pull request of another branch with the same name is not taken over" |
| A ticket that kills the process each time | a kill during paid work counts as an attempt | [`unattended-once-paid`](../tests/unattended-once-paid.test.js): "a ticket that kills the process each time is given up" |
| A ticket that costs money again and again | budget per cycle, attempts per ticket | [`unattended-limits`](../tests/unattended-limits.test.js): "a ticket that exceeds the run budget waits, lets others go first and is given up in the end" |
| A diagnostic write reaches production | refused unless the server declares the target as non-production | [`bridge-http-transport`](../tests/bridge-http-transport.test.js): "run recording writes only to a target the server declares as non-production" |

**What is left**

- The budget covers one cycle, not a day. With an interval of 15 minutes there can be 96 cycles in a day. The number of open pull requests and the attempts per ticket also limit spending, but there is no daily limit. Set one with your provider if you need it.
- Costs come from the CLI. An interrupted call reports none, so Exodia counts it at its cap. If neither `maxBudgetUsd` nor `maxUsdPerRun` is set there is no cap, and such a call counts as zero.
- If you edit the worktree while Exodia works in it, your changes and Exodia's cannot be told apart.

## Assumptions

- The MCP servers are yours or trusted. Exodia checks the shape of their answers, not their honesty.
- The browser sign-in to Atlassian runs `mcp-remote`, a program of a third party. Exodia starts it only with a fixed version. The sign-in with a token does not use it.
- The host, your user account and the model provider are trusted.

To report a vulnerability, see [SECURITY.md](../SECURITY.md).
