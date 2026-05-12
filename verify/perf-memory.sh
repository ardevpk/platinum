#!/usr/bin/env bash
# Per-sandbox memory footprint — measured from the host's POV, the only honest reading.
# Cube claims "<5MB per sandbox via KSM/CoW". We boot N sandboxes, wait for KSM to settle,
# then report RSS, PSS, and KSM-saved per cloud-hypervisor process.
#
# Must run on the host (uses /proc/<pid>/{status,smaps_rollup}).
# Usage on host:  sudo N=20 ./perf-memory.sh
set -uo pipefail
N=${N:-20}
API=${API:-http://127.0.0.1:3000}
H="Authorization: Bearer ${ADMIN_TOKEN:-dev_admin_token_change_me}"
J="Content-Type: application/json"

if [ ! -r /proc/self/status ]; then
  echo "must run on the host (needs /proc access)" >&2; exit 1
fi

# Spin up N sandboxes.
echo "═══ booting $N sandboxes ═══"
IDS=()
for i in $(seq 1 $N); do
  ID=$(curl -fsS -X POST "$API/v1/sandboxes" -H "$H" -H "$J" \
        -d '{"template":"dnah-base","ram_mb":256,"cpu":1,"disk_gb":1}' \
        | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])' 2>/dev/null || echo "")
  [ -n "$ID" ] && IDS+=("$ID")
done
echo "booted ${#IDS[@]} / $N"
echo "waiting 30s for KSM to settle..."
sleep 30

KSM_SHARED=$(cat /sys/kernel/mm/ksm/pages_sharing 2>/dev/null || echo 0)
KSM_SAVED_KB=$(( KSM_SHARED * 4 ))   # 4KB pages

echo
echo "═══ per-clone memory (cloud-hypervisor RSS / PSS) ═══"
PIDS=$(pgrep -x cloud-hyper || pgrep -x cloud-hypervisor || true)
[ -z "$PIDS" ] && { echo "no cloud-hypervisor processes found"; exit 1; }

RSS=()
PSS=()
for pid in $PIDS; do
  [ ! -r /proc/$pid/smaps_rollup ] && continue
  r=$(awk '/^Rss:/{print $2}' /proc/$pid/smaps_rollup)
  p=$(awk '/^Pss:/{print $2}' /proc/$pid/smaps_rollup)
  RSS+=($r)
  PSS+=($p)
done

mean() { printf "%s\n" "$@" | awk "{s+=\$1;c++} END{printf \"%.0f\",s/c}"; }
sum() { printf "%s\n" "$@" | awk "{s+=\$1} END{print s}"; }
sort_kb() { printf "%s\n" "$@" | sort -n; }

NPROC=${#RSS[@]}
RSS_AVG=$(mean ${RSS[@]})
PSS_AVG=$(mean ${PSS[@]})
RSS_SUM=$(sum ${RSS[@]})

printf "  processes=%d   RSS avg=%d KB (%.1f MB)   PSS avg=%d KB (%.1f MB)\n" \
  $NPROC $RSS_AVG $(echo "scale=1;$RSS_AVG/1024" | bc) $PSS_AVG $(echo "scale=1;$PSS_AVG/1024" | bc)
printf "  RSS total=%d KB (%.1f MB)   KSM shared across system=%d KB (%.1f MB)\n" \
  $RSS_SUM $(echo "scale=1;$RSS_SUM/1024" | bc) $KSM_SAVED_KB $(echo "scale=1;$KSM_SAVED_KB/1024" | bc)
echo
echo "PSS (proportional set size) is the honest 'per-sandbox cost':"
echo "  what each clone uniquely consumes after KSM dedup across siblings."

# Cleanup
echo
echo "═══ cleanup ═══"
for id in "${IDS[@]}"; do
  curl -fsS -X DELETE "$API/v1/sandboxes/$id" -H "$H" >/dev/null 2>&1 &
done
wait
echo "done"
