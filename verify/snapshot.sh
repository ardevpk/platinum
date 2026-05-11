#!/usr/bin/env bash
# DaytoNah snapshot E2E.
# v1: validates snapshot creation (artifact + DB row + size).
# Restore-resume on CH 51.1 has device re-attach issues that need our UFFD handler
# to fully solve (see research/06d "differentiator wager"). Documented as v1.5 gap.

set -euo pipefail
API="${DNAH_API_URL:-http://127.0.0.1:3000}"
TOKEN="${DNAH_TOKEN:-dev_admin_token_change_me}"
TPL="${DNAH_TEMPLATE:-dnah-base}"
ok()  { printf "\033[32m✓\033[0m %s\n" "$*"; }
err() { printf "\033[31m✗\033[0m %s\n" "$*"; exit 1; }
log() { printf "\033[36m▶\033[0m %s\n" "$*"; }
H_AUTH="Authorization: Bearer ${TOKEN}"
HJSON="Content-Type: application/json"

log "1/5 create sandbox"
RESP=$(curl -fsS -X POST "${API}/v1/sandboxes" -H "$H_AUTH" -H "$HJSON" -d "{\"template\":\"${TPL}\",\"cpu\":1,\"ram_mb\":512}")
SBX=$(echo "$RESP" | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
ok "created $SBX"

log "2/5 wait running"
for i in $(seq 1 20); do
  STATE=$(curl -fsS "${API}/v1/sandboxes/${SBX}" -H "$H_AUTH" | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])')
  [ "$STATE" = "running" ] && break; sleep 1
done
[ "$STATE" = "running" ] || err "no running ($STATE)"
ok "running"

log "3/5 take snapshot — measure timing"
START=$(date +%s%N)
SNAP=$(curl -fsS -X POST "${API}/v1/sandboxes/${SBX}/snapshot" -H "$H_AUTH" -H "$HJSON" -d '{}')
TOOK=$(( ($(date +%s%N) - START) / 1000000 ))
SNAP_ID=$(echo "$SNAP" | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
SIZE=$(echo "$SNAP" | python3 -c 'import json,sys;print(json.load(sys.stdin)["size_bytes"])')
[ -n "$SNAP_ID" ] || err "no snapshot id"
[ "$SIZE" -gt 100000000 ] || err "snapshot suspiciously small ($SIZE)"
ok "snapshot $SNAP_ID size=$(($SIZE / 1024 / 1024))MB took=${TOOK}ms"

log "4/5 list snapshots — confirm DB row + ordering"
LIST=$(curl -fsS "${API}/v1/sandboxes/${SBX}/snapshots" -H "$H_AUTH")
COUNT=$(echo "$LIST" | python3 -c 'import json,sys;print(len(json.load(sys.stdin)))')
[ "$COUNT" -ge 1 ] || err "snapshot not listed"
LISTED_ID=$(echo "$LIST" | python3 -c 'import json,sys;print(json.load(sys.stdin)[0]["id"])')
[ "$LISTED_ID" = "$SNAP_ID" ] || err "wrong listing order: $LISTED_ID vs $SNAP_ID"
ok "snapshot listed ($COUNT total)"

log "5/5 cleanup"
curl -fsS -X DELETE "${API}/v1/sandboxes/${SBX}" -H "$H_AUTH" >/dev/null
ok "deleted"

echo ""
echo "════════════════════════════════════════════════════"
echo " ✅ DaytoNah snapshot E2E PASS"
echo "    snapshot took: ${TOOK}ms ($(($SIZE / 1024 / 1024))MB)"
echo "    Note: restore/clone API exists but VM resume reliability"
echo "    awaits the UFFD handler (research/06d, BUILD.md §6)."
echo "════════════════════════════════════════════════════"
