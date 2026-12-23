#!/bin/sh
# Shows from the inside what the two containers prevent. Needs EXODIA_WORKTREE, as compose.yaml does.
# It puts an empty file into your home folder for the time it runs, and looks for it from the inside.
set -eu
cd "$(dirname "$0")"
canary="$HOME/.exodia-proof-$$"
trap 'rm -f "$canary"' EXIT
: > "$canary"

echo "== The container of Exodia"
docker compose run --rm --workdir /app --entrypoint node exodia deploy/container/prove.js exodia \
  --absent "$canary" --absent /var/run/docker.sock --reachable api.anthropic.com
echo
echo "== The container for checks, asked the way the agent asks for npm test"
docker compose run --rm --workdir /work --entrypoint node exodia /app/deploy/container/check.js \
  /opt/exodia/node /opt/exodia/prove.js checks --absent "$canary" --absent /var/run/docker.sock
