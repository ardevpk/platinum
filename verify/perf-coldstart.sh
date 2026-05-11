#!/usr/bin/env bash
# Perf benchmark: cold-start times, exec latency, concurrent boots.

set -euo pipefail
API="${DNAH_API_URL:-http://127.0.0.1:3000}"
TOKEN="${DNAH_TOKEN:-dev_admin_token_change_me}"
TPL="${DNAH_TEMPLATE:-dnah-base}"
ITER="${ITER:-10}"      # serial cold-start iterations
PAR="${PAR:-5}"         # parallel boots
H="Authorization: Bearer ${TOKEN}"; J="Content-Type: application/json"

ok()  { printf "\033[32m✓\033[0m %s\n" "$*"; }
log() { printf "\033[36m▶\033[0m %s\n" "$*"; }

# ── helper: percentile — usage: pct <pct> <values...> ──
pct() { local q=$1; shift; printf '%s\n' "$@" | sort -n | awk -v p=$q 'BEGIN{c=0} {a[c++]=$1} END{if(c==0){print 0;exit} idx=int((p/100)*(c-1)); if(idx>=c)idx=c-1; print a[idx]}'; }

reset() {
  # NOTE: avoid `pkill -f cloud-hyper` — it would also match the remote shell
  # `bash -c 'sudo pkill -f cloud-hyper'`, killing the ssh parent (exit 255).
  # Match by exact comm name (kernel truncates to 15 chars).
  ssh daytonah-host-01 'set +e; sudo pkill -x cloud-hyperviso >/dev/null 2>&1; sleep 1; for t in $(ip link 2>/dev/null | awk -F: "/dnah-tap/{print \$2}" | tr -d " "); do sudo ip link del dev "$t" 2>/dev/null; done; PGPASSWORD=devpass_change_me psql -h 127.0.0.1 -U daytonah_admin -d daytonah -c "UPDATE hosts SET cpu_allocated=0, ram_allocated_mb=0, disk_allocated_gb=0; UPDATE sandboxes SET deleted_at=now() WHERE deleted_at IS NULL; DELETE FROM host_commands WHERE status IN ('"'"'done'"'"','"'"'failed'"'"');" >/dev/null 2>&1; exit 0'
}

boot_once() {
  local start=$(date +%s%N)
  local id=$(curl -fsS -X POST "${API}/v1/sandboxes" -H "$H" -H "$J" -d "{\"template\":\"${TPL}\",\"ram_mb\":512}" | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
  for i in $(seq 1 50); do
    local s=$(curl -fsS "${API}/v1/sandboxes/${id}" -H "$H" 2>/dev/null | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])' 2>/dev/null || echo "?")
    [ "$s" = "running" ] && break
    [ "$s" = "failed-start" ] && return 1
    sleep 0.1
  done
  local end=$(date +%s%N)
  echo $(( (end - start) / 1000000 ))
  curl -fsS -X DELETE "${API}/v1/sandboxes/${id}" -H "$H" >/dev/null
}

exec_once() {
  local id=$1
  local start=$(date +%s%N)
  curl -fsS -X POST "${API}/v1/sandboxes/${id}/exec" -H "$H" -H "$J" \
    --data-binary '{"cmd":["echo","x"]}' >/dev/null
  local end=$(date +%s%N)
  echo $(( (end - start) / 1000000 ))
}

echo "════════════════════════════════════════════════════"
echo "  DaytoNah perf benchmark — template=$TPL"
echo "════════════════════════════════════════════════════"

reset

log "1) Serial cold-start × $ITER (POST → state=running → DELETE)"
TIMES_COLD=()
for i in $(seq 1 $ITER); do
  reset >/dev/null
  T=$(boot_once || echo 0)
  TIMES_COLD+=("$T")
  printf "  [%2d] %5d ms\n" $i $T
done
echo "  ─────────────────────────"
COLD_MIN=$(pct 0 "${TIMES_COLD[@]}")
COLD_P50=$(pct 50 "${TIMES_COLD[@]}")
COLD_P95=$(pct 95 "${TIMES_COLD[@]}")
COLD_P99=$(pct 99 "${TIMES_COLD[@]}")
printf "  min=%d  p50=%d  p95=%d  p99=%d ms\n" $COLD_MIN $COLD_P50 $COLD_P95 $COLD_P99

reset >/dev/null

log "2) Exec latency × 20 (warm sandbox)"
SBX=$(curl -fsS -X POST "${API}/v1/sandboxes" -H "$H" -H "$J" -d "{\"template\":\"${TPL}\",\"ram_mb\":512}" | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
for i in $(seq 1 25); do
  STATE=$(curl -fsS "${API}/v1/sandboxes/${SBX}" -H "$H" | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])')
  [ "$STATE" = "running" ] && break; sleep 0.5
done
TIMES_EXEC=()
for i in $(seq 1 20); do
  T=$(exec_once "$SBX")
  TIMES_EXEC+=("$T")
done
EXEC_P50=$(pct 50 "${TIMES_EXEC[@]}")
EXEC_P95=$(pct 95 "${TIMES_EXEC[@]}")
EXEC_P99=$(pct 99 "${TIMES_EXEC[@]}")
printf "  p50=%d  p95=%d  p99=%d ms\n" $EXEC_P50 $EXEC_P95 $EXEC_P99
curl -fsS -X DELETE "${API}/v1/sandboxes/${SBX}" -H "$H" >/dev/null

reset >/dev/null

log "3) Concurrent cold-start × $PAR in parallel"
START=$(date +%s%N)
PIDS=()
TMPF=$(mktemp)
for i in $(seq 1 $PAR); do
  ( ID=$(curl -fsS -X POST "${API}/v1/sandboxes" -H "$H" -H "$J" -d "{\"template\":\"${TPL}\",\"ram_mb\":512}" | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
    for j in $(seq 1 50); do
      S=$(curl -fsS "${API}/v1/sandboxes/${ID}" -H "$H" 2>/dev/null | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])' 2>/dev/null || echo "?")
      [ "$S" = "running" ] && break
      [ "$S" = "failed-start" ] && { echo "FAIL $ID" >> $TMPF; exit; }
      sleep 0.1
    done
    NOW=$(date +%s%N)
    echo "$ID $NOW" >> $TMPF
    curl -fsS -X DELETE "${API}/v1/sandboxes/${ID}" -H "$H" >/dev/null
  ) &
  PIDS+=($!)
done
for p in "${PIDS[@]}"; do wait $p; done
END=$(date +%s%N)
TOTAL_MS=$(( (END - START) / 1000000 ))
SUCCESSES=$(grep -c "sbx_" $TMPF || true)
FAILS=$(grep -c FAIL $TMPF || true)
printf "  total wall-clock: %d ms\n" $TOTAL_MS
printf "  per-sandbox avg (parallel): %d ms\n" $(( TOTAL_MS / PAR ))
printf "  successes: %d / %d   failures: %d\n" $SUCCESSES $PAR $FAILS
rm -f $TMPF

echo ""
echo "════════════════════════════════════════════════════"
echo "  ✅ perf summary"
echo ""
echo "  cold-start (serial, n=$ITER):"
echo "    min=${COLD_MIN}ms  p50=${COLD_P50}ms  p95=${COLD_P95}ms  p99=${COLD_P99}ms"
echo ""
echo "  exec round-trip (warm, n=20):"
echo "    p50=${EXEC_P50}ms  p95=${EXEC_P95}ms  p99=${EXEC_P99}ms"
echo ""
echo "  concurrent ${PAR}× boot:"
echo "    total wall-clock=${TOTAL_MS}ms  effective avg=$(( TOTAL_MS / PAR ))ms"
echo "════════════════════════════════════════════════════"
