# Alternatives

Other tools that take a Jira ticket and open a pull request on Bitbucket Cloud, next to Exodia.

**All pages were read on 23 December 2026.** These products change every month. Read the page behind a cell before you decide anything on it. The author of this table is also an author of Exodia.

How to read it:

- What a cell says about another product has its source, for example [A4]. The list is [at the end](#sources).
- "Not found" means: the pages listed there do not say it. It does not mean that the product cannot do it.
- Nothing here was tried. This is a comparison of documentation, Exodia included where it says so.

## Who is compared

- **Jira Coding Agent**: Atlassian's own agent, inside Jira Cloud.
- **Devin**: a commercial agent of another company, with a Jira and a Bitbucket Cloud integration.
- **ticket2pr**: a small open source service you run yourself.
- **DevIntern**: a worker you run yourself. The source is public under the Functional Source License, and each release becomes Apache-2.0 after two years. Unattended use is paid [I1].
- **Exodia**: this repository.

Cursor also has a page about Bitbucket. It could not be read, so Cursor is missing: not verified.

## Starting, running, paying

| | Jira Coding Agent | Devin | ticket2pr | DevIntern | Exodia |
| --- | --- | --- | --- | --- | --- |
| How a ticket starts it | a click, an assignment [A1], or a Jira automation, for example on a label [A2] | an automation, an assignment or a mention [D1] | a label, through a webhook [T1] | it polls the tracker for ready tickets [I1] | it runs a JQL query at an interval |
| What you set up | almost nothing: it is on when the AI features of Jira are on [A3], and a repository is connected [A4] | the two integrations, an account for Devin [D2] and an Enterprise plan [D1] | a Linux service with Python, a sandbox tool, a webhook, a token and an API key [T1] | a worker on your machine, an agent CLI and a guided setup [I1] | Node.js, git, the Claude Code CLI, a clone, an API token, settings by an Atlassian administrator, a configuration file |
| Where it runs | Atlassian's cloud, one sandbox per session [A1] | cloud agents [D3]; in your own virtual private cloud only with the Enterprise plan [D3] | your machine [T1] | your machine [I1] | your machine |
| Which model, whose contract | selectable [A5]; Rovo names OpenAI, Anthropic, Google and models hosted by Atlassian [A6] | selectable according to the plan [D3]; contract with the vendor | Claude, with your own API key [T1] | the agent CLI you choose, with your own keys [I1] | Claude Code, with your own login or API key |
| Price of the tool | needs Jira Standard or Premium and Rovo credits [A1]; the amount per ticket varies, and above the allowance a credit has a list price of 0.01 USD [A7] | from 20 USD a month, but Jira needs the Enterprise plan, price on request [D1] [D3] | free, MIT; you pay the API [T1] | interactive use free; unattended after a 14-day pilot 19, 99 or 299 USD a month, plus the agent [I2] | free, MIT; you pay Claude |
| Spending limit | a cap for the organization, set by an administrator [A7]; a limit per ticket: not found | optional, per session; a number of runs per time window [D4] | 5 USD per ticket by default [T2] | runs and agent minutes per day [I3]; a limit in money: not found | per cycle and per call, off unless set; no limit per day |

## Safety

| | Jira Coding Agent | Devin | ticket2pr | DevIntern | Exodia |
| --- | --- | --- | --- | --- | --- |
| Isolation of the agent | dedicated sandbox [A1] | runs apart from your machine, in the vendor's cloud [D3]; details not verified | sandbox for the agent's commands and for the tests; refuses to work when the sandbox cannot start [T3] | off by default; several kinds of sandbox to switch on [I4] | **none**. The agent and the tests run as your user. See the [threat model](THREAT_MODEL.md#5-agent-written-code-run-by-npm-test) |
| Limits on which files change | only the repository of the session [A1]; a limit by path: not found | the repositories you connect [D2]; a limit by path: not found | list of forbidden paths, such as CI files, and at most 25 files [T2] | only for its automatic merge [I5]; for other pull requests: not found | list of **allowed** paths; everything else is refused, and an empty list stops the work |
| Checks before the pull request | can run commands in the sandbox [A1]; a required step: not found | not verified | runs them itself, tries once more, and marks the pull request as draft when they are red [T1] | optional steps you configure [I6] | runs the commands you configure; no pull request when they fail. None are configured by default |
| Merges by itself | no [A1] | not verified; branch protection is up to you | no [T1] | optional, off by default, GitHub only [I5] | no, there is no such function |

## After the pull request, on Bitbucket Cloud

| | Jira Coding Agent | Devin | ticket2pr | DevIntern | Exodia |
| --- | --- | --- | --- | --- | --- |
| Review comments | a person continues the session [A1]. Bitbucket has a separate agent: a person selects comments and starts it, and the changes come as a second pull request [A8] | does not wake up by itself for comments on Bitbucket Cloud; a person points them out [D2] | not found | "not available on Bitbucket today" [I7] | reads them in every cycle, pushes to the same branch and answers; only for people you name, 3 rounds at most |
| Failed builds | can try to fix them by itself [A5] | can read the logs, with the right token scope [D2]; starting by itself on Bitbucket: not found | not found | not found for Bitbucket [I5] | takes failed Pipelines as a reason for another round; no other CI |

## The organization around it

| | Jira Coding Agent | Devin | ticket2pr | DevIntern | Exodia |
| --- | --- | --- | --- | --- | --- |
| Several repositories | yes, one session each [A1] | yes, those you connect [D2] | one per Jira project, several projects [T1] | yes, one worker for all [I8] | **one** per configuration |
| Runs unattended after a crash | service of the vendor | service of the vendor | the ticket must be labelled again [T1] | installs a background service [I3]; recovery not verified | tidies up by itself at the next start; only as reliable as your machine |
| How long the vendor keeps your data | conversations of chat and agents 12 months, or 28 days on request; inputs and outputs 30 days in a security system [A6]. A session expires after 7 days without use [A1] | as long as you are a customer, unless agreed otherwise [D5] | no vendor service; the model provider has its own rules | states that code and task content do not reach its servers; analytics and error reports do, and can be switched off [I9] | no vendor service; see [what data goes where](DATA.md) |
| Certifications | SOC 2 and ISO 27001; not for organizations that need HIPAA, their own keys or data residency [A3] | SOC 2 Type II [D5] | none found | none found | **none** |
| Somebody to call | Atlassian support [A3] | support according to the plan [D3] | none found | email or priority support according to the plan [I2] | **nobody**. No contract, no agreed response time |
| Used on the real services | it is part of them | commercial product | not verified | its makers show their own pull requests, on GitHub [I1]; on Bitbucket not verified | **never yet**. Tried with a real model on stand-ins for Jira and Bitbucket ([case study](CASE_STUDY.md)) |

## Where Exodia is behind

- It has never opened a pull request on the real Bitbucket. Every other point comes after this one.
- To judge by the documentation, Exodia and ticket2pr take the most work to set up.
- It has no sandbox. ticket2pr has one that is on by default, and the two cloud products do not run on your machine at all.
- One configuration serves one repository.
- No certification, no support, no company behind it.
- No limit on spending per day.

## Use Atlassian's agent if...

- your code is on Bitbucket Cloud or GitHub, you have Jira Standard or Premium, and it may be processed in Atlassian's cloud. Try it first: it is switched on together with the AI features of Jira [A3].
- you need a supplier with certifications and support.
- people hand over single tickets and stay with the session.
- you do not want to run a server, or have nobody to look after one.
- you work with several repositories.

Note that it was not available with Enterprise plans on the day of reading [A3].

## Consider Exodia if...

- you want changes limited to a list of allowed paths, by a program and not by an instruction to the model.
- you want your own tests to pass before a pull request exists.
- you want review comments on Bitbucket Cloud handled without a person starting each round, and only those of people you name.
- you already have a contract for Claude and want to use that one.
- you want to read and change the program that decides, in one language and with one runtime dependency.
- you can give it a machine or a user account of its own, and somebody who looks at it.

If you want the second list and a sandbox, look at ticket2pr as well. It reads the ticket, runs the tests and refuses CI files, too. The pages read do not describe an answer to review comments, and its path list says what is forbidden, not what is allowed.

## Sources

Read on 23 December 2026.

- [A1]: generate code from a work item
- [A2]: Jira Coding Agent in automations
- [A3]: set up in your organization
- [A4]: supported repositories
- [A5]: configure a session
- [A6]: Rovo data, privacy and usage guidelines
- [A7]: Rovo usage limits
- [A8]: feedback resolver of Bitbucket Cloud
- [D1]: Devin, Jira integration
- [D2]: Devin, Bitbucket integration
- [D3]: Devin, prices and plans
- [D4]: Devin, automations
- [D5]: Devin, enterprise security
- [T1]: ticket2pr, README
- [T2]: ticket2pr, configuration
- [T3]: ticket2pr, security model
- [I1]: DevIntern, README
- [I2]: DevIntern, prices
- [I3]: DevIntern, worker
- [I4]: DevIntern, sandboxing
- [I5]: DevIntern, follow-up and automatic merge
- [I6]: DevIntern, pipelines
- [I7]: DevIntern, integrations
- [I8]: DevIntern, workspaces
- [I9]: DevIntern, security

What is said about Exodia comes from this repository: [configuration](CONFIGURATION.md), [threat model](THREAT_MODEL.md), [operations](OPERATIONS.md), [case study](CASE_STUDY.md).

[A1]: https://support.atlassian.com/jira-software-cloud/docs/generate-code-from-a-work-item-in-jira/
[A2]: https://support.atlassian.com/jira-software-cloud/docs/work-with-jira-coding-agent-in-automations/
[A3]: https://support.atlassian.com/jira-software-cloud/docs/set-up-jira-coding-agent-in-your-organization/
[A4]: https://support.atlassian.com/jira-software-cloud/docs/supported-repositories-for-jira-coding-agent/
[A5]: https://support.atlassian.com/jira-software-cloud/docs/configure-a-jira-coding-agent-session/
[A6]: https://support.atlassian.com/rovo/docs/rovo-data-privacy-and-usage-guidelines/
[A7]: https://support.atlassian.com/rovo/docs/rovo-usage-limits/
[A8]: https://support.atlassian.com/bitbucket-cloud/docs/feedback-resolution-agent-resolve-pull-request-feedback-using-an-agent/
[D1]: https://docs.devin.ai/integrations/jira
[D2]: https://docs.devin.ai/integrations/bitbucket
[D3]: https://devin.ai/pricing
[D4]: https://docs.devin.ai/product-guides/automations
[D5]: https://docs.devin.ai/enterprise/security-access/security/enterprise-security
[T1]: https://github.com/chawkijaballi-dev/ticket2pr
[T2]: https://github.com/chawkijaballi-dev/ticket2pr/blob/HEAD/docs/configuration.md
[T3]: https://github.com/chawkijaballi-dev/ticket2pr/blob/HEAD/docs/security.md
[I1]: https://github.com/getdevintern/devintern
[I2]: https://devintern.com/pricing
[I3]: https://github.com/getdevintern/devintern/blob/HEAD/docs/code/worker.md
[I4]: https://github.com/getdevintern/devintern/blob/HEAD/docs/code/sandboxing.md
[I5]: https://github.com/getdevintern/devintern/blob/HEAD/docs/code/pr-follow-up.md
[I6]: https://github.com/getdevintern/devintern/blob/HEAD/docs/code/pipelines.md
[I7]: https://devintern.com/integrations/
[I8]: https://github.com/getdevintern/devintern/blob/HEAD/docs/code/workspaces.md
[I9]: https://devintern.com/security/
