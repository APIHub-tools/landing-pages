#!/usr/bin/env bash
# docker compose for this product, with its settings file, folders and the commit of the checkout filled in.
#   compose.sh ps · compose.sh logs -f app · compose.sh logs --since 1h caddy · compose.sh restart app
# To start a changed setting or a new commit use update.sh: it checks the result and goes back when it fails.
set -euo pipefail
ROOT="${ROOT:-/opt/course}"
export STATE_DIR="$ROOT"
REVISION="$(git -C "$ROOT/repo" rev-parse HEAD)"
export REVISION
exec docker compose --env-file "$ROOT/.env" -f "$ROOT/repo/deploy/compose.yaml" "$@"
