#!/usr/bin/env bash
# E2E: ONE sandbox exposing MULTIPLE ports simultaneously.

set -euo pipefail
API="${DNAH_API_URL:-http://127.0.0.1:3000}"
TOKEN="${DNAH_TOKEN:-dev_admin_token_change_me}"
TPL="${DNAH_TEMPLATE:-dnah-base}"
ok()  { printf "\033[32m✓\033[0m %s\n" "$*"; }
err() { printf "\033[31m✗\033[0m %s\n" "$*"; exit 1; }
log() { printf "\033[36m▶\033[0m %s\n" "$*"; }
H="Authorization: Bearer ${TOKEN}"; J="Content-Type: application/json"

log "1/6 create sandbox"
SBX=$(curl -fsS -X POST "${API}/v1/sandboxes" -H "$H" -H "$J" -d "{\"template\":\"${TPL}\",\"ram_mb\":768}" \
  | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
ok "$SBX"

log "2/6 wait running"
for i in $(seq 1 25); do
  STATE=$(curl -fsS "${API}/v1/sandboxes/${SBX}" -H "$H" | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])')
  [ "$STATE" = "running" ] && break; sleep 1
done
[ "$STATE" = "running" ] || err "no running ($STATE)"
ok "running"

log "3/6 start THREE distinct http servers in sandbox (ports 8000, 9000, 7777)"
curl -fsS -X POST "${API}/v1/sandboxes/${SBX}/exec" -H "$H" -H "$J" \
  --data-binary '{"cmd":["sh","-c","cd /tmp; for P in 8000 9000 7777; do mkdir -p $P; echo MARKER-PORT-$P > $P/index.html; (cd $P && nohup python3 -m http.server $P >/tmp/s$P.log 2>&1 &); done; sleep 1; wget -qO- http://127.0.0.1:8000 && echo; wget -qO- http://127.0.0.1:9000 && echo; wget -qO- http://127.0.0.1:7777"]}' \
  | python3 -c 'import json,sys;print(json.load(sys.stdin)["result"]["stdout"])' | tee /tmp/dnah-multiport-self.out
grep -q MARKER-PORT-8000 /tmp/dnah-multiport-self.out || err "8000 not up"
grep -q MARKER-PORT-9000 /tmp/dnah-multiport-self.out || err "9000 not up"
grep -q MARKER-PORT-7777 /tmp/dnah-multiport-self.out || err "7777 not up"
ok "all 3 servers responding inside sandbox"

log "4/6 expose all three (public:true) and fetch each through public URL"
for PORT in 8000 9000 7777; do
  EXP=$(curl -fsS -X POST "${API}/v1/sandboxes/${SBX}/expose" -H "$H" -H "$J" -d "{\"port\":${PORT},\"public\":true}")
  URL=$(echo "$EXP" | python3 -c 'import json,sys;print(json.load(sys.stdin)["url"])')
  sleep 0.4
  B=$(curl -fsS -m 6 "$URL")
  [ "$B" = "MARKER-PORT-${PORT}" ] || err "port $PORT body mismatch: '$B' (URL: $URL)"
  ok "port $PORT → $URL → '$B'"
done

log "5/6 verify isolation: port 5555 (not started) returns 404 via edge"
EXP5=$(curl -fsS -X POST "${API}/v1/sandboxes/${SBX}/expose" -H "$H" -H "$J" -d '{"port":5555,"public":true}')
URL5=$(echo "$EXP5" | python3 -c 'import json,sys;print(json.load(sys.stdin)["url"])')
sleep 0.4
CODE=$(curl -sS -o /dev/null -w '%{http_code}' -m 5 "$URL5")
# edge proxy will get 502 because nothing's listening (or 404 from edge if exposed_ports filter excludes it — but expose adds it)
# Either way, NOT 200 (since no server)
[ "$CODE" != "200" ] || err "5555 returned 200 with no server??"
ok "port 5555 with no server → $CODE (not 200, isolation confirmed)"

log "6/6 cleanup"
curl -fsS -X DELETE "${API}/v1/sandboxes/${SBX}" -H "$H" >/dev/null
ok "deleted"

echo ""
echo "════════════════════════════════════════════════════"
echo " ✅ multi-port E2E PASS — 3 ports concurrent on 1 sandbox"
echo "════════════════════════════════════════════════════"
