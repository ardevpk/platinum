#!/usr/bin/env bash
# one-load.sh <load-id> <label>  — run ONE native load exactly as the cohort would (same compiled payload,
# current runtime identity) through the installed PR-bench producer, wait for it, and print the verdict,
# W5/W6/W7 continuity and per-host disk/network/iowait. For fast A/B on a failing load without a cohort.
set -euo pipefail
LOAD=${1:?load id}; LABEL=${2:?label}
bench() { ssh -i ~/.ssh/pt_bench_ed25519 -o BatchMode=yes -o ConnectTimeout=20 -o ServerAliveInterval=30 root@78.232.61.137 "$@"; }
rid=$(bench "cd /opt/platinum-pr-bench/current/verify/giga && set -a && . /etc/giga/pr-benchmark-api.env && set +a && python3 - $LOAD $LABEL" <<'PY'
import json, sys, urllib.request
sys.path.insert(0, ".")
import benchmark_plan
load, label = sys.argv[1], sys.argv[2]
tok = open("/etc/giga/pr-benchmark-api.token").read().strip()
def call(m, p, body=None):
    r = urllib.request.Request("http://127.0.0.1:39533/v1" + p, method=m, data=json.dumps(body).encode() if body is not None else None,
                               headers={"Authorization": "Bearer " + tok, "Content-Type": "application/json"})
    with urllib.request.urlopen(r, timeout=120) as x:
        return json.load(x)
spec = dict(benchmark_plan.plan()["native"]["payloads"][load])
spec["expected_runtime_identity"] = call("GET", "/benchmark/runtime?target=lane")["runtime_identity"]
spec["label"] = f"experiment {label}"
print(call("POST", "/runs", spec)["id"])
PY
)
echo "submitted $rid ($LOAD, $LABEL)"
EPOCH=$(bench "python3 -c 'import json; print(json.load(open(\"/etc/giga/pr-benchmark.json\"))[\"loadlab_root\"])'")
while :; do
  st=$(bench "python3 -c 'import json; print(json.load(open(\"$EPOCH/$rid/status.json\")).get(\"state\"))'" 2>/dev/null || echo unknown)
  case "$st" in done|failed|stopped) break ;; esac
  sleep 120
done
bench "python3 - $EPOCH/$rid" <<'PY'
import json, sys, pathlib, collections
d = pathlib.Path(sys.argv[1]); s = json.load(open(d / "summary.json")); st = json.load(open(d / "status.json"))
print("verdict:", s.get("verdict"), "| cases:", (st.get("dynamic_progress") or {}).get("passed"), "/", (st.get("dynamic_progress") or {}).get("defined"))
for r in s.get("verdict_reasons") or []:
    if r.get("outcome") == "FAIL": print("  FAIL", r.get("code"), r.get("scope"), str(r.get("detail"))[:220])
w = (s.get("evidence") or {}).get("workflows") or {}
for k in ("W5", "W6", "W7"):
    for rep in (w.get(k) or {}).get("repetitions") or []:
        c = rep.get("continuity") or {}
        print(f"  {k} {rep.get('grade')} gap={c.get('max_gap_ms')} ws_gap={c.get('ws_max_gap_ms')} lat_p99={(c.get('latency_ms') or {}).get('p99')} ws_p99={(c.get('websocket_rtt_ms') or {}).get('p99')}")
rows = [json.loads(l) for l in open(d / "telemetry.jsonl") if '"host"' in l]
q = lambda v, p: sorted(v)[int(p * (len(v) - 1))] if v else None
by = collections.defaultdict(list)
for r in rows: by[r["h"]].append(r)
for h, rs in sorted(by.items()):
    f = lambda k: [r.get(k) or 0 for r in rs]
    print(f"  {h} cpu p90={q(f('cpu_pct'),.9)} iowait p90/max={q(f('iowait_pct'),.9)}/{max(f('iowait_pct'))} disk_w p90/max={q(f('disk_w_mbs'),.9)}/{max(f('disk_w_mbs'))} dirty_mb max={max(f('dirty_mb'))} net_tx p90/max={q(f('net_tx_mbs'),.9)}/{max(f('net_tx_mbs'))}")
PY
