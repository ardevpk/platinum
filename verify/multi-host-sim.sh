#!/usr/bin/env bash
# Multi-host cluster simulation.
#
# Stands up a SECOND host-agent on the same physical box (different data root,
# different persistent host_id, same control plane). Proves the cluster mechanism:
# heartbeat, scheduler placement, capacity tracking, multi-host visible in the
# admin panel — all without needing a second physical Scaleway box.
#
# A real second box is the same setup with different `PUBLIC_IP` + a separate
# bridge / IP range; mechanism-wise indistinguishable from this sim.

set -uo pipefail

DATA_ROOT_2=/var/dnah/data2
HOSTID_FILE_2=/var/lib/daytonah/host-id-2
LOG_2=/var/log/daytonah-host-agent-2.log

API=http://127.0.0.1:3000
TOKEN=dev_admin_token_change_me
H="Authorization: Bearer $TOKEN"; J="Content-Type: application/json"

# Cleanup any prior simulated second host (including stale ones from previous runs).
# pkill -x host-agent kills ALL host-agents incl. the systemd-managed one; restart that one.
sudo pkill -x host-agent 2>/dev/null || true
sleep 2
sudo systemctl restart daytonah-host-agent
sleep 3
sudo rm -f "$HOSTID_FILE_2"
sudo mkdir -p "$DATA_ROOT_2/vms" "$DATA_ROOT_2/snapshot-templates" /var/lib/daytonah

echo "=== launching second host-agent (sim) ==="
# Same Postgres + control plane. Different data root + persistent id file. IP_OFFSET
# shifts the IP allocator so the two hosts don't collide on the shared dnah-br0.
# Offset of 32768 = +128 in the second IP octet, so sim host hands out 10.42.128.x+.
sudo bash -c "DATA_ROOT='$DATA_ROOT_2' HOST_ID_FILE='$HOSTID_FILE_2' IP_OFFSET=32768 nohup /usr/local/bin/host-agent >$LOG_2 2>&1 &"
sleep 3

echo "=== both hosts visible to control plane ==="
PGPASSWORD=devpass_change_me psql -h 127.0.0.1 -U daytonah_admin -d daytonah -c \
  "SELECT id, state, cpu_total, cpu_allocated, ram_total_mb, EXTRACT(EPOCH FROM NOW() - last_heartbeat)::int AS hb_age_sec FROM hosts WHERE last_heartbeat > NOW() - INTERVAL '30 seconds';"

# Set both hosts to cpu_total=3 so a 6-sandbox burst is FORCED to spread.
PGPASSWORD=devpass_change_me psql -h 127.0.0.1 -U daytonah_admin -d daytonah -c \
  "UPDATE hosts SET cpu_total=3, cpu_allocated=0 WHERE last_heartbeat > NOW() - INTERVAL '30 seconds';" >/dev/null
# Drain pool so it doesn't interfere
PGPASSWORD=devpass_change_me psql -h 127.0.0.1 -U daytonah_admin -d daytonah -c \
  "UPDATE sandboxes SET deleted_at=NOW() WHERE deleted_at IS NULL;" >/dev/null

echo
echo "=== spawn 6 sandboxes back-to-back, watch placement spread ==="
echo "  (intentionally NOT waiting for state=running so the scheduler sees the"
echo "   provisional cpu_allocated bumps from the previous create)"
declare -A HOST_COUNTS
for i in 1 2 3 4 5 6; do
  RESP=$(curl -fsS -X POST "$API/v1/sandboxes" -H "$H" -H "$J" -d '{"template":"dnah-base","ram_mb":256,"cpu":1,"disk_gb":1}')
  ID=$(echo "$RESP" | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
  HOST=$(echo "$RESP" | python3 -c 'import json,sys;print(json.load(sys.stdin)["host_id"])')
  HOST_COUNTS[$HOST]=$(( ${HOST_COUNTS[$HOST]:-0} + 1 ))
  printf "  sbx %d → host %s\n" $i "${HOST: -8}"
done
echo
echo "Per-host placement counts:"
for h in "${!HOST_COUNTS[@]}"; do
  echo "  ${h: -8}: ${HOST_COUNTS[$h]}"
done

echo
echo "=== final capacity state ==="
PGPASSWORD=devpass_change_me psql -h 127.0.0.1 -U daytonah_admin -d daytonah -c \
  "SELECT substring(id from 1 for 14) AS host, cpu_allocated, ram_allocated_mb FROM hosts WHERE last_heartbeat > NOW() - INTERVAL '30 seconds';"

# Cleanup
PGPASSWORD=devpass_change_me psql -h 127.0.0.1 -U daytonah_admin -d daytonah -c \
  "UPDATE sandboxes SET deleted_at=NOW() WHERE deleted_at IS NULL AND id NOT IN (SELECT id FROM sandboxes WHERE org_id='org_pool_warm_internal');" >/dev/null
echo "done"
