#!/bin/bash
# storm-plan.sh: run each LOAD.md storm twice on the twin, release gates first.
# Takes the twin only when no queued rating has priority <= 0, the lock is free, and no suite /
# giga-bench slot starts within 35 min. One scenario per window, each capped at 30 min.
set -u
cd /  # /opt/giga is replaced wholesale by giga-sync: every window cd's into the current one
set -a; . /etc/bench-suite.env; set +a
export GIGA_LOAD=1 GIGA_TARGETS=/opt/giga/targets.json
OUT=/var/lib/giga/load-storms.jsonl
LOG=/var/lib/giga/load-storms.log
# item = check[@resume variants]; two rounds, each scenario >= 2 runs (resume split so each window fits 30 min)
PLAN=${PLAN:-"load.resume_storm@local,remote load.stop_storm load.fork_storm load.cold_template_wave load.resume_storm@mix load.resume_storm@local,remote load.stop_storm load.fork_storm load.cold_template_wave load.resume_storm@mix"}
last=""
log() { echo "$(date -u +%FT%TZ) $*" >> "$LOG"; }
logw() { [ "$1" = "$last" ] || log "$1"; last=$1; }
high_prio_waiting() {
  python3 - <<'PY'
import glob, json, sys
for f in glob.glob("/var/lib/bench-suite/queue/*.json"):
    try:
        if json.load(open(f)).get("priority", 5) <= 0:
            print(f.rsplit("/", 1)[1]); sys.exit(0)
    except Exception:
        pass
sys.exit(1)
PY
}
slot_soon() {  # a suite or giga-bench start within 35 min
  now=$(date +%s)
  for t in bench-suite.timer giga-bench.timer; do
    nx=$(systemctl show "$t" -p NextElapseUSecRealtime --value 2>/dev/null)
    [ -n "$nx" ] || continue
    ts=$(date -d "$nx" +%s 2>/dev/null) || continue
    [ $((ts - now)) -lt 2100 ] && [ $((ts - now)) -gt -60 ] && { echo "$t at $nx"; return 0; }
  done
  return 1
}
for item in $PLAN; do
  chk=${item%@*}; variants=""; [ "$item" != "$chk" ] && variants=${item#*@}
 rc=75
 while [ "$rc" = 75 ]; do  # 75 = twin-run lost the race for the lock: wait and try again
  while :; do
    if w=$(high_prio_waiting); then logw "wait: release gate queued ($w)"; sleep 60; continue; fi
    if [ -s /run/bench-twin.owner ] && flock -n /run/bench-twin.lock true 2>/dev/null; then :; fi
    if ! flock -n /run/bench-twin.lock true 2>/dev/null; then logw "wait: twin held by $(cat /run/bench-twin.owner 2>/dev/null)"; sleep 60; continue; fi
    if s=$(slot_soon); then logw "wait: $s"; sleep 60; continue; fi
    break
  done
  log "run $item"
  # SIGINT, not TERM: Python unwinds, so the check's own cleanup deletes its boxes; then sweep whatever is left
  GIGA_LOAD_RESUME_VARIANTS="$variants" /usr/local/bin/twin-run "storm-${chk#load.}" --wait 60 -- sh -c \
    "cd /opt/giga && timeout -s INT -k 120 1800 python3 -u giga.py run --target bench --cost destructive --check $chk --parallel 1 --out $OUT; \
     cd /opt/giga && python3 giga.py sweep --target bench --older-min 0" >> "$LOG" 2>&1
  rc=$?
  log "done $item rc=$rc"
  sleep 60
 done
done
log "plan complete"
