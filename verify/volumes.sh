#!/usr/bin/env bash
# E2E: persistent volumes survive sandbox stop/start.

set -euo pipefail
API="${DNAH_API_URL:-http://127.0.0.1:3000}"
TOKEN="${DNAH_TOKEN:-dev_admin_token_change_me}"
TPL="${DNAH_TEMPLATE:-dnah-base}"
ok()  { printf "\033[32m✓\033[0m %s\n" "$*"; }
err() { printf "\033[31m✗\033[0m %s\n" "$*"; exit 1; }
log() { printf "\033[36m▶\033[0m %s\n" "$*"; }
H="Authorization: Bearer ${TOKEN}"
J="Content-Type: application/json"

log "1/7 create 1 GB volume"
V=$(curl -fsS -X POST "${API}/v1/volumes" -H "$H" -H "$J" -d '{"size_gb":1,"mount_path":"/mnt/data"}')
VID=$(echo "$V" | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
ok "created volume $VID"

log "2/7 create sandbox with volume attached"
RESP=$(curl -fsS -X POST "${API}/v1/sandboxes" -H "$H" -H "$J" \
  -d "{\"template\":\"${TPL}\",\"cpu\":1,\"ram_mb\":768,\"volume_ids\":[\"$VID\"]}")
SBX=$(echo "$RESP" | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
ok "created sandbox $SBX with volume"

log "3/7 wait running"
for i in $(seq 1 20); do
  STATE=$(curl -fsS "${API}/v1/sandboxes/${SBX}" -H "$H" | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])')
  [ "$STATE" = "running" ] && break; sleep 1
done
[ "$STATE" = "running" ] || err "no running ($STATE)"
ok "running"

log "4/7 verify /mnt/data is mounted (ext4 on vdb)"
MOUNT=$(curl -fsS -X POST "${API}/v1/sandboxes/${SBX}/exec" -H "$H" -H "$J" \
  --data-binary '{"cmd":["sh","-c","mount | grep /mnt/data; echo --; ls /mnt/data; echo --; df -h /mnt/data | tail -1"]}' \
  | python3 -c 'import json,sys;print(json.load(sys.stdin)["result"]["stdout"])')
echo "$MOUNT"
echo "$MOUNT" | grep -q '/dev/vdb on /mnt/data' || err "vdb not mounted at /mnt/data"
ok "volume mounted as /dev/vdb at /mnt/data"

log "5/7 write data to volume"
curl -fsS -X POST "${API}/v1/sandboxes/${SBX}/exec" -H "$H" -H "$J" \
  --data-binary '{"cmd":["sh","-c","echo dnah-volume-persist-test > /mnt/data/marker.txt; sync; cat /mnt/data/marker.txt"]}' \
  | grep -q dnah-volume-persist-test || err "write to volume failed"
ok "marker written + read back"

log "6/7 delete sandbox; volume should remain"
curl -fsS -X DELETE "${API}/v1/sandboxes/${SBX}" -H "$H" >/dev/null
sleep 3
VSTATE=$(curl -fsS "${API}/v1/volumes/${VID}" -H "$H" | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])')
[ "$VSTATE" = "available" ] || err "volume should be 'available' after sandbox delete, got: $VSTATE"
ok "volume state=available (released from sandbox)"

log "7/7 attach volume to NEW sandbox — should see persisted marker"
RESP2=$(curl -fsS -X POST "${API}/v1/sandboxes" -H "$H" -H "$J" \
  -d "{\"template\":\"${TPL}\",\"cpu\":1,\"ram_mb\":768,\"volume_ids\":[\"$VID\"]}")
SBX2=$(echo "$RESP2" | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
for i in $(seq 1 20); do
  STATE2=$(curl -fsS "${API}/v1/sandboxes/${SBX2}" -H "$H" | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])')
  [ "$STATE2" = "running" ] && break; sleep 1
done
[ "$STATE2" = "running" ] || err "second sandbox not running ($STATE2)"
MARKER=$(curl -fsS -X POST "${API}/v1/sandboxes/${SBX2}/exec" -H "$H" -H "$J" \
  --data-binary '{"cmd":["cat","/mnt/data/marker.txt"]}' \
  | python3 -c 'import json,sys;print(json.load(sys.stdin)["result"]["stdout"].strip())')
[ "$MARKER" = "dnah-volume-persist-test" ] || err "marker not persisted: '$MARKER'"
ok "marker survived across sandboxes: $MARKER"

# cleanup
curl -fsS -X DELETE "${API}/v1/sandboxes/${SBX2}" -H "$H" >/dev/null
sleep 2
curl -fsS -X DELETE "${API}/v1/volumes/${VID}" -H "$H" >/dev/null

echo ""
echo "════════════════════════════════════════════════════"
echo " ✅ DaytoNah volumes E2E PASS — data persists across sandboxes"
echo "════════════════════════════════════════════════════"
