#!/usr/bin/env bash
# lane-db-latency.sh on [rtt_ms] | off | status
#
# Give the load lane's control plane prod's database round trip.
#
# The lane CP talks to a Postgres on its own loopback, about 0.05 ms away. Prod's CP pays about
# 14 ms per round trip to PlanetScale. So a driver or pool race that needs a reply to arrive late
# cannot happen on the lane: on 2026-11-06 the gate passed #2914 with 0 [db.zombie] in 50,128 lines
# of lane log while prod logged 67 on the new catalog pool. The same fault reproduced at prod's RTT.
#
# Delay goes on loopback for port 5432 only, half each way, so nothing else on the box slows down.
# It does not survive a reboot. Run from the Mac; it reaches the lane CP through the bench CP.
set -euo pipefail
BENCH=${BENCH:-root@78.232.61.137}
BENCH_KEY=${BENCH_KEY:-$HOME/.ssh/pt_bench_ed25519}
LANE_CP=${LANE_CP:-root@78.232.61.154}
action=${1:-status}; rtt=${2:-14}
case "$rtt" in ''|*[!0-9]*) echo "rtt_ms must be a whole number" >&2; exit 2 ;; esac
half=$(awk -v r="$rtt" 'BEGIN { printf "%.1f", r / 2 }')
on='tc qdisc del dev lo root 2>/dev/null || true
tc qdisc add dev lo root handle 1: prio
tc qdisc add dev lo parent 1:3 handle 30: netem delay '"$half"'ms
tc filter add dev lo protocol ip parent 1:0 prio 3 u32 match ip dport 5432 0xffff flowid 1:3
tc filter add dev lo protocol ip parent 1:0 prio 3 u32 match ip sport 5432 0xffff flowid 1:3'
off='tc qdisc del dev lo root 2>/dev/null || true'
status='tc -s qdisc show dev lo | head -6'
case "$action" in
  on) cmd=$on ;;
  off) cmd=$off ;;
  status) cmd=$status ;;
  *) echo "usage: $0 on [rtt_ms] | off | status" >&2; exit 2 ;;
esac
ssh -i "$BENCH_KEY" -o BatchMode=yes -o ConnectTimeout=15 "$BENCH" \
  "ssh -i /root/.ssh/lane_cp_ed25519 -o BatchMode=yes -o IdentitiesOnly=yes -o ConnectTimeout=15 $LANE_CP bash -s" <<<"$cmd"
