#!/usr/bin/env bash
# Head-to-head with CubeSandbox's headline number:
#   "50 concurrent creations: avg 67ms, P95 90ms, P99 137ms"
# We run the identical workload — N parallel POST /v1/sandboxes — and report
# per-request latency plus end-to-end wall time.
#
# Usage: N=50 API=http://127.0.0.1:3000 ./verify/perf-concurrent.sh
set -uo pipefail
N=${N:-50}
API=${API:-http://127.0.0.1:3000}
H="Authorization: Bearer ${ADMIN_TOKEN:-dev_admin_token_change_me}"
J="Content-Type: application/json"
PSQL=${PSQL:-PGPASSWORD=devpass_change_me psql -h 127.0.0.1 -U daytonah_admin -d daytonah}

pct() { local q=$1; shift; printf "%s\n" "$@" | sort -n | awk -v p=$q "BEGIN{c=0} {a[c++]=\$1} END{idx=int((p/100)*(c-1)); if(idx>=c)idx=c-1; print a[idx]}"; }
mean() { printf "%s\n" "$@" | awk "{s+=\$1;c++} END{printf \"%.1f\",s/c}"; }

echo "═══ ${N}-concurrent create — vs Cube's '50 concurrent: avg 67ms, P95 90ms, P99 137ms' ═══"

# Reset capacity & sweep stale tenants. Pool VMs stay.
eval "$PSQL" -c "\"UPDATE sandboxes SET deleted_at=NOW() WHERE deleted_at IS NULL AND org_id != 'org_pool_warm_internal'; UPDATE hosts SET cpu_allocated=0, ram_allocated_mb=0, disk_allocated_gb=0 WHERE last_heartbeat > NOW()-INTERVAL '30 seconds';\"" >/dev/null
sleep 2

POOL=$(eval "$PSQL" -tAc "\"SELECT count(*) FROM sandboxes WHERE org_id='org_pool_warm_internal' AND state='running' AND deleted_at IS NULL;\"")
echo "pool warm size = $POOL  (target ≥ $N for fast-path coverage)"

# Warm up the path so the first launch isn't measuring JIT / cold caches.
for i in 1 2 3; do
  curl -fsS -X POST "$API/v1/sandboxes" -H "$H" -H "$J" -d '{"template":"dnah-base","ram_mb":256,"cpu":1,"disk_gb":1}' \
    | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])' \
    | xargs -I{} curl -fsS -X DELETE "$API/v1/sandboxes/{}" -H "$H" >/dev/null
done
sleep 4   # let the pool refill

TMPDIR=$(mktemp -d)
START_NS=$(date +%s%N)

# Fire N parallel POSTs. Each child writes one line: "<latency_ms> <sandbox_id>".
for i in $(seq 1 $N); do
  ( T1=$(date +%s%N)
    ID=$(curl -fsS -X POST "$API/v1/sandboxes" -H "$H" -H "$J" \
          -d '{"template":"dnah-base","ram_mb":256,"cpu":1,"disk_gb":1}' \
          | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])' 2>/dev/null || echo "")
    T2=$(date +%s%N)
    if [ -n "$ID" ]; then
      echo "$((( T2 - T1 ) / 1000000 )) $ID" >> "$TMPDIR/results.txt"
    else
      echo "FAIL $((( T2 - T1 ) / 1000000 ))" >> "$TMPDIR/fails.txt"
    fi
  ) &
done
wait
END_NS=$(date +%s%N)
WALL_MS=$((( END_NS - START_NS ) / 1000000 ))

if [ ! -s "$TMPDIR/results.txt" ]; then
  echo "all requests failed — bailing out"
  [ -s "$TMPDIR/fails.txt" ] && cat "$TMPDIR/fails.txt" | head -5
  rm -rf "$TMPDIR"; exit 1
fi

TS=()
IDS=()
while read line; do
  TS+=($(echo "$line" | awk '{print $1}'))
  IDS+=($(echo "$line" | awk '{print $2}'))
done < "$TMPDIR/results.txt"

OK=${#TS[@]}
FAILS=$([ -s "$TMPDIR/fails.txt" ] && wc -l < "$TMPDIR/fails.txt" || echo 0)

echo
printf "  N=%d  ok=%d  fail=%d  wall=%dms\n" $N $OK $FAILS $WALL_MS
printf "  min=%dms  avg=%sms  P50=%dms  P90=%dms  P95=%dms  P99=%dms  max=%dms\n" \
  $(pct 0 ${TS[@]}) $(mean ${TS[@]}) $(pct 50 ${TS[@]}) $(pct 90 ${TS[@]}) $(pct 95 ${TS[@]}) $(pct 99 ${TS[@]}) $(pct 100 ${TS[@]})

THP=$(awk -v n=$OK -v w=$WALL_MS "BEGIN{printf \"%.2f\", n/(w/1000)}")
echo "  effective throughput = $THP sbx/s (wall-clock, $OK boots / $((WALL_MS/1000)).${WALL_MS:(-3)}s)"

echo
echo "Cube (their public number):  avg 67ms · P95 90ms · P99 137ms"
echo "DaytoNah (this run):         avg $(mean ${TS[@]})ms · P95 $(pct 95 ${TS[@]})ms · P99 $(pct 99 ${TS[@]})ms"

# Tear down everything we created
for id in "${IDS[@]}"; do
  curl -fsS -X DELETE "$API/v1/sandboxes/$id" -H "$H" >/dev/null 2>&1 &
done
wait
rm -rf "$TMPDIR"
