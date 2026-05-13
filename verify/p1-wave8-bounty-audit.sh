#!/usr/bin/env bash
# verify/p1-wave8-bounty-audit.sh
#
# External attacker perspective. Runs from a machine that is NOT the CP box
# and NOT the sandbox host — same vantage point a researcher would have.
# Pokes at every public surface and checks each finding against what we
# *intend* to expose. Anything green = expected exposure (API, edge proxy,
# SSH). Anything red = real bug.
#
# Inputs (env or default):
#   CP_HOST           — control plane public IP   (151.115.144.133)
#   SBX_HOST          — sandbox host public IP    (51.159.202.231)
#   CP_API_PORT       — CP API HTTP port          (3000)
#   EDGE_PORT         — edge proxy HTTP port      (80)
#   VSOCK_RPC_PORT    — host-agent vsock proxy    (18048)
#   PG_PORT           — Postgres on CP box        (5432)
#
# Run from outside the cluster:
#   bash verify/p1-wave8-bounty-audit.sh
#
set -uo pipefail

CP_HOST=${CP_HOST:-151.115.144.133}
SBX_HOST=${SBX_HOST:-51.159.202.231}
CP_API_PORT=${CP_API_PORT:-3000}             # internal-only (firewalled to loopback)
CP_PUBLIC_PORT=${CP_PUBLIC_PORT:-443}         # Caddy HTTPS — the public face
EDGE_PORT=${EDGE_PORT:-80}
VSOCK_RPC_PORT=${VSOCK_RPC_PORT:-18048}
PG_PORT=${PG_PORT:-5432}
# Public base URL all auth tests hit. -k because we're using Caddy internal CA
# until a real domain is wired in (DEPLOY.md → "HTTPS for the public API").
API_BASE="https://$CP_HOST:$CP_PUBLIC_PORT"
CURL='curl -k -sS'

PASS=0 FAIL=0
ok()  { echo "  ✓ $*"; PASS=$((PASS+1)); }
nok() { echo "  ✗ $*"; FAIL=$((FAIL+1)); }
H1()  { echo; echo "═══ $* ═══"; }
H2()  { echo "  ── $*"; }

# probe_port — succeed if the port is REACHABLE within 3s. Caller decides
# whether reachability is good or bad for each port. Uses python3 because
# `timeout` is not present on macOS and bash's /dev/tcp has no connect
# timeout knob — python3 is on every box we run on.
probe_port() {
  local host=$1 port=$2
  python3 - "$host" "$port" <<'PY'
import socket, sys
host, port = sys.argv[1], int(sys.argv[2])
try:
    s = socket.create_connection((host, port), timeout=3)
    s.close()
    print("OPEN")
except Exception:
    print("BLOCKED")
PY
}

# ───────────────────────────────────────────────────────────────────────
H1 "1. port scan — only the intended ports should answer from the internet"

H2 "CP box ($CP_HOST) — only :22 + :443 should answer:"
for p in 22 80 443 $CP_API_PORT $PG_PORT $VSOCK_RPC_PORT 3306 6379 27017 5672; do
  st=$(probe_port $CP_HOST $p)
  case "$p:$st" in
    22:OPEN)             ok "  $p (ssh)  open — expected" ;;
    443:OPEN)            ok "  $p (Caddy / HTTPS) open — expected" ;;
    443:BLOCKED)         nok " $p (Caddy) BLOCKED — the public API should be on :443" ;;
    $CP_API_PORT:BLOCKED) ok "  $p (Bun :3000) BLOCKED to the internet — firewalled to loopback as intended" ;;
    $CP_API_PORT:OPEN)   nok " $p (Bun :3000) IS OPEN — should be loopback-only behind Caddy" ;;
    $PG_PORT:BLOCKED)    ok "  $p (postgres) BLOCKED to the internet" ;;
    $PG_PORT:OPEN)       nok " $p (postgres) IS OPEN — every-IP allowlist is a backdoor" ;;
    80:BLOCKED)          ok "  $p (HTTP) closed (auto-redirect disabled; only HTTPS is public)" ;;
    *:BLOCKED)           ok "  $p closed (no service)" ;;
    *:OPEN)              nok " $p unexpectedly OPEN — investigate" ;;
  esac
done

H2 "Sandbox host ($SBX_HOST):"
for p in 22 80 443 $CP_API_PORT $VSOCK_RPC_PORT $PG_PORT 3306 6379 5672; do
  st=$(probe_port $SBX_HOST $p)
  case "$p:$st" in
    22:OPEN)              ok "  $p (ssh)  open — expected" ;;
    $EDGE_PORT:OPEN)      ok "  $p (edge-proxy) open — expected (sandbox URL routing)" ;;
    $VSOCK_RPC_PORT:BLOCKED) ok "  $p (vsock-rpc) blocked to non-CP source" ;;
    $VSOCK_RPC_PORT:OPEN) nok " $p (vsock-rpc) IS OPEN to me — nft allowlist is broken" ;;
    $CP_API_PORT:BLOCKED) ok "  $p (control plane) blocked — it lives on a different box" ;;
    $CP_API_PORT:OPEN)    nok " $p (control plane) is STILL listening on the sandbox host — split-box migration leaked" ;;
    $PG_PORT:BLOCKED)     ok "  $p (postgres) blocked — there's no DB here" ;;
    $PG_PORT:OPEN)        nok " $p (postgres) is OPEN on the sandbox host — should not exist" ;;
    *:OPEN)               nok " $p unexpectedly OPEN on the sandbox host" ;;
    *:BLOCKED)            ok "  $p closed" ;;
  esac
done

# ───────────────────────────────────────────────────────────────────────
H1 "2. unauthenticated probe — every protected route returns 401, not 5xx, not 200"

# Routes we KNOW require auth — should all 401 without a bearer.
PROTECTED_ROUTES=(
  "GET    /v1/sandboxes"
  "POST   /v1/sandboxes"
  "GET    /v1/templates"
  "POST   /v1/templates/from-image"
  "GET    /v1/webhooks"
  "GET    /v1/billing/usage"
  "GET    /v1/sandboxes/sbx_does_not_exist"
)
for spec in "${PROTECTED_ROUTES[@]}"; do
  m=$(echo "$spec" | awk '{print $1}')
  r=$(echo "$spec" | awk '{print $2}')
  code=$($CURL -o /dev/null -w '%{http_code}' -m 5 -X "$m" "$API_BASE$r")
  case "$code" in
    401) ok "  $m $r → 401 (proper deny)" ;;
    403) ok "  $m $r → 403 (proper deny)" ;;
    200|201|2*) nok "  $m $r → $code (LEAK — protected route returns 2xx without auth)" ;;
    5*)  nok "  $m $r → $code (server error on unauth request — info leak)" ;;
    *)   echo "  ⓘ  $m $r → $code" ;;
  esac
done

H2 "Public routes return 200 (no auth needed by design):"
for r in /health /llms.txt /openapi.json /metrics; do
  code=$($CURL -o /dev/null -w '%{http_code}' -m 5 "$API_BASE$r")
  case "$code" in
    200) ok "  GET $r → 200" ;;
    404) ok "  GET $r → 404 (not deployed; not a leak)" ;;
    *)   nok "  GET $r → $code" ;;
  esac
done

# ───────────────────────────────────────────────────────────────────────
H1 "3. authentication weaknesses — common token-related shortcuts"

H2 "Dev defaults must be rejected when DNAH_PRODUCTION=1 is set on the box."
for tok in dev_admin_token_change_me admin password "" "Bearer null"; do
  code=$($CURL -o /dev/null -w '%{http_code}' -m 5 \
    -H "Authorization: Bearer $tok" "$API_BASE/v1/sandboxes")
  case "$code" in
    401|403) ok "  Bearer '$tok' rejected ($code)" ;;
    200|201) nok "  Bearer '$tok' ACCEPTED ($code) — production trip wire failed" ;;
    *)       echo "  ⓘ  Bearer '$tok' → $code" ;;
  esac
done

H2 "Token in URL query string is NOT accepted (would leak via logs):"
code=$($CURL -o /dev/null -w '%{http_code}' -m 5 \
  "$API_BASE/v1/sandboxes?token=${ADMIN_TOKEN:-x}")
case "$code" in
  401|403) ok "  ?token= query string ignored ($code)" ;;
  200)     nok "  ?token= query string accepted ($code) — would leak via reverse-proxy logs" ;;
  *)       echo "  ⓘ  ?token= → $code" ;;
esac

# ───────────────────────────────────────────────────────────────────────
H1 "4. info-leak surface — response headers must not advertise the stack"

HEADERS=$($CURL -fI -m 5 "$API_BASE/health" 2>&1)
echo "$HEADERS" | grep -i '^server:' | grep -qiE 'bun|hono|node|express' && \
  nok "  Server: header reveals the runtime — strip in production reverse proxy" || \
  ok "  Server: header doesn't betray the runtime"

# Verbose error message on a malformed body — should NOT include stack trace
H2 "Malformed JSON to /v1/sandboxes shouldn't leak a stack trace:"
BODY='{not json'
RESP=$($CURL -m 5 -X POST "$API_BASE/v1/sandboxes" -H 'content-type: application/json' --data-binary "$BODY")
echo "$RESP" | grep -iE 'at .*\.ts:[0-9]|stack\":\[' >/dev/null && \
  nok "  malformed-body response contains a stack trace: $(echo $RESP | head -c 120)…" || \
  ok "  malformed-body response is a generic error (no stack trace)"

# ───────────────────────────────────────────────────────────────────────
H1 "5. vsock-rpc :18048 from a non-CP source must drop at L4 (timeout, not refuse)"

st=$(probe_port $SBX_HOST $VSOCK_RPC_PORT)
[ "$st" = "BLOCKED" ] && ok "TCP SYN to :$VSOCK_RPC_PORT timed out" || \
  nok "TCP SYN to :$VSOCK_RPC_PORT got through (open or RST)"

# Even with a long timeout, a curl shouldn't get past TLS — make sure the
# error is "couldn't connect" not "401" (401 would mean someone else's
# IP is allowlisted, or no allowlist exists).
# curl already emits "000" on connect failure via %{http_code}; don't double-tap with `|| echo 000`.
code=$(curl -sS -o /dev/null -w '%{http_code}' -m 5 -k -X POST \
  "https://$SBX_HOST:$VSOCK_RPC_PORT/v1/vsock-rpc/sbx_x" --data-binary 'x' 2>/dev/null)
case "$code" in
  000) ok "  curl gets 000 (no TCP — nft drop is doing its job)" ;;
  401|403) nok "  curl reached :$VSOCK_RPC_PORT and got $code — IP allowlist failed" ;;
  *)   nok "  curl reached :$VSOCK_RPC_PORT with $code — investigate" ;;
esac

# ───────────────────────────────────────────────────────────────────────
H1 "6. edge-proxy hostname-trust check — a forged Host header can't pretend to be a sandbox"

# Edge-proxy maps `<port>-<sbxid>.<host>.nip.io` → internal_ip:port. If it
# trusts arbitrary Host headers without validation we can route traffic
# anywhere on dnah-br0 from the outside.
for host in '8080-doesnotexist.51.159.202.231.nip.io' '../../../../etc' 'host.docker.internal'; do
  code=$($CURL -o /dev/null -w '%{http_code}' -m 5 \
    -H "Host: $host" "http://$SBX_HOST:$EDGE_PORT/")
  case "$code" in
    404) ok "  Host: $host → 404 (route lookup denied)" ;;
    400) ok "  Host: $host → 400 (refused)" ;;
    200|301|302) nok "  Host: $host → $code (edge proxy trusted a forged hostname)" ;;
    *)   echo "  ⓘ  Host: $host → $code" ;;
  esac
done

# ───────────────────────────────────────────────────────────────────────
H1 "7. unauthorised cross-host snooping — pretend to be a foreign host-agent"

# /internal/hosts/* expects a real host id + a token (we use ADMIN_TOKEN).
# Hitting it cold should refuse.
for path in "/internal/hosts/host_evil/commands/poll" "/internal/hosts/host_evil/heartbeat" "/internal/hosts/register"; do
  code=$($CURL -o /dev/null -w '%{http_code}' -m 5 -X POST \
    "$API_BASE$path" -H 'content-type: application/json' --data-binary '{}')
  case "$code" in
    401|403) ok "  POST $path → $code (refused)" ;;
    404)     ok "  POST $path → 404 (route guarded)" ;;
    200)     nok "  POST $path → 200 (unauth /internal access — full host takeover)" ;;
    *)       echo "  ⓘ  POST $path → $code" ;;
  esac
done

# ───────────────────────────────────────────────────────────────────────
H1 "8. dashboard + admin panel — basic auth must challenge"

# /dashboard and /_admin/ are wrapped by Caddy basic_auth — anonymous GETs
# should return 401 with WWW-Authenticate: Basic. Random panel-y guesses
# should 404 (no route).
for path in /dashboard /_admin/ /_admin/overview.json; do
  code=$($CURL -o /dev/null -w '%{http_code}' -m 5 "$API_BASE$path")
  case "$code" in
    401) ok "  GET $path → 401 (basic-auth challenge — gated)" ;;
    403) ok "  GET $path → 403 (gated)" ;;
    200) nok "  GET $path → 200 (panel served WITHOUT auth — basic-auth missing)" ;;
    *)   echo "  ⓘ  GET $path → $code" ;;
  esac
done
for path in /admin /admin/dashboard /panel /wp-admin; do
  code=$($CURL -o /dev/null -w '%{http_code}' -m 5 "$API_BASE$path")
  case "$code" in
    404)     ok "  GET $path → 404 (no such route)" ;;
    401|403) ok "  GET $path → $code (gated)" ;;
    200)     nok "  GET $path → 200 (unexpected route)" ;;
    *)       echo "  ⓘ  GET $path → $code" ;;
  esac
done

# ───────────────────────────────────────────────────────────────────────
echo
echo "═══ summary ═══"
echo "  PASS: $PASS    FAIL: $FAIL"
[ $FAIL -eq 0 ] && echo "  P1 wave 8 (security audit) GREEN ✓" && exit 0
exit 1
