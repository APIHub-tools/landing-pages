#!/usr/bin/env bash
# One purchase in test mode through the public address, then the order in the buyers list: the name, the
# certificate, Caddy, the app and the database in one command. It refuses to run when the service is live.
# The test order shows under «בדיקות» in the buyers list and is deleted after 30 days.
#   smoke.sh        on the server
#   smoke.sh -k     arguments go to every curl (-k accepts the test certificate of DOMAIN=localhost)
set -euo pipefail
export ROOT="${ROOT:-/opt/course}"
compose() { "$ROOT/repo/deploy/compose.sh" "$@"; }
fail() { echo "FAILED: $*" >&2; exit 1; }
CURL=(curl -sS --max-time 20 "$@")

# The addresses and the catalogue as the running app has them.
public="$(compose exec -T app printenv PUBLIC_URL)"
admin="$(compose exec -T app printenv ADMIN_URL)"
product="$(compose exec -T app node -p 'Object.keys(JSON.parse(fs.readFileSync("products.json", "utf8")))[0]')"
revision="$(git -C "$ROOT/repo" rev-parse HEAD)"

health="$("${CURL[@]}" "$public/healthz")" || fail "$public/healthz does not answer"
case "$health" in *'"ok":true'*"\"revision\":\"$revision\""*) ;; *) fail "healthz answered $health, the checkout is $revision" ;; esac
case "$health" in *'"mode":"test"'*) ;; *) fail "the service is live: this check buys in test mode only" ;; esac
echo "ok  healthz       $health"

got="$("${CURL[@]}" -o /dev/null -w '%{http_code} %{content_type}' "$public/")"
case "$got" in '200 text/html'*) ;; *) fail "the sale page answered $got" ;; esac
echo "ok  sale page     $got"

got="$("${CURL[@]}" -o /dev/null -w '%{http_code} %{redirect_url}' "http://${public#https://}/")"
case "$got" in "308 $public/") ;; *) fail "http did not go to https: $got" ;; esac
echo "ok  http          $got"

email="smoke-$(date +%s)-$$@example.com"
got="$("${CURL[@]}" -X POST "$public/checkout" -H "origin: $public" -H 'content-type: application/json' \
  -d "{\"product\":\"$product\",\"name\":\"Smoke check\",\"email\":\"$email\",\"phone\":\"0501234567\",\"terms\":true,\"back\":\"$public/\"}")"
pay="$(printf '%s' "$got" | sed -n 's/.*"url":"\([^"]*\)".*/\1/p')"
case "$pay" in "$public/test-pay?"*) ;; *) fail "checkout answered $got" ;; esac
got="$("${CURL[@]}" -X POST -o /dev/null -w '%{http_code} %{redirect_url}' "$pay")"
case "$got" in "302 $public/thanks/?"*) ;; *) fail "the test payment answered $got" ;; esac
got="$("${CURL[@]}" "$public/order?${pay#*\?}")"
case "$got" in *'"status":"paid"'*) ;; *) fail "the order is not paid: $got" ;; esac
echo "ok  purchase      $email $(printf '%s' "$got" | grep -o '"status":"paid"')"

got="$("${CURL[@]}" -o /dev/null -w '%{http_code}' "$admin/admin")"
[ "$got" = 401 ] || fail "the buyers list without a password answered $got, not 401"
# The password goes to curl on its input, so it is never on a command line.
got="$(compose exec -T app printenv ADMIN_PASSWORD | sed 's/[\\"]/\\&/g; s/.*/user = "smoke:&"/' | "${CURL[@]}" -K - "$admin/admin.csv?show=all")"
case "$got" in *"$email"*) ;; *) fail "the order is not in $admin/admin.csv" ;; esac
echo "ok  buyers list   401 without the password, the order is in admin.csv with it"

got="$("${CURL[@]}" -o /dev/null -w '%{http_code}' "$public/admin")"
[ "$got" = 404 ] || fail "$public/admin answered $got, not 404"
echo "ok  public port   /admin is $got"
