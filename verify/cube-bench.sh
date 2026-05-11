#!/usr/bin/env bash
# Match CubeSandbox benchmark methodology: 100 sequential, 50 concurrent × 8 batches.
set -uo pipefail
API="http://127.0.0.1:3000"
TOKEN="dev_admin_token_change_me"
H="Authorization: Bearer $TOKEN"; J="Content-Type: application/json"

pct() { local q=$1; shift; printf "%s\n" "$@" | sort -n | awk -v p=$q "BEGIN{c=0} {a[c++]=\$1} END{if(c==0){print 0;exit} idx=int((p/100)*(c-1)); if(idx>=c)idx=c-1; print a[idx]}"; }
mean() { printf "%s\n" "$@" | awk "{s+=\$1;c++} END{if(c==0){print 0;exit} printf \"%.1f\", s/c}"; }

create_one() {
  local T1=$(date +%s%N)
  local R=$(curl -fsS -X POST "$API/v1/sandboxes" -H "$H" -H "$J" -d "{\"template\":\"dnah-base\",\"ram_mb\":256,\"cpu\":1,\"disk_gb\":1}")
  local STATUS=$?
  if [ $STATUS -ne 0 ]; then echo "ERR"; return 1; fi
  local ID=$(echo "$R" | python3 -c "import json,sys;print(json.load(sys.stdin).get(\"id\",\"ERR\"))" 2>/dev/null)
  if [ "$ID" = "ERR" ]; then echo "FAIL"; return 1; fi
  local STATE=$(echo "$R" | python3 -c "import json,sys;print(json.load(sys.stdin).get(\"state\",\"\"))")
  if [ "$STATE" != "running" ]; then
    # cold-boot path: poll until running
    for i in $(seq 1 200); do
      local S=$(curl -fsS "$API/v1/sandboxes/$ID" -H "$H" 2>/dev/null | python3 -c "import json,sys;print(json.load(sys.stdin)[\"state\"])" 2>/dev/null || echo "?")
      [ "$S" = "running" ] && break
      [ "$S" = "failed-start" ] && { echo "FAIL_BOOT"; return 1; }
      sleep 0.005
    done
  fi
  local T2=$(date +%s%N)
  local MS=$(( (T2 - T1) / 1000000 ))
  echo "$MS $ID"
}

cleanup_one() {
  curl -fsS -X DELETE "$API/v1/sandboxes/$1" -H "$H" >/dev/null 2>&1 || true
}

cleanup_all() {
  PGPASSWORD=devpass_change_me psql -h 127.0.0.1 -U daytonah_admin -d daytonah -c "UPDATE sandboxes SET deleted_at=now() WHERE org_id != 'org_pool_warm_internal' AND deleted_at IS NULL;" >/dev/null 2>&1
}

# ── BENCH 1: 100 sequential ──
echo "════════════════════════════════════════════"
echo "Benchmark 1: 100 sequential CREATE"
echo "  Cube's number: avg 49.8ms, P50 49.1ms, 7.29 sbx/sec"
echo "════════════════════════════════════════════"
TIMES=()
IDS=()
START_NS=$(date +%s%N)
for i in $(seq 1 100); do
  R=$(create_one)
  if [[ "$R" == *"FAIL"* || "$R" == *"ERR"* ]]; then
    echo "  iter $i: $R" >&2
    continue
  fi
  MS=${R%% *}
  ID=${R##* }
  TIMES+=($MS)
  IDS+=($ID)
done
END_NS=$(date +%s%N)
TOTAL_S=$(awk -v ns=$((END_NS-START_NS)) "BEGIN{printf \"%.2f\", ns/1e9}")
N=${#TIMES[@]}
THROUGHPUT=$(awk -v n=$N -v t=$TOTAL_S "BEGIN{printf \"%.2f\", n/t}")
echo
echo "Total Time:    ${TOTAL_S}s"
echo "Success Rate:  ${N}/100"
echo "Throughput:    ${THROUGHPUT} sandboxes/sec"
echo "CREATE Latency:"
echo "  min=$(pct 0 ${TIMES[@]})  avg=$(mean ${TIMES[@]})  P50=$(pct 50 ${TIMES[@]})  P90=$(pct 90 ${TIMES[@]})  P95=$(pct 95 ${TIMES[@]})  P99=$(pct 99 ${TIMES[@]})  max=$(pct 100 ${TIMES[@]})"

# Cleanup batch 1 sandboxes
for ID in "${IDS[@]}"; do cleanup_one "$ID" & done; wait
sleep 5
cleanup_all
echo "  (cleaned up; waiting for pool refill to 50...)"
for i in $(seq 1 90); do
  N=$(PGPASSWORD=devpass_change_me psql -h 127.0.0.1 -U daytonah_admin -d daytonah -tAc "SELECT count(*) FROM sandboxes WHERE org_id='org_pool_warm_internal' AND state='running' AND deleted_at IS NULL;")
  printf "\r  pool=%s/50 (t=%ds)" "$N" $i
  [ "$N" -ge 48 ] && { echo; break; }
  sleep 1
done

# ── BENCH 2: 50 concurrent × 8 batches = 400 total ──
echo
echo "════════════════════════════════════════════"
echo "Benchmark 2: 50 concurrent × 8 batches (400 total CREATE)"
echo "  Cube's number: avg 69.3ms, P50 61.9ms, P99 146.9ms, 183.77 sbx/sec"
echo "════════════════════════════════════════════"
TIMES_C=()
TMPF=$(mktemp)
START_NS=$(date +%s%N)
for batch in $(seq 1 8); do
  for i in $(seq 1 50); do
    ( create_one >> "$TMPF" 2>/dev/null ) &
  done
  wait
done
END_NS=$(date +%s%N)
TOTAL_S=$(awk -v ns=$((END_NS-START_NS)) "BEGIN{printf \"%.2f\", ns/1e9}")

# Parse times from tmpf
while read -r line; do
  MS=${line%% *}
  if [[ "$MS" =~ ^[0-9]+$ ]]; then TIMES_C+=($MS); fi
done < "$TMPF"
N=${#TIMES_C[@]}
THROUGHPUT=$(awk -v n=$N -v t=$TOTAL_S "BEGIN{printf \"%.2f\", n/t}")
echo
echo "Total Time:    ${TOTAL_S}s"
echo "Success Rate:  ${N}/400"
echo "Throughput:    ${THROUGHPUT} sandboxes/sec"
echo "CREATE Latency:"
echo "  min=$(pct 0 ${TIMES_C[@]})  avg=$(mean ${TIMES_C[@]})  P50=$(pct 50 ${TIMES_C[@]})  P90=$(pct 90 ${TIMES_C[@]})  P95=$(pct 95 ${TIMES_C[@]})  P99=$(pct 99 ${TIMES_C[@]})  max=$(pct 100 ${TIMES_C[@]})"

# Cleanup
PGPASSWORD=devpass_change_me psql -h 127.0.0.1 -U daytonah_admin -d daytonah -c "UPDATE sandboxes SET deleted_at=now() WHERE org_id != 'org_pool_warm_internal' AND deleted_at IS NULL;" >/dev/null 2>&1
rm -f "$TMPF"
