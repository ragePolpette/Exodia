# Exodia in containers

Exodia runs tests. The tests run code that a coding agent has just written and that nobody has read yet. Started directly on your machine, that code can do what you can do. This setup takes most of that away.

- [The idea](#the-idea)
- [Stopped and not stopped](#stopped-and-not-stopped)
- [What is left](#what-is-left)
- [Set it up](#set-it-up)
- [Prove it](#prove-it)
- [Your own build tools](#your-own-build-tools)
- [What does not work in it](#what-does-not-work-in-it)
- [What was tried](#what-was-tried)

## The idea

The code of the ticket never runs in the place where the credentials are. There are three containers:

| Container | What it does | Network | Credentials | Your files |
| --- | --- | --- | --- | --- |
| `exodia` | Exodia, git, the Claude Code CLI | only through `proxy` | yes | the worktree and the state folder; its configuration read-only |
| `checks` | runs `npm test`, `dotnet test` and so on | none, not even an interface | none | the worktree, read-only |
| `proxy` | opens connections to the hosts on a list | yes | none | none |

`exodia` has no `npm`. In its place there is a small program of the same name, which asks `checks` to run the command and hands back output and exit code. The two containers share one socket for this. The agent and Exodia use it in the same way, so your configuration still says `npm test`.

For each command `checks` makes a new copy of the worktree in memory, without the `.git` folder, and runs the command in the copy. Afterwards it ends every process the command left behind. A check cannot change your code, git's settings or hooks, or the state of Exodia.

All three run as an ordinary user, with a read-only system, without capabilities, with `no-new-privileges` and with limits on memory, processors and number of processes. The Docker socket is not mounted, and no port is opened.

To review it, read five short files in [`deploy/container`](../deploy/container): `compose.yaml`, `Dockerfile`, `proxy.js`, `check.js` and `checks-server.js`.

### Why not one container

One container with one user would protect your home folder and little else. A test could still read the token of the model and the one for Atlassian from the memory of the neighbouring processes, use every host the proxy allows, and edit the state of Exodia. A second user inside the same container needs a program with the right to switch users, which is what `no-new-privileges` and the missing capabilities take away. A second container needs no extra right.

## Stopped and not stopped

"Code of the ticket" is everything the tests execute.

| Attempt | Without containers | With these containers |
| --- | --- | --- |
| **Code of the ticket** reads your home folder, SSH keys, other projects | not stopped | stopped: they are not there |
| reads the sign-in of the model or the Atlassian and git tokens, also through `/proc` | not stopped | stopped: they are in another container |
| sends something over the network, also through DNS | not stopped | stopped: no network |
| reaches a service on your machine or in your company network | not stopped | stopped: no network |
| changes the allowlist of paths, the state or the logs of Exodia | not stopped | stopped: they are not there |
| changes files of the worktree outside the allowed paths | found before the commit | stopped: read-only |
| changes git's settings or hooks, to run something later | partly: Exodia ignores hooks, not every setting | stopped: read-only |
| leaves a process running | mostly ended (Linux) | stopped |
| uses all memory or starts processes without end | not stopped | stopped at the limit; the check fails |
| never ends | stopped by the time limit | stopped by the time limit, on both sides |
| lies about its result: a test that always passes | **not stopped** | **not stopped** |
| writes harmful code inside an allowed path, for a later release | **not stopped**: the reviewer must see it | **not stopped**: the reviewer must see it |
| **The agent** (the CLI, with its own tools for reading and editing) reads outside the worktree | left to the restrictions of the CLI | the same for what is in `exodia`: its state, its configuration and the tokens. Your home folder is not there |
| sends data to a host that is not on the list | left to the restrictions of the CLI | stopped by the proxy |
| sends data to a host on the list | not stopped | **not stopped** |
| **Anybody** uses a hole in the Linux kernel or in Docker | does not apply | **not stopped** |

## What is left

- **The agent process itself sits next to the credentials.** It needs its own sign-in to work. Exodia starts it with read and edit tools confined to the worktree, and with no command except those that go to `checks`. That confinement is the CLI's promise, not the container's. If it broke, the Atlassian token, the git token and the state of Exodia would be within reach, and so would the hosts on the list.
- **A host on the list is a way out.** `bitbucket.org` and `api.anthropic.com` serve everybody, not only you. The proxy sees the name of the host, not the account and not the content.
- **The code goes to the model provider.** That is how the agent works. The containers do not change it.
- **A check decides its own result.** Code that runs in `checks` can also attack the small server there, and so falsify later checks until that container is restarted. It gains no access by that. Your own CI and the reviewer are the ones to trust.
- **A check sees the whole worktree**, including files git ignores, such as `.env`, and `.git/config`. It cannot send them away, but it can print them, and output goes to the agent and into reports. Keep passwords out of the clone, also out of the address of `origin`.
- **Output of a check is text the agent reads.** It can contain instructions, like a ticket.
- **Whoever controls Docker on the machine controls all of this.** Membership of the `docker` group is as good as root.
- A container is a weaker wall than a virtual machine. For tickets from people you do not trust at all, run the three containers in a virtual machine of their own.

Branch protection on the server stays necessary. See the [threat model](THREAT_MODEL.md).

## Set it up

You need Docker Engine 28 or later with Compose. Older versions refuse the network setting `isolated` of `compose.yaml`. Do not remove it: without it, services that listen on your machine can be reached from inside.

```sh
cd deploy/container
docker compose build
```

**1. A clone for Exodia**, with an https address and no password in it. SSH does not go through the proxy.

```sh
git clone https://bitbucket.org/your-workspace/shop.git ~/exodia/shop
git -C ~/exodia/shop config user.name "Exodia"
git -C ~/exodia/shop config user.email "exodia@example.invalid"
mkdir -p ~/exodia/state
```

If your user id is not 1000, set `EXODIA_UID` and `EXODIA_GID` to the output of `id -u` and `id -g`.

**2. The folders.** Put them into `deploy/container/.env`, which git ignores:

```text
EXODIA_WORKTREE=/home/you/exodia/shop
EXODIA_STATE=/home/you/exodia/state
EXODIA_CONFIG=./harness.json
```

**3. The dependencies.** `checks` has no network, so they must be in the worktree before Exodia starts, and again when the base branch changes them. This command has a network and no credentials:

```sh
docker run --rm --user "$(id -u):$(id -g)" -v ~/exodia/shop:/work --entrypoint npm exodia-container-checks ci
```

**4. The configuration.** Copy `harness.config.example.json` to `harness.json` and change `shop`, `SHOP`, the site, the workspace and the account id of the reviewer. It starts in dry-run. Four things differ from the [usual one](CONFIGURATION.md):

- the worktree is always `/work`
- the agent needs `HTTPS_PROXY` in `envPassthrough`
- the bridge needs the proxy variables and the two variables for git
- `allowedCommandPrefixes` is written out and names only programs that go to `checks`

If a command would run next to the credentials, for example `node --test`, nothing starts and the message says which one.

**5. The credentials.** Copy `credentials.env.example` to `credentials.env`, fill it in and run `chmod 600 credentials.env`. Only `exodia` receives it. Neither the images nor git contain it. On a server, `docker inspect` shows these values to whoever may use Docker.

**6. Check and start.**

```sh
docker compose run --rm exodia doctor
docker compose run --rm exodia cycle
docker compose up -d
docker compose logs -f exodia
```

`docker compose stop exodia` stops it in order. After a restart of the machine it stays off until you start it.

### The list of hosts

`EXODIA_ALLOWED_HOSTS` replaces the default list: `api.anthropic.com mcp.atlassian.com bitbucket.org`. Names are exact and mean port 443; `name:port` is possible, wildcards are not. `docker compose logs proxy` shows every connection that was opened or refused.

Anthropic's documentation names more hosts for signing in, updates and telemetry ([network access requirements](https://code.claude.com/docs/en/network-config#network-access-requirements), read on 2026-12-23). The default leaves them out. It assumes a long-lived token from `claude setup-token` or an API key. If the CLI reports that it cannot sign in, look at what the proxy refused; `platform.claude.com` is the host documented for renewing a sign-in.

## Prove it

```sh
./prove.sh
```

It tries from inside both containers to find a file it has just put into your home folder, to write to the system, to reach the internet directly and to pass the proxy with other hosts. It also opens one permitted connection, without sending anything, because on a broken network everything would look blocked. It prints one line per attempt and ends with exit code 1 if one of them worked.

The workflow [`container.yml`](../.github/workflows/container.yml) builds the images, runs the scripted demo and this proof, and checks that the same proof fails in a container without the restrictions.

The demo needs an empty folder in place of the worktree, and no credentials:

```sh
mkdir -p /tmp/exodia-demo/work /tmp/exodia-demo/state
EXODIA_WORKTREE=/tmp/exodia-demo/work EXODIA_STATE=/tmp/exodia-demo/state \
EXODIA_CONFIG=./harness.config.example.json \
  docker compose run --rm --entrypoint node exodia demo/run-demo.js --out /work
docker compose down
```

## Your own build tools

`checks` contains Node.js and npm. For something else, name an image based on Debian or Ubuntu that can build your project:

```sh
docker compose build --build-arg CHECKS_IMAGE=mcr.microsoft.com/dotnet/sdk:10.0 checks
```

`npm`, `npx` and `dotnet` are passed on to `checks`. For others, name them all when you build `exodia`: `--build-arg CHECK_PROGRAMS="npm mvn"`.

For .NET, packages are looked for in `.nuget` in the worktree. Fetch them there first, and list `.nuget/`, `bin/` and `obj/` in the `.gitignore` of the project or in `.git/info/exclude`:

```sh
docker run --rm --user "$(id -u):$(id -g)" -v ~/exodia/shop:/work --entrypoint dotnet exodia-container-checks restore
```

The limits are in `compose.yaml`: 4 GB of memory for a check, of which at most 2 GB for the copy of the worktree, and 15 minutes per command. Raise them together if your project needs more. The time limit of Exodia, `verification.preflightTimeoutMs`, applies too and is 5 minutes by default.

## What does not work in it

- The admin interface and the dashboard cannot be reached from outside. Use `docker compose logs`. To pause, create the file `unattended/paused` in the state folder.
- llm-memory on your machine cannot be reached. The example configuration does without it.
- A check cannot repair files. `npm run lint -- --fix` changes only the copy.
- Tests that need the network, a database or git's history fail.
- Git hooks of the target are refused, because they would run in `exodia`.
- Providers other than `claude-code` have not been considered here.

## What was tried

On 2026-12-23, with Docker 29.10.1 on Linux: the build, the scripted demo with its checks in the other container, the proof and its counter-proof, hostile commands in `checks`, a `git push` and a dry-run cycle through the proxy against stand-ins for Bitbucket and the Atlassian server, npm and NuGet packages used without a network.

Not tried: a live call of the Claude Code CLI from inside, the real Atlassian and Bitbucket services, Docker Desktop on Windows or macOS, Podman, rootless Docker, ARM processors.
