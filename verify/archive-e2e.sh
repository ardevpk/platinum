#!/usr/bin/env bash
# E2E: archive a stopped sandbox, unarchive on start, identity preserved.
set -uo pipefail
API=${DNAH_API_URL:-http://127.0.0.1:3000}
TOKEN=${DNAH_TOKEN:-dev_admin_token_change_me}
H="Authorization: Bearer $TOKEN"; J="Content-Type: application/json"

ID=$(curl -fsS -X POST "$API/v1/sandboxes" -H "$H" -H "$J" -d '{"template":"dnah-base","ram_mb":512,"cpu":1,"disk_gb":1}' | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
for i in $(seq 1 200); do
  S=$(curl -fsS "$API/v1/sandboxes/$ID" -H "$H" | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])')
  [ "$S" = "running" ] && break; sleep 0.05
done
IP=$(curl -fsS "$API/v1/sandboxes/$ID" -H "$H" | python3 -c 'import json,sys;print(json.load(sys.stdin)["internalIp"])')
echo "created: $ID @ $IP"

MARKER="archive-marker-$(date +%s)"
echo -n "$MARKER" | curl -fsS -X PUT "$API/v1/sandboxes/$ID/files?path=/root/m.txt" -H "$H" --data-binary @-
echo

echo "=== stop ==="
curl -fsS -X POST "$API/v1/sandboxes/$ID/stop" -H "$H"
echo
for i in $(seq 1 200); do
  S=$(curl -fsS "$API/v1/sandboxes/$ID" -H "$H" | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])')
  [ "$S" = "stopped" ] && break; sleep 0.05
done
echo "state=$S"

echo
echo "=== disk usage BEFORE archive ==="
ssh daytonah-host-01 "sudo du -sh /var/dnah/data/vms/$ID 2>/dev/null"

echo
echo "=== archive ==="
T1=$(date +%s%N)
curl -fsS -X POST "$API/v1/sandboxes/$ID/archive" -H "$H"
echo
for i in $(seq 1 200); do
  S=$(curl -fsS "$API/v1/sandboxes/$ID" -H "$H" | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])')
  [ "$S" = "archived" ] && break
  [ "$S" = "stopped" ] && { echo "archive failed (back to stopped)"; break; }
  sleep 0.05
done
T2=$(date +%s%N)
echo "archive: $(( (T2-T1)/1000000 ))ms, state=$S"

echo
echo "=== disk usage AFTER archive ==="
ssh daytonah-host-01 "sudo du -sh /var/dnah/data/vms/$ID 2>/dev/null || echo '(hot dir gone)'; sudo ls -lh /var/dnah/data/archive/$ID.tar.zst 2>/dev/null"

echo
echo "=== start (auto-unarchive) ==="
T1=$(date +%s%N)
curl -fsS -X POST "$API/v1/sandboxes/$ID/start" -H "$H"
echo
for i in $(seq 1 1200); do  # up to 60s poll for unarchive+start
  S=$(curl -fsS "$API/v1/sandboxes/$ID" -H "$H" | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])')
  [ "$S" = "running" ] || [ "$S" = "failed-start" ] && break
  sleep 0.05
done
T2=$(date +%s%N)
echo "start: $(( (T2-T1)/1000000 ))ms, state=$S"

IP2=$(curl -fsS "$API/v1/sandboxes/$ID" -H "$H" | python3 -c 'import json,sys;print(json.load(sys.stdin)["internalIp"])')
echo "ip after restart: $IP2 (was $IP), same=$([ "$IP" = "$IP2" ] && echo YES || echo NO)"

# Wait for invm-agent inside the unarchived VM to be reachable (gives net + sshd a few s).
for i in $(seq 1 60); do
  PING=$(curl -fsS -X POST "$API/v1/sandboxes/$ID/exec" -H "$H" -H "$J" --data-binary '{"cmd":["true"]}' 2>/dev/null | python3 -c 'import json,sys;print(json.load(sys.stdin).get("result",{}).get("ok",False))' 2>/dev/null || echo False)
  [ "$PING" = "True" ] && break
  sleep 0.2
done
echo "marker file after archive+unarchive:"
GOT=$(curl -fsS "$API/v1/sandboxes/$ID/files?path=/root/m.txt" -H "$H" || echo "(unreachable)")
echo "  expected: $MARKER"
echo "  got:      $GOT"
echo "  match:    $([ "$MARKER" = "$GOT" ] && echo YES || echo NO)"

curl -fsS -X DELETE "$API/v1/sandboxes/$ID" -H "$H" >/dev/null
echo "done"
