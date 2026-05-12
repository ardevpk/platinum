#!/usr/bin/env bash
# E2E: stop/start lifecycle preserves identity (id, ip, files).
set -uo pipefail
API=${DNAH_API_URL:-http://127.0.0.1:3000}
TOKEN=${DNAH_TOKEN:-dev_admin_token_change_me}
H="Authorization: Bearer $TOKEN"; J="Content-Type: application/json"

ID=$(curl -fsS -X POST "$API/v1/sandboxes" -H "$H" -H "$J" -d '{"template":"dnah-base","ram_mb":256,"cpu":1,"disk_gb":1}' | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
sleep 2
IP=$(curl -fsS "$API/v1/sandboxes/$ID" -H "$H" | python3 -c 'import json,sys;print(json.load(sys.stdin)["internalIp"])')
echo "sandbox: $ID @ $IP"

MARKER="dnah-marker-$(date +%s)"
echo -n "$MARKER" | curl -fsS -X PUT "$API/v1/sandboxes/$ID/files?path=/root/marker.txt" -H "$H" --data-binary @-
echo

echo "=== STOP ==="
T1=$(date +%s%N)
curl -fsS -X POST "$API/v1/sandboxes/$ID/stop" -H "$H"
echo
for i in $(seq 1 200); do
  R=$(curl -fsS "$API/v1/sandboxes/$ID" -H "$H")
  S=$(echo "$R" | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])')
  [ "$S" = "stopped" ] && break
  if [ "$S" = "running" ]; then
    ERR=$(echo "$R" | python3 -c 'import json,sys;print(json.load(sys.stdin).get("errorMessage","")) ')
    [ -n "$ERR" ] && { echo "stop errored: $ERR"; break; }
  fi
  sleep 0.05
done
T2=$(date +%s%N)
echo "stop took $(( (T2-T1)/1000000 ))ms, state=$S"

[ "$S" != "stopped" ] && { curl -fsS -X DELETE "$API/v1/sandboxes/$ID" -H "$H" >/dev/null; exit 1; }

echo
echo "=== START ==="
T1=$(date +%s%N)
curl -fsS -X POST "$API/v1/sandboxes/$ID/start" -H "$H"
echo
for i in $(seq 1 400); do
  R=$(curl -fsS "$API/v1/sandboxes/$ID" -H "$H")
  S=$(echo "$R" | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])')
  [ "$S" = "running" ] || [ "$S" = "failed-start" ] && break
  sleep 0.05
done
T2=$(date +%s%N)
echo "start took $(( (T2-T1)/1000000 ))ms, state=$S"

INFO2=$(curl -fsS "$API/v1/sandboxes/$ID" -H "$H")
IP2=$(echo "$INFO2" | python3 -c 'import json,sys;print(json.load(sys.stdin)["internalIp"])')
echo "ip after resume: $IP2 (was $IP)  same=$([ "$IP" = "$IP2" ] && echo YES || echo NO)"

echo "marker file:"
sleep 1
GOT=$(curl -fsS "$API/v1/sandboxes/$ID/files?path=/root/marker.txt" -H "$H")
echo "  expected: $MARKER"
echo "  got:      $GOT"
echo "  match:    $([ "$MARKER" = "$GOT" ] && echo YES || echo NO)"

curl -fsS -X DELETE "$API/v1/sandboxes/$ID" -H "$H" >/dev/null
