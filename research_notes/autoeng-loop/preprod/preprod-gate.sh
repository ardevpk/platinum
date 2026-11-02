#!/usr/bin/env bash
# preprod-gate.sh — prove a release candidate on the load lane before it goes to prod.
#
#   research_notes/autoeng-loop/preprod/preprod-gate.sh [<rev>] [--no-roll] [--cycles N] [--set-reference]
#
#   <rev>            the candidate; default the staging head (what promote-prod.yml would ship)
#   --no-roll        the lane already serves git:<sha12> (a re-measure); skip lane-roll
#   --cycles N       create -> stop -> resume cycles for the latency breakdown (default 10)
#   --set-reference  make this run the reference whatever its verdict (the first run, or after a
#                    deliberate lane change); a PASS becomes the reference on its own
#
# What it does:
#   1. reads prod's Cloud Hypervisor hash off one prod host (a read) as lane-roll's CH_WANT
#   2. lane-roll.sh <sha> --proof: the exact candidate on the lane CP and every lane host, the
#      version proven on each, then giga correctness (light) and the CH resume round, under the
#      lane lock (it refuses while a Benchmaxxer cohort or a climb run holds the lane)
#   3. lane-perf.py: create / resume / stop on the lane, joined to the lane CP's phase lines, the host
#      command queue and the host's boot phases; the same probe against prod as context
#   4. report.py: verdict, metrics.json and report.html against the reference run (the last PASS)
#
# Evidence lands in /var/lib/giga/preprod/<sha12>/ on the bench CP and in $OUT (default
# ~/.cache/platinum-preprod/<sha12>/). Exit 0 PASS, 1 FAIL, 2 environment, 3 REVIEW (no reference
# yet). Nothing here mutates prod: one scp-free read of a prod host's CH binary hash.
set -euo pipefail

REV=""; ROLL=1; CYCLES=10; SETREF=0
while [ $# -gt 0 ]; do
  case "$1" in
    --no-roll) ROLL=0 ;;
    --cycles) CYCLES=$2; shift ;;
    --set-reference) SETREF=1 ;;
    -h|--help) sed -n '2,26p' "$0"; exit 0 ;;
    -*) echo "unknown flag: $1" >&2; exit 2 ;;
    *) REV=$1 ;;
  esac
  shift
done

HERE=$(cd "$(dirname "$0")" && pwd)
AUTO=$(cd "$HERE/.." && pwd)
REPO=$(git -C "$HERE" rev-parse --show-toplevel)
REMOTE=${REMOTE:-origin}
git -C "$REPO" fetch -q "$REMOTE" staging prod main
REV=${REV:-$REMOTE/staging}
SHA=$(git -C "$REPO" rev-parse --verify "${REV}^{commit}")
SHA12=${SHA:0:12}

BENCH=${BENCH:-root@78.232.61.137}
BENCH_KEY=${BENCH_KEY:-$HOME/.ssh/pt_bench_ed25519}
PROD_KEY=${PROD_KEY:-$HOME/.ssh/platinum_prod_ed25519}
PROD_CH_HOST=${PROD_CH_HOST:-ubuntu@51.158.248.121}
OUT=${OUT:-$HOME/.cache/platinum-preprod/$SHA12}
RUN=/var/lib/giga/preprod/$SHA12
SSHO=(-o BatchMode=yes -o IdentitiesOnly=yes -o ConnectTimeout=15 -o ServerAliveInterval=15)
bench() { ssh -i "$BENCH_KEY" "${SSHO[@]}" "$BENCH" "$@"; }
log() { printf '[%s] %s\n' "$(date -u +%T)" "$*"; }
env_fail() { log "ENVIRONMENT: $*"; exit 2; }

mkdir -p "$OUT"
STARTED=$(date -u +%Y-%m-%dT%H:%M:%SZ)
SUBJECT=$(git -C "$REPO" log -1 --format='%s' "$SHA" | cut -c1-120)
log "candidate $SHA12 ($REV): $SUBJECT"

# 1. prod's CH, by hash only
CH_WANT=$(ssh -i "$PROD_KEY" "${SSHO[@]}" "$PROD_CH_HOST" 'sha256sum /usr/local/bin/cloud-hypervisor' | cut -c1-12) \
  || env_fail "cannot read prod's Cloud Hypervisor hash from $PROD_CH_HOST"
log "prod CH $CH_WANT"

# 2. roll + proof
bench "mkdir -p $RUN"
if [ "$ROLL" = 1 ]; then
  log "lane-roll $SHA12 --proof (build, deploy CP + hosts, giga correctness, CH round)"
  rc=0; CH_WANT=$CH_WANT "$AUTO/lane-roll.sh" "$SHA" --proof || rc=$?
  log "lane-roll exit $rc"
else
  have=$(bench "curl -s --max-time 10 http://78.232.61.154:3000/ | python3 -c 'import sys,json; print(json.load(sys.stdin).get(\"sourceVersion\",\"\"))'" || true)
  [ "$have" = "git:$SHA12" ] || env_fail "--no-roll, but the lane serves '$have', not git:$SHA12"
fi
ROLL_STATUS=$(bench "cat /root/lane-roll/$SHA12/status 2>/dev/null" || true)
[ -n "$ROLL_STATUS" ] || ROLL_STATUS="no lane-roll status for $SHA12"
log "roll: $ROLL_STATUS"
bench "cp -f /var/lib/giga/lane-roll-$SHA12.jsonl $RUN/giga.jsonl 2>/dev/null; cp -f /root/lane-roll/$SHA12/ch_round.json $RUN/ch_round.json 2>/dev/null; true"

# 3. latency, lane then prod (context)
case "$ROLL_STATUS" in
  PASS*)
    scp -q -i "$BENCH_KEY" "${SSHO[@]}" "$HERE/lane-perf.py" "$BENCH:$RUN/lane-perf.py"
    log "lane-perf: $CYCLES cycles on the lane"
    bench "cd /opt/giga && /usr/local/bin/lane-run preprod-perf-$SHA12 --wait 1800 -- python3 -I $RUN/lane-perf.py $CYCLES lane > $RUN/perf.json" \
      || log "lane-perf failed; the report shows it"
    log "prod context: $CYCLES client-only cycles"
    bench "cd /opt/giga && python3 -I $RUN/lane-perf.py $CYCLES prod > $RUN/prod.json" || log "prod probe failed; context only"
    ;;
  *) log "roll did not pass: skipping latency" ;;
esac

# 4. report against the reference
REF=$(bench "cat /var/lib/giga/preprod/REFERENCE 2>/dev/null" || true)
FINISHED=$(date -u +%Y-%m-%dT%H:%M:%SZ)
python3 - "$OUT/meta.json" <<EOF
import json, sys
json.dump({"sha": "$SHA", "sha12": "$SHA12", "rev": "$REV", "subject": $(python3 -c 'import json,sys; print(json.dumps(sys.argv[1]))' "$SUBJECT"),
           "started": "$STARTED", "finished": "$FINISHED", "ch_want": "$CH_WANT",
           "roll_status": $(python3 -c 'import json,sys; print(json.dumps(sys.argv[1]))' "$ROLL_STATUS"),
           "reference": "$REF", "lane": "78.232.61.154 + 62.210.216.178, 62.210.216.164",
           "source": "preprod-gate.sh $REV"}, open(sys.argv[1], "w"), indent=1)
EOF
scp -q -i "$BENCH_KEY" "${SSHO[@]}" "$OUT/meta.json" "$BENCH:$RUN/meta.json"
for f in giga.jsonl ch_round.json perf.json prod.json; do
  scp -q -i "$BENCH_KEY" "${SSHO[@]}" "$BENCH:$RUN/$f" "$OUT/$f" 2>/dev/null || true
done
REFDIR=""
if [ -n "$REF" ] && [ "$REF" != "$SHA12" ]; then
  REFDIR=$HOME/.cache/platinum-preprod/$REF; mkdir -p "$REFDIR"
  for f in meta.json giga.jsonl perf.json; do
    scp -q -i "$BENCH_KEY" "${SSHO[@]}" "$BENCH:/var/lib/giga/preprod/$REF/$f" "$REFDIR/$f" 2>/dev/null || true
  done
fi
vrc=0; python3 "$HERE/report.py" --dir "$OUT" ${REFDIR:+--ref "$REFDIR"} --known "$HERE/known-failures.txt" || vrc=$?
scp -q -i "$BENCH_KEY" "${SSHO[@]}" "$OUT/metrics.json" "$OUT/report.html" "$BENCH:$RUN/"
if [ "$vrc" = 0 ] || [ "$SETREF" = 1 ]; then
  bench "echo $SHA12 > /var/lib/giga/preprod/REFERENCE"
  log "reference is now $SHA12"
fi
log "report: $OUT/report.html (bench: $RUN/report.html)"
exit "$vrc"
