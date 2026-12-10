#!/usr/bin/env bash
# One step of "keep this server on the repo's tested branch". course-update.timer runs it every minute;
# after an edit of the settings file run it by hand with --apply.
#
#   a new commit on the branch -> check it out, build its image, start it, wait until the app answers as that commit
#   it does not answer         -> write the commit to $ROOT/bad, go back to the commit that ran before, say so
#   nothing new                -> restart the app when Docker calls it unhealthy (a process that hangs), start
#                                 what is not running (Docker itself restarts a process that crashed)
#
# Under ROOT (/opt/course): repo/ (the checkout; never edit it, this script overwrites it), .env (the settings),
# data/, backups/, ref (the branch to follow, "live" when there is no such file), bad, update.lock,
# update.log (what docker compose printed last time).
set -euo pipefail

ROOT="${ROOT:-/opt/course}"
WAIT=90 # seconds a start gets to answer
reason=''

say() { printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*"; }
compose() { ROOT="$ROOT" "$ROOT/repo/deploy/compose.sh" "$@"; }
app_container() { compose ps -aq app 2>/dev/null | head -n 1; }

# Whether the app answers as commit $1. Asked inside its container, so it does not depend on DNS or a certificate.
answers() {
  local out
  out="$(compose exec -T app wget -q -T 3 -O - http://127.0.0.1:8080/healthz 2>/dev/null)" || return 1
  case "$out" in *'"ok":true'*"\"revision\":\"$1\""*) return 0 ;; esac
  return 1
}

# Starts commit $2 (the checkout is at $1) and waits until the app answers as $2. When it fails, $reason says why.
start() {
  local from="$1" to="$2" waited=0 id
  git -C "$ROOT/repo" checkout --quiet --force --detach "$to" || { reason="git could not check it out"; return 1; }
  # Builds the image of this commit when there is none yet; a commit that ran before starts without a build.
  compose up -d >"$ROOT/update.log" 2>&1 || { reason="docker compose up failed: $(tail -n 1 "$ROOT/update.log" | cut -c 1-300)"; return 1; }
  # Caddy reads its file once, when it starts.
  if ! git -C "$ROOT/repo" diff --quiet "$from" "$to" -- deploy/Caddyfile; then
    compose restart caddy >>"$ROOT/update.log" 2>&1 || { reason="caddy did not restart"; return 1; }
  fi
  id="$(app_container)"
  while [ "$waited" -lt "$WAIT" ]; do
    answers "$to" && return 0
    # Docker has restarted it three times already: it crashes at start, the rest of the wait would change nothing.
    if [ "$(docker inspect -f '{{.RestartCount}}' "$id" 2>/dev/null || echo 0)" -ge 3 ]; then
      reason="the app crashes when it starts"
      return 1
    fi
    sleep 2
    waited=$((waited + 2))
  done
  reason="the app did not answer within $WAIT seconds"
  return 1
}

# What the app wrote last, each line once (a crash loop repeats them) and without the lines of a stack.
app_log() { compose logs --no-log-prefix --tail 60 app 2>&1 | awk 'NF && !/^ +at / && !seen[$0]++' | tail -n 6 | sed 's/^/    app: /'; }

# In a function, so that bash has read all of it before git replaces this file under it.
main() {
  local apply=0 ref=live current tip target bad failed=0 id state caddy tag
  case "${1:-}" in
    --apply) apply=1 ;;
    '') ;;
    *) echo "usage: update.sh [--apply]" >&2; exit 2 ;;
  esac
  if [ ! -e "$ROOT/repo/.git" ] || [ ! -f "$ROOT/.env" ]; then
    say "nothing is installed under $ROOT (see deploy/install.sh)"
    exit 1
  fi

  # One run at a time: the timer and a run by hand can meet. macOS has no flock; only the tests run there.
  exec 9>"$ROOT/update.lock"
  if command -v flock >/dev/null 2>&1 && ! flock -w 600 9; then
    say "another update has been running for ten minutes: nothing done"
    exit 1
  fi

  if [ -s "$ROOT/ref" ]; then ref="$(tr -d '[:space:]' <"$ROOT/ref")"; fi
  current="$(git -C "$ROOT/repo" rev-parse HEAD)"
  tip="$current"
  if GIT_TERMINAL_PROMPT=0 git -C "$ROOT/repo" fetch --quiet origin "$ref" 2>/dev/null; then
    tip="$(git -C "$ROOT/repo" rev-parse FETCH_HEAD)"
  else
    say "cannot fetch branch $ref from origin: staying on ${current:0:7}"
    failed=1
  fi
  bad="$(cat "$ROOT/bad" 2>/dev/null || true)"

  if [ "$apply" = 1 ] || { [ "$tip" != "$current" ] && [ "$tip" != "$bad" ]; }; then
    target="$tip"
    if [ "$target" = "$current" ]; then
      say "starting ${current:0:7} with the settings in $ROOT/.env"
    else
      say "new commit on $ref: ${current:0:7} -> ${target:0:7}"
    fi
  else
    # Nothing new. The usual run ends here without a word; otherwise what should run is started again.
    target="$current"
    id="$(app_container || true)"
    state="$(docker inspect -f '{{.State.Status}}/{{if .State.Health}}{{.State.Health.Status}}{{end}}' "$id" 2>/dev/null)" || state=none
    caddy=running
    [ -n "$(compose ps -q --status running caddy 2>/dev/null || true)" ] || caddy='not running'
    if [ "$state" = running/unhealthy ]; then
      say "the app hangs (Docker calls it unhealthy): restarting it"
      compose restart app >"$ROOT/update.log" 2>&1 || true
    elif [ "${state%%/*}" = running ] && [ "$caddy" = running ]; then
      exit "$failed"
    else
      say "not everything runs (app: $state, caddy: $caddy): starting it"
    fi
  fi

  if start "$current" "$target"; then
    say "live: $target"
    if [ "$target" = "$tip" ]; then rm -f "$ROOT/bad"; fi
    # Images of older commits go. The one that ran before stays: it is the way back.
    docker images course-app --format '{{.Tag}}' | while read -r tag; do
      [ "$tag" = "$target" ] || [ "$tag" = "$current" ] || docker rmi "course-app:$tag" >/dev/null 2>&1 || true
    done || true
    exit "$failed"
  fi
  say "FAILED to start ${target:0:7}: $reason"
  app_log || true
  if [ "$target" = "$current" ]; then
    say "THE SITE IS DOWN, and there is no other commit to go back to. If $ROOT/.env was edited: fix it and run update.sh --apply"
    exit 1
  fi
  echo "$target" >"$ROOT/bad"
  say "going back to ${current:0:7}"
  if start "$target" "$current"; then
    say "back on $current. ${target:0:7} is in $ROOT/bad: not tried again until $ref moves (or: update.sh --apply)"
  else
    say "THE SITE IS DOWN: going back to ${current:0:7} failed too ($reason). See: compose.sh logs app"
  fi
  exit 1
}
main "$@"; exit
