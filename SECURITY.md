# Security Policy

## Scope

This policy covers the code in this repository: the harness, its adapters and bridge, the agent runtime wrappers, the admin interface, redaction, the hygiene scan, the demo, and the example configurations. Exodia is a local tool. It is not intended for deployment as a publicly exposed service.

## Threat Model

Exodia reads tickets and comments written by other people, starts a coding agent on a repository, and opens pull requests without supervision. [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md) lists the attackers, the controls, the tests behind them, and the remaining risk.

Three things to know before you run it with write access:

- Allowlisted commands such as `npm test` run code the agent has just written, as your user and without a sandbox. If people you do not trust can write tickets, use a separate user account, a container, or a virtual machine.
- If you sign in to Atlassian with the browser, the sign-in is stored in a file in your home directory, which every program of the same user can read. Prefer an API token from the vault of the dashboard.
- Exodia has not yet run against the real Atlassian service. Start in dry-run, and with an account that has no more rights than it needs.

Credentials come from the environment of the process that starts Exodia, such as an MCP dashboard or a secret manager. The Atlassian credentials are handed only to the process that talks to the servers. Credentials must not be stored in repository files. Do not use `.env` or `.env.local` files.

## Reporting a Vulnerability

Please report vulnerabilities privately through GitHub Security Advisories: use the "Report a vulnerability" button under the Security tab of https://github.com/ragePolpette/Exodia. If that is not available, open a minimal issue that asks for a private contact channel and does not include details.

Include the affected file or component, steps to reproduce, and the impact you observed. Do not include real credentials or customer data in a report.

Reports that show a way around a control of the threat model are especially welcome, for example publishing a change outside the allowed paths, or making Exodia act on a comment of somebody who is not on the list.

## Not Covered

- vulnerabilities in third-party coding runtimes, model providers, MCP servers, Jira, Bitbucket, or Slack
- the remaining risks the threat model already describes
- misconfiguration of local untracked configs, for example enabling real execution with a broad allowlist
- exposing Exodia as a network service, which is not a supported deployment
- findings that require an attacker to already control the host or its environment variables
- issues in dependencies without a demonstrated impact on Exodia
