# syntax=docker/dockerfile:1
# Three images from one file. Build them with compose.yaml, from the root of the repository.
#   exodia   Exodia, git and the Claude Code CLI. Holds the credentials. Runs no code of the target.
#   checks   the tools of your project. Runs the code. No network, no credentials.
#   proxy    the only way out of the first one.
ARG NODE_IMAGE=node:22.24.0-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e
# Any image based on Debian or Ubuntu that can build and test your project.
ARG CHECKS_IMAGE=${NODE_IMAGE}

FROM ${NODE_IMAGE} AS node

FROM node AS dependencies
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
ARG CLAUDE_CODE_VERSION=2.1.352
RUN npm install --global --prefix /opt/claude --no-audit --no-fund "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}"

FROM node AS proxy
COPY deploy/container/proxy.js /opt/exodia/proxy.js
USER 1000:1000
ENTRYPOINT ["node", "/opt/exodia/proxy.js"]

FROM ${CHECKS_IMAGE} AS checks
USER root
COPY --from=node /usr/local/bin/node /opt/exodia/node
COPY deploy/container/checks-server.js deploy/container/prove.js /opt/exodia/
# There is no network here: NuGet finds the packages in the worktree, as npm does.
ENV HOME=/tmp CI=true NUGET_PACKAGES=/work/.nuget
USER 1000:1000
WORKDIR /work
# Without --disable-sigusr1 a test could open the debugger of this process and give it orders.
ENTRYPOINT ["/opt/exodia/node", "--disable-sigusr1", "/opt/exodia/checks-server.js"]

FROM node AS exodia
RUN apt-get update \
  && apt-get install --yes --no-install-recommends ca-certificates git procps \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=dependencies /app/node_modules ./node_modules
COPY --from=dependencies /opt/claude /opt/claude
COPY . .
# No tool that runs code of the target stays here: these names lead to the container for checks.
ARG CHECK_PROGRAMS="npm npx dotnet"
RUN rm -rf /usr/local/lib/node_modules /opt/yarn-* /usr/local/bin/npm /usr/local/bin/npx \
    /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg \
  && chmod 755 deploy/container/check.js \
  && for name in ${CHECK_PROGRAMS}; do ln -s /app/deploy/container/check.js "/usr/local/bin/${name}"; done \
  && ln -s /opt/claude/bin/claude /usr/local/bin/claude \
  && mkdir -p /exodia/data /home/exodia /work /run/checks
# Git gets its password for bitbucket.org from two variables, when it asks for one.
RUN git config --system credential.https://bitbucket.org.helper \
    '!f() { [ "$1" = get ] && printf "username=%s\npassword=%s\n" "$BITBUCKET_GIT_USER" "$BITBUCKET_GIT_TOKEN"; }; f'
ENV HOME=/home/exodia
USER 1000:1000
ENTRYPOINT ["sh", "-c", "node deploy/container/check-config.js /exodia/harness.json && exec node src/cli.js \"$@\" --config /exodia/harness.json", "exodia"]
CMD ["serve"]
