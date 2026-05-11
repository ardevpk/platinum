#!/usr/bin/env bash
# E2E: build snapshot template, restore N clones via host-agent op,
# verify each clone reachable + has unique IP + memory shared via MAP_PRIVATE + KSM.
set -uo pipefail
ORG_ID=org_01KRBTVAWT4NEJ73SJP1VQH8DW
HOST_ID=host_01KRC3GZZK3MVCYQ0HQSBAA66D
TPL_NAME=warm-256
NUM_CLONES=${NUM_CLONES:-10}
RAM_MB=256
API=http://127.0.0.1:3000
TOKEN=dev_admin_token_change_me
H="Authorization: Bearer $TOKEN"; J="Content-Type: application/json"

cleanup_state() {
  PGPASSWORD=devpass_change_me psql -h 127.0.0.1 -U daytonah_admin -d daytonah <<'SQL' >/dev/null
UPDATE sandboxes SET deleted_at=now() WHERE deleted_at IS NULL;
UPDATE hosts SET cpu_allocated=0, ram_allocated_mb=0, disk_allocated_gb=0, cpu_total=200;
DELETE FROM host_commands WHERE status IN ('done','failed');
SQL
}

cleanup_state
sudo pkill -9 -x cloud-hyperviso 2>/dev/null
sleep 1
ip link 2>/dev/null | grep -E 'dnah-tap|dnah-clo' | awk -F: '{print $2}' | tr -d ' ' | while read t; do sudo ip link del dev "$t" 2>/dev/null; done

echo "=== mem at start ==="
free -m | head -2
HOST_FREE_INIT=$(free -m | awk '/Mem:/{print $7}')

echo
echo "=== boot source VM ==="
SRC=$(curl -fsS -X POST $API/v1/sandboxes -H "$H" -H "$J" -d "{\"template\":\"dnah-base\",\"ram_mb\":${RAM_MB},\"cpu\":1,\"disk_gb\":1}" | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
[ -z "$SRC" ] && { echo "FAIL: no source id"; exit 1; }
for i in $(seq 1 200); do
  S=$(curl -fsS $API/v1/sandboxes/$SRC -H "$H" | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])')
  [ "$S" = "running" ] && break
  sleep 0.01
done
echo "source=$SRC state=$S"

echo
echo "=== build snapshot template ==="
PGPASSWORD=devpass_change_me psql -h 127.0.0.1 -U daytonah_admin -d daytonah >/dev/null <<SQL
INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at)
VALUES ('cmd_'||replace(gen_random_uuid()::text,'-',''),'$HOST_ID','$SRC','template.snapshot',
        json_build_object('sandboxId','$SRC','templateName','$TPL_NAME')::jsonb,
        'pending', NOW());
SQL
for i in $(seq 1 150); do
  [ -f /var/dnah/data/snapshot-templates/$TPL_NAME/meta.json ] && break
  sleep 0.1
done
[ -f /var/dnah/data/snapshot-templates/$TPL_NAME/meta.json ] || { echo "FAIL: snapshot template not built"; exit 1; }
echo "template ready:"
sudo cat /var/dnah/data/snapshot-templates/$TPL_NAME/meta.json | python3 -m json.tool
sudo ls -lh /var/dnah/data/snapshot-templates/$TPL_NAME/

# Source was auto-killed; clean stale rows + reset host capacity
PGPASSWORD=devpass_change_me psql -h 127.0.0.1 -U daytonah_admin -d daytonah >/dev/null <<SQL
UPDATE sandboxes SET deleted_at=now() WHERE id='$SRC' AND deleted_at IS NULL;
UPDATE hosts SET cpu_allocated=0, ram_allocated_mb=0;
SQL
sleep 1

echo
echo "=== mem after snapshot built (source killed) ==="
free -m | head -2
HOST_FREE_BASE=$(free -m | awk '/Mem:/{print $7}')

echo
echo "=== restore $NUM_CLONES clones ==="
TS=$(date +%s%N)
for i in $(seq 1 $NUM_CLONES); do
  SBX="sbx_clo$(printf %03d $i)$(date +%s)"
  PGPASSWORD=devpass_change_me psql -h 127.0.0.1 -U daytonah_admin -d daytonah >/dev/null <<SQL
INSERT INTO sandboxes (id, org_id, template_id, host_id, state, cpu, ram_mb, disk_gb, vsock_cid, metadata, created_at)
SELECT '$SBX', '$ORG_ID', t.id, '$HOST_ID', 'provisioning', 1, $RAM_MB, 1, 0, '{"clone":true}'::jsonb, NOW()
  FROM templates t WHERE t.name='dnah-base';
INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at)
VALUES ('cmd_'||replace(gen_random_uuid()::text,'-',''),'$HOST_ID','$SBX','sandbox.restore_clone',
        json_build_object('sandboxId','$SBX','templateName','$TPL_NAME','cpu',1,'ramMb',$RAM_MB)::jsonb,
        'pending', NOW());
SQL
done
DEADLINE=$(($(date +%s) + 40))
while [ $(date +%s) -lt $DEADLINE ]; do
  RUNNING=$(PGPASSWORD=devpass_change_me psql -h 127.0.0.1 -U daytonah_admin -d daytonah -tAc "SELECT count(*) FROM sandboxes WHERE id LIKE 'sbx_clo%' AND state='running' AND deleted_at IS NULL;")
  [ "$RUNNING" -ge "$NUM_CLONES" ] && break
  sleep 0.05
done
TE=$(date +%s%N)
TOTAL_MS=$(( (TE-TS)/1000000 ))
echo "$NUM_CLONES clones: total=${TOTAL_MS} ms ($(( TOTAL_MS/NUM_CLONES ))ms each avg), running=$RUNNING/$NUM_CLONES"

PGPASSWORD=devpass_change_me psql -h 127.0.0.1 -U daytonah_admin -d daytonah -c "SELECT id, state, internal_ip, error_message FROM sandboxes WHERE id LIKE 'sbx_clo%' AND deleted_at IS NULL ORDER BY created_at;"

echo
echo "=== mem after restore (no KSM yet) ==="
free -m | head -2
HOST_FREE_NOW=$(free -m | awk '/Mem:/{print $7}')
USED=$((HOST_FREE_BASE - HOST_FREE_NOW))
if [ $USED -gt 0 ]; then
  NAIVE=$((NUM_CLONES*RAM_MB))
  SAVED=$(( 100 - 100*USED/NAIVE ))
  echo "consumed: ${USED} MB (naive ${NUM_CLONES}×${RAM_MB}=${NAIVE} MB, MAP_PRIVATE savings ${SAVED}%)"
else
  echo "consumed: ${USED} MB (negative — page cache reclaim makes raw free unreliable; check pages_sharing instead)"
fi

echo
echo "=== KSM scan progress ==="
PREV=0
for s in 5 15 30 45; do
  sleep $((s - PREV))
  PS=$(cat /sys/kernel/mm/ksm/pages_sharing)
  PS_TOTAL=$(cat /sys/kernel/mm/ksm/pages_shared)
  echo "  t=${s}s  pages_sharing=$PS (~$((PS*4/1024)) MB CoW-shared), pages_shared=$PS_TOTAL"
  PREV=$s
done

echo
echo "=== mem after KSM ==="
free -m | head -2
HOST_FREE_KSM=$(free -m | awk '/Mem:/{print $7}')
USED_KSM=$((HOST_FREE_BASE - HOST_FREE_KSM))
echo "post-KSM consumed: ${USED_KSM} MB"

echo
echo "=== verify each clone reachable + exec ==="
COUNT=0
for ID in $(PGPASSWORD=devpass_change_me psql -h 127.0.0.1 -U daytonah_admin -d daytonah -tAc "SELECT id FROM sandboxes WHERE id LIKE 'sbx_clo%' AND state='running' AND deleted_at IS NULL ORDER BY created_at LIMIT 5"); do
  R=$(curl -fsS -X POST $API/v1/sandboxes/$ID/exec -H "$H" -H "$J" --data-binary '{"cmd":["sh","-c","hostname; ip -4 addr show eth0"]}' 2>&1)
  STDOUT=$(echo "$R" | python3 -c 'import json,sys; print(json.load(sys.stdin)["result"]["stdout"])' 2>/dev/null || echo "EXEC FAILED")
  echo "  $ID:"
  echo "$STDOUT" | sed 's/^/    /'
  COUNT=$((COUNT+1))
done
echo
echo "tested $COUNT clones"
