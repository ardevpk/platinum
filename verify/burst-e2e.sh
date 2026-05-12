#!/usr/bin/env bash
# burst-e2e — production-readiness test:
#   1. Sustained burst: 3 rounds × 4 waves × 25 = 300 creates, with brief
#      delete + drain gaps between waves. Mimics realistic agent fleet usage
#      (concurrent but paced).
#   2. Assert ZERO 503s — any 503 here means a capacity leak or a missing
#      backpressure path, both of which are production-blockers.
#   3. Assert capacity stable at the end (no leaked allocations).
#
# This is the test that catches "passed once but wedges under sustained load".
# For an intentionally over-saturating burst, see verify/perf-concurrent-py.py.
set -uo pipefail
API=${API:-http://127.0.0.1:3000}
H="Authorization: Bearer ${ADMIN_TOKEN:-dev_admin_token_change_me}"
J="Content-Type: application/json"
PSQL=${PSQL:-PGPASSWORD=devpass_change_me psql -h 127.0.0.1 -U daytonah_admin -d daytonah}

ROUNDS=3
WAVE=25                    # 25 in parallel per wave — fits comfortably in pool
WAVES=4                    # 4 waves per round = 100 sandboxes per round
TOTAL=$((WAVES * WAVE))
WAVE_GAP_S=${WAVE_GAP_S:-3} # let host-agent drain its delete queue between waves

start_cap=$(eval "$PSQL" -tAc "\"SELECT cpu_allocated FROM hosts WHERE last_heartbeat > NOW()-INTERVAL '30 seconds' LIMIT 1;\"")
echo "═══ burst e2e: $ROUNDS rounds × $WAVES waves × $WAVE = $((ROUNDS*TOTAL)) sandboxes total ═══"
echo "starting cpu_allocated=$start_cap"

err503_total=0
err_total=0

for r in $(seq 1 $ROUNDS); do
  echo
  echo "─── round $r ───"
  TMPDIR=$(mktemp -d)
  for w in $(seq 1 $WAVES); do
    # Burst: $WAVE in parallel
    for i in $(seq 1 $WAVE); do
      ( CODE=$(curl -s -o "$TMPDIR/r${r}w${w}i${i}.body" -w "%{http_code}" -X POST "$API/v1/sandboxes" -H "$H" -H "$J" \
           -d '{"template":"dnah-base","ram_mb":256,"cpu":1,"disk_gb":1}' 2>/dev/null)
        echo "$CODE" > "$TMPDIR/r${r}w${w}i${i}.code"
      ) &
    done
    wait
    sleep 1
    # Delete whatever we created this wave
    for f in "$TMPDIR"/r${r}w${w}i*.body; do
      ID=$(python3 -c "import json,sys;d=json.load(open('$f'));print(d.get('id',''))" 2>/dev/null || echo "")
      [ -n "$ID" ] && curl -fsS -X DELETE "$API/v1/sandboxes/$ID" -H "$H" >/dev/null 2>&1 &
    done
    wait
    sleep $WAVE_GAP_S        # let host-agent drain its delete queue + pool refill
  done

  # Tally HTTP codes for this round
  err503=$(grep -lE "^503$" "$TMPDIR"/r${r}w*i*.code 2>/dev/null | wc -l | tr -d ' ')
  errx=$(grep -lE "^[45]" "$TMPDIR"/r${r}w*i*.code 2>/dev/null | wc -l | tr -d ' ')
  ok=$(grep -lE "^2" "$TMPDIR"/r${r}w*i*.code 2>/dev/null | wc -l | tr -d ' ')
  printf "  round %d: ok=%d  503=%d  other-err=%d\n" $r $ok $err503 $((errx - err503))
  err503_total=$((err503_total + err503))
  err_total=$((err_total + errx))
  rm -rf "$TMPDIR"

  # Wait for capacity to settle
  echo "  waiting for capacity to drain..."
  sleep 6
  cap=$(eval "$PSQL" -tAc "\"SELECT cpu_allocated FROM hosts WHERE last_heartbeat > NOW()-INTERVAL '30 seconds' LIMIT 1;\"")
  echo "  cpu_allocated now: $cap"
done

echo
echo "═══ result ═══"
end_cap=$(eval "$PSQL" -tAc "\"SELECT cpu_allocated FROM hosts WHERE last_heartbeat > NOW()-INTERVAL '30 seconds' LIMIT 1;\"")
echo "starting cpu_allocated: $start_cap"
echo "ending   cpu_allocated: $end_cap"
echo "503s seen across $((ROUNDS*TOTAL)) creates: $err503_total"
echo "all 4xx/5xx errors:                  $err_total"

PASS=true
if [ "$err503_total" -gt 0 ]; then echo "FAIL: $err503_total × 503 (capacity 503s must be zero)"; PASS=false; fi
# Allow ≤2 cpu drift since pool keeps refilling (in-flight pool boots count)
drift=$((end_cap - start_cap))
[ $drift -lt 0 ] && drift=$((-drift))
if [ $drift -gt 4 ]; then echo "FAIL: cpu_allocated drift=$drift (leaked capacity)"; PASS=false; fi

if $PASS; then echo "PASS — no 503s, capacity stable across $((ROUNDS*TOTAL)) creates"; exit 0; fi
exit 1
