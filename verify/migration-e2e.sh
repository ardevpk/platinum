#!/usr/bin/env bash
# E2E: live-migrate a sandbox between two hosts.
set -uo pipefail
API=${DNAH_API_URL:-http://127.0.0.1:3000}
TOKEN=${DNAH_TOKEN:-dev_admin_token_change_me}
H="Authorization: Bearer $TOKEN"; J="Content-Type: application/json"

run_sql() {
  PGPASSWORD=devpass_change_me psql -h 127.0.0.1 -U daytonah_admin -d daytonah -tAc "$1"
}

# Bump capacity on all healthy hosts
run_sql "UPDATE hosts SET cpu_total=200, cpu_allocated=0, ram_allocated_mb=0 WHERE last_heartbeat > NOW()-INTERVAL '20 seconds';" >/dev/null
sleep 1

echo "=== healthy hosts ==="
PGPASSWORD=devpass_change_me psql -h 127.0.0.1 -U daytonah_admin -d daytonah \
  -c "SELECT id, metadata, EXTRACT(EPOCH FROM NOW()-last_heartbeat)::int AS hb FROM hosts WHERE last_heartbeat > NOW()-INTERVAL '20 seconds';"

echo
echo "=== create sandbox (anywhere) ==="
ID=$(curl -fsS -X POST "$API/v1/sandboxes" -H "$H" -H "$J" -d '{"template":"dnah-base","ram_mb":256,"cpu":1,"disk_gb":1}' | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
for i in $(seq 1 200); do
  R=$(curl -fsS "$API/v1/sandboxes/$ID" -H "$H")
  STATE=$(echo "$R" | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])')
  [ "$STATE" = "running" ] && break
  sleep 0.05
done
SRC=$(echo "$R" | python3 -c 'import json,sys;print(json.load(sys.stdin)["hostId"])')
SRC_IP=$(echo "$R" | python3 -c 'import json,sys;print(json.load(sys.stdin)["internalIp"])')
echo "id=$ID  src=$SRC  ip=$SRC_IP  state=$STATE"

# Pick any OTHER fresh host as the target
TGT=$(run_sql "SELECT id FROM hosts WHERE last_heartbeat > NOW()-INTERVAL '20 seconds' AND id != '$SRC' ORDER BY last_heartbeat DESC LIMIT 1;")
[ -z "$TGT" ] && { echo "no other host — run multi-host-sim.sh first"; curl -fsS -X DELETE "$API/v1/sandboxes/$ID" -H "$H" >/dev/null; exit 1; }
echo "tgt=$TGT"

MARKER="migration-marker-$(date +%s)"
echo -n "$MARKER" | curl -fsS -X PUT "$API/v1/sandboxes/$ID/files?path=/root/marker.txt" -H "$H" --data-binary @-
echo

echo
echo "=== migrate $SRC → $TGT ==="
T1=$(date +%s%N)
RESP=$(curl -sS -X POST "$API/v1/sandboxes/$ID/migrate" -H "$H" -H "$J" -d "{\"target_host_id\":\"$TGT\"}")
T2=$(date +%s%N)
echo "took $(( (T2-T1)/1000000 ))ms"
echo "response: $RESP"

INFO2=$(curl -fsS "$API/v1/sandboxes/$ID" -H "$H")
NEW_HOST=$(echo "$INFO2" | python3 -c 'import json,sys;print(json.load(sys.stdin)["hostId"])')
NEW_IP=$(echo "$INFO2" | python3 -c 'import json,sys;print(json.load(sys.stdin)["internalIp"])')
NEW_STATE=$(echo "$INFO2" | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])')
echo "after: host=$NEW_HOST  ip=$NEW_IP  state=$NEW_STATE"
echo "moved to target? $([ "$NEW_HOST" = "$TGT" ] && echo YES || echo NO)"
echo "ip preserved?    $([ "$NEW_IP" = "$SRC_IP" ] && echo YES || echo NO)"

sleep 3
echo
echo "=== marker file via new host ==="
GOT=$(curl -fsS "$API/v1/sandboxes/$ID/files?path=/root/marker.txt" -H "$H" || echo "(unreachable)")
echo "expected: $MARKER"
echo "got:      $GOT"
echo "match:    $([ "$MARKER" = "$GOT" ] && echo YES || echo NO)"

curl -fsS -X DELETE "$API/v1/sandboxes/$ID" -H "$H" >/dev/null 2>&1 || true
echo "done"
