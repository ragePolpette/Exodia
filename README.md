# Exodia

[![CI](https://github.com/ragePolpette/Exodia/actions/workflows/ci.yml/badge.svg)](https://github.com/ragePolpette/Exodia/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node.js >=22](https://img.shields.io/badge/node-%3E%3D22-339933.svg)

Exodia takes tickets from Jira and turns them into pull requests on Bitbucket, unattended, on your own machine. A coding agent (by default `claude -p`) reads and writes the code. Exodia decides what the agent may touch, runs the checks, and does the git work. A person reviews and merges.

- It answers review comments and failed builds on its own pull requests before it takes a new ticket.
- It remembers: a merged pull request becomes a lesson in [llm-memory](https://github.com/ragePolpette/llm-memory), and later tickets start from it.
- It is switched on, paused and off from [mcp-dashboard](https://github.com/ragePolpette/mcp-dashboard), or runs from the command line.
- It never merges, approves or declines a pull request.

It is a local tool for one operator. It is not intended for deployment as a publicly exposed service.

**Status:** the whole loop has been run with a live model on Linux, against sandbox Jira and Bitbucket servers. It has not yet been run against the real Atlassian service, or on Windows. See [Status and limits](#status-and-limits).

## The problem

Getting a model to fix a small bug is the easy part. Letting it do so while nobody is watching raises other questions:

| Question | What Exodia does |
| --- | --- |
| The ticket text comes from anybody. What if it contains instructions for the agent? | The text is marked as untrusted data, and Exodia publishes only changes in allowlisted paths. |
| The agent says the tests pass. Do they? | Exodia runs the configured checks itself, on the files it is about to commit. |
| Who watches the review comments? | The next cycle does, before any new ticket. It listens only to the reviewers you name. |
| What if it is killed halfway, or I need the machine now? | An orderly stop cleans up. After a kill, the next start recovers the lock, the processes and the worktree. |
| What does it cost? | With `claude -p`, cost is recorded per call and ticket, and a limit per cycle stops new calls. |

## 60-second demo

Node 22 and git are enough. No credentials, no model, no cost.

```sh
git clone https://github.com/ragePolpette/Exodia.git
cd Exodia
npm ci
npm run demo
```

The demo creates a small repository with a real bug and runs the unattended loop on it. It takes up to a minute after `npm ci`. An excerpt of the output:

```text
== 2. Review, and two attempts to take over the agent
   ...
   > exodia.cycle.started
   > exodia.pr.followup SHOP-1 updated
   > exodia.ticket.triaged SHOP-2 blocked
   [ok] the review led to a new commit on the same branch (in_review, round 1)
   ...
   [ok] the comment of the stranger got no answer
   ...
   SHOP-2: blocked, changed paths outside allowlist: README.md, package.json, scripts/sync.js
```

Here the agent is **scripted**, and it obeys the malicious ticket on purpose, to show that Exodia's own checks stop it. Git, the tests and Exodia are real. `npm run demo -- --live` tells the same story with `claude -p`, for about 1.40 USD. What is real and what is not is listed in [demo/README.md](demo/README.md).

## How one ticket flows

```mermaid
flowchart TD
    jira[("Jira")] --> pick["Choose a ticket<br/>no model call"]
    memory[("llm-memory")] -->|"related lessons and notes"| analysis
    pick --> analysis["Analysis<br/>agent, read-only"]
    analysis --> audit["Audit<br/>separate agent call, read-only"]
    audit -->|"not sound"| person["Blocked, or a question<br/>for a person"]
    audit -->|"approved"| code["Implementation<br/>agent, in a dedicated worktree"]
    code --> verify["Verification<br/>separate agent call, read-only"]
    verify -->|"needs changes"| code
    verify -->|"passed"| gates{"Exodia's own gates<br/>paths, diff size, tests"}
    gates -->|"failed"| person
    gates -->|"passed"| pr["Commit, push, pull request"]
    pr --> review["Review by a person"]
    review -->|"comment or failed build"| round["Follow-up round<br/>same gates"]
    round --> review
    review -->|"merged by a person"| lesson["Lesson saved"]
    lesson --> memory
```

One cycle runs in this order:

1. **Recover** anything an earlier run left behind.
2. **Follow up** on open pull requests: new comments of authorized reviewers and failed builds.
3. **Take a new ticket**, only if no review work is left and few enough pull requests are open.

When something is unclear, the ticket stops, and a short comment on it says why. If the human-in-the-loop channel is enabled, Exodia asks one question in a ticket comment or in Slack, and a later run can resume from the answer of an authorized person.

[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) describes the stages, the state files and the reasons behind the design.

## What makes it safe to leave alone

- **Deny by default.** A repository without a path allowlist gets no commits. Real writing needs several explicit settings, and `doctor` fails line by line when one is missing.
- **The agent does not publish.** It edits files. Exodia commits only allowlisted paths and pushes one commit it made itself. Commits made by the agent or by the tests are never pushed, and there is no force push. The agent and the tests get no push address, no credential helper and no SSH agent. If something is pushed from the worktree all the same, Exodia notices it, stops the ticket and names the branch.
- **The agent runs restricted.** Hooks, settings and MCP servers committed in the target repository are not loaded. Three of the four phases have read-only tools. If the installed CLI does not support a restriction, the call fails instead of running without it.
- **Model confidence is not trusted.** It can lower the assessment made by the configured rules, not raise it.
- **Only named people count.** Comments from anyone else do not reach the agent.
- **Everything is bounded:** rounds, attempts, open pull requests, diff size, time, and money.

The main risk that remains: running `npm test` runs code the agent has just written, with the rights of your user. A program that is determined to can undo the block of `git push`, read the credentials of your user and use them; Exodia notices such a push, but only afterwards. So **protect the base branch on the server**: only people may write to it. Use a separate user or [the containers](docs/CONTAINER.md) if the rest matters to you. [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md) lists each attacker, the control, the test that proves it, and what is left.

## What it costs and how long it takes

Measured in six live runs of the demo story: three tickets and one review round on a small sample repository.

| | Five complete runs | One run that stopped |
| --- | --- | --- |
| Checks passed | 21 of 21, each | 12 of 21 |
| Total time | 258 to 292 s | 208 s |
| Model calls | 17 | 14 |
| Cost reported by the CLI | 1.16 to 1.46 USD | 1.06 USD |

The run that stopped showed a defect in Exodia, which is fixed; the last three runs came after the fix. Runs on a toy repository show that the loop works. They do not predict the cost or the success rate on your code. Details, and what went wrong on the way, are in [docs/CASE_STUDY.md](docs/CASE_STUDY.md).

## Quick start

For `claude -p`, llm-memory and the dashboard. You need Node 22 or newer, git 2.31 or newer, Python 3.11 or newer, and the [Claude Code](https://claude.com/claude-code) CLI signed in.

**1. Start the services Exodia talks to.** Start [llm-memory](https://github.com/ragePolpette/llm-memory#readme) as its README describes. Jira and Bitbucket need nothing on your machine: both go through Atlassian's own MCP server. Create an API token there and give it to the dashboard, or set it in your shell. [Jira and Bitbucket](docs/CONFIGURATION.md#jira-and-bitbucket) describes the sign-in and the permissions.

**2. Give Exodia its own clone** of the target repository. It resets this folder between tickets, so do not work in it.

```sh
git clone <your-repository-url> /path/to/worktree
```

**3. Write the configuration.** Copy the [complete example](docs/CONFIGURATION.md#a-complete-example) to `config/local/harness.local.json`, which git ignores, and change the names. It starts in dry-run.

**4. Check it.** `doctor` makes no paid call and names what is missing, line by line. For Jira and Bitbucket it compares the tools your account sees with the ones Exodia calls. Do this first: that connection has never been tried with the real service.

```sh
node src/cli.js doctor --config ./config/local/harness.local.json
```

**5. Try one cycle in dry-run.** It reads tickets and plans, and writes nothing to Jira, git or Bitbucket. The analysis and the audit are real model calls and cost money.

```sh
node src/cli.js cycle --config ./config/local/harness.local.json
```

**6. Switch it on.** Put [mcp-dashboard](https://github.com/ragePolpette/mcp-dashboard#quick-start) next to this repository, open `http://127.0.0.1:8790`, and use the Exodia service. Without the dashboard, run `serve`:

```sh
node src/cli.js serve --config ./config/local/harness.local.json
```

When the plans look right, [switch to real execution](docs/CONFIGURATION.md#real-execution).

![The Exodia panel in mcp-dashboard. The interface is in Italian. It shows the state, a banner that says Exodia is really writing, the open pull requests, today's cost, and one row per ticket.](docs/assets/dashboard-panel.png)

*The panel during a live test with the sandbox servers. The dashboard interface is in Italian.*

## Status and limits

Version 0.1.0, in active development, not published as a package.

**Has been run:** the full loop with live `claude -p` and a real llm-memory on Linux; orderly stop during a live implementation; recovery after `kill -9`; control from the real dashboard. Jira and Bitbucket were sandbox MCP servers. The last of the six live runs used the current contract of the Atlassian server, the others an older one.

**Has not been run yet:**

- the real Atlassian service. The tool names come from its documentation. Some argument names and the form of the Bitbucket answers are assumptions, because Atlassian does not publish them
- a real SQL Server
- macOS, or unattended operation on a real Windows machine; on Windows the tests and the scripted demo run in CI
- `serve` for hours or days
- live runs with any provider other than `claude-code`

**By design:** one repository and one ticket at a time per configuration, Bitbucket Cloud only, and no access from other machines.

**Known weak spots:**

- Tests the agent has just written run as your user, without a sandbox. Exodia blocks and watches for a push made by such a test, but a determined program with your rights can get around that: protect the main branch on the server.
- Only Bitbucket Pipelines are read. The builds of another CI, such as Jenkins, are reported as unknown.
- If you sign in to Atlassian with the browser instead of a token, the sign-in is a file in your home directory. Every program you run can read it, the agent and your tests included.

## Documentation

| Document | Content |
| --- | --- |
| [Architecture](docs/ARCHITECTURE.md) | components, one cycle step by step, state, design decisions |
| [Threat model](docs/THREAT_MODEL.md) | attackers, controls, tests, residual risk |
| [Configuration](docs/CONFIGURATION.md) | complete example, every setting, providers, MCP servers |
| [Operations](docs/OPERATIONS.md) | `cycle`, `serve`, dashboard, scheduling, recovery |
| [Case study](docs/CASE_STUDY.md) | the live runs, measured, and the defects they found |
| [Security policy](SECURITY.md) | scope and private reporting |
| [Contributing](CONTRIBUTING.md) | rules for changes |

## Credentials

Do not use file `.env`. Do not use file `.env.local`. Pass credentials through the environment of the process that starts Exodia: the MCP dashboard, a secret manager, or your shell. Configuration files hold names of variables, never values. The dashboard keeps the Atlassian token in its vault. Exodia hands it only to the process that talks to the servers, not to the agent, your tests or git. See [credentials](docs/CONFIGURATION.md#credentials).

## Development

```sh
npm ci
npm run lint
npm test
npm run review
```

`review` checks that the repository is fit to publish: no local paths, no credentials, no missing examples.

Built with AI-assisted workflows. Architecture, tradeoffs, integration choices, review and validation are directed by the author.

## License

MIT. See [LICENSE](LICENSE).
