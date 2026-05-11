#!/usr/bin/env bash
# DaytoNah E2E: port exposure. Create sandbox → run http server inside → expose → curl public URL.

set -euo pipefail
API="${DNAH_API_URL:-http://127.0.0.1:3000}"
TOKEN="${DNAH_TOKEN:-dev_admin_token_change_me}"
TPL="${DNAH_TEMPLATE:-dnah-base}"

ok()  { printf "\033[32m✓\033[0m %s\n" "$*"; }
err() { printf "\033[31m✗\033[0m %s\n" "$*"; exit 1; }
log() { printf "\033[36m▶\033[0m %s\n" "$*"; }

H_AUTH="Authorization: Bearer ${TOKEN}"
HJSON="Content-Type: application/json"

log "1/6 create sandbox (768 MB so python3 has room)"
RESP=$(curl -fsS -X POST "${API}/v1/sandboxes" -H "$H_AUTH" -H "$HJSON" \
  -d "{\"template\":\"${TPL}\",\"cpu\":1,\"ram_mb\":768}")
SBX=$(echo "$RESP" | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
ok "created $SBX"

log "2/6 wait for state=running"
for i in $(seq 1 20); do
  STATE=$(curl -fsS "${API}/v1/sandboxes/${SBX}" -H "$H_AUTH" | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])')
  [ "$STATE" = "running" ] && break
  sleep 1
done
[ "$STATE" = "running" ] || err "didn't reach running (got $STATE)"
ok "running"

log "3/6 start python http.server in sandbox"
curl -fsS -X POST "${API}/v1/sandboxes/${SBX}/exec" -H "$H_AUTH" -H "$HJSON" \
  --data-binary '{"cmd":["sh","-c","echo dnah-expose-test-marker-42 > /tmp/index.html; cd /tmp; nohup python3 -m http.server 8000 >/tmp/srv.log 2>&1 & sleep 0.8; wget -qO- http://127.0.0.1:8000"]}' \
  | grep -q dnah-expose-test-marker-42 \
  || err "python http server didn't come up in sandbox"
ok "python http.server responding inside sandbox"

log "4/6 expose port 8000"
EXP=$(curl -fsS -X POST "${API}/v1/sandboxes/${SBX}/expose" -H "$H_AUTH" -H "$HJSON" \
  -d '{"port":8000}')
URL=$(echo "$EXP" | python3 -c 'import json,sys;print(json.load(sys.stdin)["url"])')
[ -n "$URL" ] || err "no URL returned"
ok "URL: $URL"

log "5/6 curl through edge proxy"
BODY=$(curl -fsS -m 10 "$URL")
echo "$BODY" | grep -q dnah-expose-test-marker-42 || err "body missing marker: $BODY"
ok "edge proxy returned sandbox body"

log "6/6 delete + verify 404 on URL"
curl -fsS -X DELETE "${API}/v1/sandboxes/${SBX}" -H "$H_AUTH" >/dev/null
sleep 3
CODE=$(curl -sS -o /dev/null -w '%{http_code}' -m 5 "$URL")
[ "$CODE" = "404" ] || err "expected 404 after delete, got $CODE"
ok "deleted, edge returns 404"

echo ""
echo "════════════════════════════════════════════════════"
echo " ✅ DaytoNah expose E2E PASS"
echo "    sandbox: $SBX"
echo "    public URL: $URL"
echo "════════════════════════════════════════════════════"
