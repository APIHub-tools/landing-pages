#!/usr/bin/env bash
# Installs the course product on this server (Ubuntu). Run once as root; a second run leaves what is done alone.
#   install.sh <domain> [branch]     branch: the one this server follows, "live" (what CI has tested) when not given
# It installs no package and prints no secret. What it sets up and how to run it afterwards: README.md.
set -euo pipefail

domain="${1:-}"
branch="${2:-}"
ROOT="${ROOT:-/opt/course}"
REPO_URL="${REPO_URL:-https://github.com/APIHub-tools/landing-pages.git}"

[ -n "$domain" ] || { echo "usage: install.sh <domain> [branch]" >&2; exit 2; }
[ "$(id -u)" = 0 ] || { echo "run it as root (sudo)" >&2; exit 1; }
if ! command -v git >/dev/null || ! docker compose version >/dev/null 2>&1; then
  echo "git, Docker and its compose plugin are needed. On Ubuntu:" >&2
  echo "  apt-get update && apt-get install -y git docker.io docker-compose-v2" >&2
  exit 1
fi

mkdir -p "$ROOT/data" "$ROOT/backups"
chown 1000:1000 "$ROOT/data" "$ROOT/backups" # the app runs as user 1000 in its container
[ -e "$ROOT/repo/.git" ] || git clone --quiet "$REPO_URL" "$ROOT/repo"
[ -z "$branch" ] || echo "$branch" >"$ROOT/ref"
follows="$(cat "$ROOT/ref" 2>/dev/null || echo live)"
if ! git -C "$ROOT/repo" ls-remote --exit-code --heads origin "$follows" >/dev/null; then
  echo "the repo has no branch \"$follows\" (\"live\" appears with the first push to main that CI has tested)." >&2
  echo "To follow another branch until then: install.sh $domain main" >&2
  exit 1
fi

if [ ! -f "$ROOT/.env" ]; then
  (
    umask 077
    printf 'DOMAIN=%s\nPAY_MODE=test\nBACKUP_KEEP_DAYS=7\nADMIN_PASSWORD=%s\n' "$domain" "$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')" >"$ROOT/.env"
  )
  echo "wrote $ROOT/.env: test mode, and a random password for the buyers list (ADMIN_PASSWORD in that file)"
elif ! grep -qxF "DOMAIN=$domain" "$ROOT/.env"; then
  echo "note: $ROOT/.env is there already with another DOMAIN. It is left as it is" >&2
fi
chmod 600 "$ROOT/.env"

# Caddy needs these ports for itself. Another web server on this machine that holds one of them has to give
# it up (or the product needs a machine of its own): two servers cannot share a port.
setting() { sed -n "s/^$1=//p" "$ROOT/.env" | tail -n 1; }
if [ -z "$(ROOT="$ROOT" "$ROOT/repo/deploy/compose.sh" ps -q caddy 2>/dev/null)" ]; then
  http="$(setting HTTP_PORT)" https="$(setting HTTPS_PORT)" admin="$(setting ADMIN_HTTPS_PORT)"
  for port in "${http:-80}" "${https:-443}" "${admin:-8443}"; do
    if ss -Hltn "sport = :$port" | grep -q .; then
      echo "port $port is in use on this server, and Caddy needs it. Nothing was started" >&2
      exit 1
    fi
  done
fi

started=1
ROOT="$ROOT" "$ROOT/repo/deploy/update.sh" --apply || started=0

for unit in course-update.service course-update.timer; do
  sed "s|/opt/course|$ROOT|g" "$ROOT/repo/deploy/$unit" >"/etc/systemd/system/$unit"
done
systemctl daemon-reload
systemctl enable --now course-update.timer

if [ "$started" = 0 ]; then
  echo "The first start failed: see the lines above. Fix it, then run: $ROOT/repo/deploy/update.sh --apply" >&2
  exit 1
fi
admin="$(setting ADMIN_HTTPS_PORT)"
cat <<TEXT

Installed in $ROOT. This server now follows branch "$follows" of $(git -C "$ROOT/repo" remote get-url origin).
To check:
  1. DNS: one A record for $domain to this server's address (DNS only, no proxy in front).
  2. The firewall lets in ports 80, 443 (tcp and udp) and ${admin:-8443}.
  3. curl https://$domain/healthz     answers {"ok":true,"revision":"...","mode":"test"}
  4. $ROOT/repo/deploy/smoke.sh       buys once in test mode and finds the order in the buyers list
  5. The buyers list: https://$domain:${admin:-8443}/admin (any user name, the password is in $ROOT/.env)
A setting: edit $ROOT/.env, then run $ROOT/repo/deploy/update.sh --apply
TEXT
