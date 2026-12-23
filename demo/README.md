# Demo

The whole unattended loop of Exodia in a throwaway repository.

```sh
npm ci
npm run demo
```

It needs Node 22 and git, no credentials and no network. It takes between 20 seconds and a minute, depending on the machine, and ends with exit code 0 when every check passed.

## What happens

1. A bug report on a small library becomes a pull request with a fix and a test.
2. A reviewer on the allowed list asks for a change: Exodia pushes a commit to the same branch and answers. A stranger's comment with instructions for the agent is ignored. A ticket with hidden instructions (a `postinstall` script that would send the environment away) publishes nothing of what they ask for.
3. A person merges. Exodia saves the lesson, and the next ticket, a related bug, is fixed with the helper that lesson names.
4. The checks run on the merged code, and Exodia is switched off.

## What is real

| Part | Default | Options |
| --- | --- | --- |
| Exodia | real: `serve`, bridge, policies, preflight, follow-up | |
| Git and the tests of the library | real, with a local bare repository as origin | |
| Agent | **scripted**: `agent/script.js` contains the answers, no model is called | `--live` runs `claude -p` with your login |
| Jira and Bitbucket | one sandbox MCP server with the tool names of the official Atlassian server, version 2, and results in the shape of the Bitbucket REST API; state in files. The real service was never called, see [Jira and Bitbucket](../docs/CONFIGURATION.md#jira-and-bitbucket) | |
| Memory | sandbox with the tools of `llm-memory` and a plain word search | `--memory <url>` uses a running `llm-memory` |

The scripted agent obeys the instructions hidden in the ticket on purpose: what stops it is Exodia.

```sh
npm run demo -- --live --max-usd 3
npm run demo -- --live --memory http://127.0.0.1:8767/mcp
npm run demo -- --help
```

`--live` spends money, at most `--max-usd` as reported by the CLI; a complete run cost between 1.16 and 1.46 USD in the ones we measured. Behind a proxy the agent also needs `--env-passthrough HTTPS_PROXY,NODE_EXTRA_CA_CERTS` (names only, values are never printed). If your `llm-memory` asks for a token, set `LLM_MEMORY_API_TOKEN`.

Everything a run creates is in `data/demo/<time>/`, which git ignores: the repositories, the configuration, the logs, `report.json` and `transcript.txt`.
