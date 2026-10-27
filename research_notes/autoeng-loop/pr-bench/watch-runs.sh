#!/usr/bin/env bash
# One line per finished run of a cohort (verdict + FAIL reasons). Exits when no run is queued/running.
JOB=${1:-pr-2030-3efbbea932a978842eb009e7b4ce1e569242b9b0}
EPOCH=${2:-/var/lib/giga/pr-bench/epochs/3efbbea932a978842eb009e7b4ce1e569242b9b0/loadlab}
seen="${SEEN:-}"
while :; do
  out=$(ssh -i ~/.ssh/pt_bench_ed25519 -o BatchMode=yes -o ConnectTimeout=20 root@78.232.61.137 "python3 - $JOB $EPOCH" <<'PY' 2>/dev/null
import json, pathlib, sys
job, R = sys.argv[1], pathlib.Path(sys.argv[2])
m = json.load(open(f"/var/lib/giga/pr-bench/jobs/{job}/manifest.json"))
left = 0
for e in m["jobs"]:
    rid = e.get("id")
    if not rid or not (R / rid / "status.json").exists():
        left += 1
        continue
    s = json.load(open(R / rid / "status.json"))
    if s.get("state") not in ("done", "failed", "stopped"):
        left += 1
        continue
    summ = json.load(open(R / rid / "summary.json")) if (R / rid / "summary.json").exists() else {}
    dp = s.get("dynamic_progress") or {}
    fails = "; ".join(f"{r.get('code')}:{r.get('scope')}: {str(r.get('detail'))[:160]}"
                      for r in summ.get("verdict_reasons") or [] if r.get("outcome") == "FAIL")
    print(f"RUN {rid} {e['preset']} {s.get('state')} verdict={summ.get('verdict')} "
          f"cases={dp.get('passed')}/{dp.get('defined')} {fails}")
print(f"LEFT {left}")
PY
)
  [ -n "$out" ] || { sleep 120; continue; }
  while IFS= read -r line; do
    case "$line" in
      RUN*) id=$(echo "$line" | awk '{print $2}'); case " $seen " in *" $id "*) ;; *) echo "$line" | cut -c1-600; seen="$seen $id";; esac ;;
      LEFT*) left=${line#LEFT }; [ "$left" = 0 ] && { echo "ALL RUNS FINAL"; exit 0; } ;;
    esac
  done <<< "$out"
  sleep 120
done
