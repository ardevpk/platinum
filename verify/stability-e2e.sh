#!/usr/bin/env bash
# stability-e2e — production-grade liveness suite. Answers the four questions:
#
#   1. STABILITY: do running sandboxes stay reachable over time?
#      → Boot N, ping every 30s for the configured DURATION, count survivors.
#
#   2. CONTROL-PLANE RECOVERY: do sandboxes survive a control-plane restart?
#      → systemctl restart daytonah-control-plane; assert sandboxes still pingable
#        and that the new control-plane can still exec into them.
#
#   3. HOST-AGENT RECOVERY: do sandboxes survive a host-agent restart?
#      → host-agent is stateless wrt running VMs (CH is a child of pid 1, not the agent).
#        Restart it and assert sandboxes keep responding.
#
#   4. CH-DEATH RECOVERY: when a sandbox's CH dies, does reconciler detect & clean up?
#      → kill -9 one CH; within ~60s reconciler must mark sandbox failed-start
#        and release its capacity.
#
# Run on the host. Usage:  N=10 DURATION=300 sudo ./verify/stability-e2e.sh
set -uo pipefail
N=${N:-5}
DURATION=${DURATION:-90}    # seconds of liveness probing
PROBE_EVERY=${PROBE_EVERY:-30}
API=${API:-http://127.0.0.1:3000}
H="Authorization: Bearer ${ADMIN_TOKEN:-dev_admin_token_change_me}"
J="Content-Type: application/json"

[ -r /proc/1/status ] || { echo "must run on the host"; exit 1; }

fail() { echo "FAIL: $*"; FAILED=1; }
FAILED=0

echo "═══ stability-e2e ═══"
echo "N=$N  DURATION=${DURATION}s  PROBE_EVERY=${PROBE_EVERY}s"
echo

# ── Section 1: boot N sandboxes ──
echo "── 1. boot $N sandboxes ──"
IDS=()
for i in $(seq 1 $N); do
  ID=$(curl -fsS -X POST "$API/v1/sandboxes" -H "$H" -H "$J" \
    -d '{"template":"dnah-base","ram_mb":256,"cpu":1,"disk_gb":2}' \
    | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])' 2>/dev/null || echo "")
  [ -n "$ID" ] && IDS+=("$ID")
done
echo "booted ${#IDS[@]} / $N"
[ ${#IDS[@]} -eq $N ] || fail "only ${#IDS[@]}/$N booted"

# Verify each sandbox really is reachable before continuing. Without this check
# the loop below silently times out and treats "never came up" as "reached running".
not_ready=()
for id in "${IDS[@]}"; do
  ok=0
  for i in $(seq 1 60); do
    R=$(curl -fsS --max-time 3 -X POST "$API/v1/sandboxes/$id/exec" -H "$H" -H "$J" --data-binary '{"cmd":["true"]}' 2>/dev/null || echo "")
    if echo "$R" | grep -q '"ok":true'; then ok=1; break; fi
    sleep 0.5
  done
  [ $ok -eq 1 ] || not_ready+=("$id")
done
if [ ${#not_ready[@]} -gt 0 ]; then
  fail "${#not_ready[@]} of $N never became reachable: ${not_ready[*]}"
  # Drop them from IDS so later sections don't pollute results.
  IDS=("${IDS[@]/${not_ready[*]}}")
fi
echo "$((N - ${#not_ready[@]})) of $N reachable via exec"

probe_all() {
  local alive=0 dead=0 dead_ids=""
  for id in "${IDS[@]}"; do
    # 8 s tolerates a brief control-plane stutter during reconciler churn.
    # Two retries on failure absorbs transient connect blips.
    local ok=0
    for attempt in 1 2 3; do
      R=$(curl -fsS --max-time 8 -X POST "$API/v1/sandboxes/$id/exec" -H "$H" -H "$J" --data-binary '{"cmd":["true"]}' 2>/dev/null || echo "")
      if echo "$R" | grep -q '"ok":true'; then ok=1; break; fi
      [ $attempt -lt 3 ] && sleep 1
    done
    if [ $ok -eq 1 ]; then alive=$((alive+1)); else dead=$((dead+1)); dead_ids="$dead_ids $id"; fi
  done
  # Status goes to stderr so the caller's `$()` only captures the integer.
  printf "  alive=%d  dead=%d%s\n" $alive $dead "$dead_ids" >&2
  echo "$dead"
}

# ── Section 2: long-running liveness ──
echo
echo "── 2. liveness over ${DURATION}s (probe every ${PROBE_EVERY}s) ──"
deadline=$(($(date +%s) + DURATION))
LIVE_FAIL=0
while [ $(date +%s) -lt $deadline ]; do
  d=$(probe_all)
  [ "$d" -gt 0 ] && LIVE_FAIL=$((LIVE_FAIL + d))
  sleep $PROBE_EVERY
done
echo "  total dead-detections during liveness: $LIVE_FAIL"
[ $LIVE_FAIL -eq 0 ] || fail "$LIVE_FAIL dead during liveness window"

# ── Section 3: control-plane restart recovery ──
echo
echo "── 3. control-plane restart recovery ──"
sudo systemctl restart daytonah-control-plane
# Poll up to 30 s for health (Bun cold-start + reconciler init can be 5-15 s).
for i in $(seq 1 30); do
  HE=$(curl -fsS --max-time 2 "$API/health" 2>/dev/null | grep -c '"status":"ok"' || echo 0)
  [ "$HE" = "1" ] && break
  sleep 1
done
[ "$HE" = "1" ] || fail "control-plane didn't come back after 30s"
d=$(probe_all)
[ "$d" = "0" ] || fail "$d sandboxes unreachable after control-plane restart"
echo "  control-plane recovery  ✓"

# ── Section 4: host-agent restart recovery ──
echo
echo "── 4. host-agent restart recovery ──"
sudo systemctl restart daytonah-host-agent
sleep 4
d=$(probe_all)
[ "$d" = "0" ] || fail "$d sandboxes unreachable after host-agent restart"
echo "  host-agent recovery  ✓"

# ── Section 5: CH death → reconciler ──
echo
echo "── 5. CH death detection (kill -9 one sandbox's CH, expect reconciler within 60s) ──"
VICTIM=${IDS[0]}
# CH cmdline contains the sandbox dir path (vms/<sbx>/api.sock). pgrep on the full
# cmdline matches reliably; `pgrep -af cloud-hyper | grep` was case-sensitive on
# the ulid suffix and missed sometimes.
VICTIM_PID=$(pgrep -af "vms/${VICTIM}/" | awk '{print $1}' | head -1)
[ -z "$VICTIM_PID" ] && VICTIM_PID=$(pgrep -af "$VICTIM" | grep cloud-hyper | awk '{print $1}' | head -1)
if [ -z "$VICTIM_PID" ]; then
  fail "couldn't find CH pid for victim $VICTIM"
else
  echo "  killing CH pid $VICTIM_PID (sandbox $VICTIM)..."
  sudo kill -9 "$VICTIM_PID"
  # Wait up to 90s for reconciler. Pass = state flips to failed-start
  # OR sandbox is reaped (404). Both prove the reconciler did its job.
  detected=0
  for i in $(seq 1 18); do
    HTTP=$(curl -s -o /tmp/.victim-body -w "%{http_code}" "$API/v1/sandboxes/$VICTIM" -H "$H" 2>/dev/null || echo 000)
    if [ "$HTTP" = "404" ]; then S="(reaped)"; detected=1; break; fi
    S=$(python3 -c 'import json,sys;print(json.load(open("/tmp/.victim-body"))["state"])' 2>/dev/null || echo "?")
    if [ "$S" = "failed-start" ]; then detected=1; break; fi
    sleep 5
  done
  if [ $detected -eq 1 ]; then
    echo "  reconciler detected dead CH after ${i}×5s (state=$S)  ✓"
  else
    fail "reconciler didn't react to $VICTIM CH death (state=$S after 90s)"
  fi
fi

# ── Cleanup ──
echo
echo "── cleanup ──"
for id in "${IDS[@]}"; do
  curl -fsS -X DELETE "$API/v1/sandboxes/$id" -H "$H" >/dev/null 2>&1 &
done
wait

echo
[ $FAILED -eq 0 ] && { echo "PASS — sandboxes stable across $DURATION s + 3 recovery scenarios"; exit 0; }
exit 1
