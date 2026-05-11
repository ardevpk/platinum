#!/usr/bin/env bash
# DaytoNah E2E test: create sandbox → wait running → exec → verify output → delete → verify 404.
# Designed to run on the host or remote (set DNAH_API_URL).

set -euo pipefail
API="${DNAH_API_URL:-http://127.0.0.1:3000}"
TOKEN="${DNAH_TOKEN:-dev_admin_token_change_me}"
TPL="${DNAH_TEMPLATE:-dnah-base}"

ok()   { printf "\033[32m✓\033[0m %s\n" "$*"; }
err()  { printf "\033[31m✗\033[0m %s\n" "$*"; exit 1; }
log()  { printf "\033[36m▶\033[0m %s\n" "$*"; }

H="-H Authorization:Bearer\ ${TOKEN} -H Content-Type:application/json"

log "0/6 health"
curl -fsS "${API}/health" >/dev/null && ok "API healthy"

log "1/6 ensure template '${TPL}' is registered"
TPL_LIST=$(curl -fsS "${API}/v1/templates" -H "Authorization: Bearer ${TOKEN}")
if ! echo "$TPL_LIST" | grep -q "\"name\":\"${TPL}\""; then
  err "template '${TPL}' not found — register it first"
fi
ok "template '${TPL}' present"

log "2/6 create sandbox"
SBX_RESP=$(curl -fsS -X POST "${API}/v1/sandboxes" \
  -H "Authorization: Bearer ${TOKEN}" -H "Content-Type: application/json" \
  -d "{\"template\":\"${TPL}\",\"cpu\":1,\"ram_mb\":512}")
SBX_ID=$(echo "$SBX_RESP" | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
[ -n "$SBX_ID" ] || err "no sandbox id in: $SBX_RESP"
ok "created $SBX_ID"

log "3/6 wait for state=running (max 20s)"
START=$(date +%s)
for i in $(seq 1 20); do
  STATE=$(curl -fsS "${API}/v1/sandboxes/${SBX_ID}" -H "Authorization: Bearer ${TOKEN}" | \
    python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])')
  if [ "$STATE" = "running" ]; then
    ELAPSED=$(($(date +%s) - START))
    ok "running after ${ELAPSED}s"
    break
  fi
  if [ "$STATE" = "failed-start" ] || [ "$STATE" = "failed-provision" ]; then
    err "sandbox entered $STATE"
  fi
  sleep 1
done
[ "$STATE" = "running" ] || err "never reached running (last state: $STATE)"

log "4/6 exec uname -a"
EXEC_RESP=$(curl -fsS -X POST "${API}/v1/sandboxes/${SBX_ID}/exec" \
  -H "Authorization: Bearer ${TOKEN}" -H "Content-Type: application/json" \
  -d '{"cmd":["uname","-a"]}')
echo "$EXEC_RESP" | grep -q 'Linux' || err "exec didn't return Linux output: $EXEC_RESP"
ok "exec uname returned Linux output"

log "5/6 exec sh -c 'echo + cat /etc/os-release'"
EXEC_RESP=$(curl -fsS -X POST "${API}/v1/sandboxes/${SBX_ID}/exec" \
  -H "Authorization: Bearer ${TOKEN}" -H "Content-Type: application/json" \
  --data-binary '{"cmd":["sh","-c","echo dnah-e2e-marker; cat /etc/os-release | head -1"]}')
echo "$EXEC_RESP" | grep -q 'dnah-e2e-marker' || err "exec marker missing: $EXEC_RESP"
echo "$EXEC_RESP" | grep -q 'Alpine' || err "exec OS release missing: $EXEC_RESP"
ok "exec shell returned expected output"

log "6/6 delete + verify 404"
curl -fsS -X DELETE "${API}/v1/sandboxes/${SBX_ID}" \
  -H "Authorization: Bearer ${TOKEN}" >/dev/null
sleep 4
CODE=$(curl -sS -o /dev/null -w '%{http_code}' \
  "${API}/v1/sandboxes/${SBX_ID}" -H "Authorization: Bearer ${TOKEN}")
[ "$CODE" = "404" ] || err "expected 404 after delete, got $CODE"
ok "deleted (404 confirmed)"

echo ""
echo "════════════════════════════════════════════════════"
echo " ✅ DaytoNah E2E PASS"
echo "    sandbox: $SBX_ID"
echo "    boot time: ${ELAPSED}s"
echo "════════════════════════════════════════════════════"
