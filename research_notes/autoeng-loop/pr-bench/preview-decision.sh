#!/usr/bin/env bash
# preview-decision.sh <job> <release-sha>   — laptop
#
# The worker posts a benchmark cohort's speed decision only after all 65 runs, about 20 h, but
# the decision reads only the 8 native loads (~4.4 h). Once those are final, this computes the same
# decision now: the installed release's own benchmark_receipts.decide(), with its persistence
# replaced by a no-op, so nothing is written and the coordinator's later decision is unaffected.
#
# Exit 0: PASS, eligible, worst-load ratio <= 1.00 (a hillclimb win; let the correctness runs finish).
# Exit 4: FAIL or worst-load ratio > 1.00 (a loss; stop-remaining.sh frees the lane, and the bot
#         still posts the regression, because its decision needs only the 8 native loads).
# Exit 3: not decidable yet (no qualified pin, natives unfinished, or INVALID evidence).
set -euo pipefail
JOB=${1:?job id}; REL=${2:?worker release sha}
bench() { ssh -i ~/.ssh/pt_bench_ed25519 -o BatchMode=yes -o ConnectTimeout=20 root@78.232.61.137 "$@"; }
bench "cd /opt/platinum-pr-bench/releases/$REL/verify/giga && GIGA_TARGETS=/etc/giga/pr-benchmark-targets.json \
  GIGA_LOADLAB_DIR=/var/lib/giga/pr-bench/epochs/$REL/loadlab \
  GIGA_SOURCE_SHA256=\$(python3 -c 'import json; print(json.load(open(\"/etc/giga/pr-benchmark.json\"))[\"source_sha256\"])') \
  python3 - $JOB /var/lib/giga/pr-bench/epochs/$REL/loadlab" <<'PY'
import json, pathlib, sys
sys.path.insert(0, ".")
import benchmark_receipts
job, root = sys.argv[1], pathlib.Path(sys.argv[2])
m = json.load(open(f"/var/lib/giga/pr-bench/jobs/{job}/manifest.json"))
if m.get("pin_state") != "qualified":
    print("no qualified pin:", m.get("pin_state"), m.get("performance_blocker")); sys.exit(3)
ids = [e.get("id") for e in m["jobs"] if e.get("native")]
def state(rid):
    # The worker's own finality rule (_observation_finalized): terminal and after-exit work done.
    s = json.load(open(root / rid / "status.json")) if rid and (root / rid / "status.json").exists() else {}
    return s.get("state") if (s.get("after_exit") or {}).get("done") is True else None
states = [state(rid) for rid in ids]
if len(ids) != 8 or any(s not in ("done", "failed", "stopped") for s in states):
    print(f"natives not final: {sum(s in ('done', 'failed', 'stopped') for s in states)}/8"); sys.exit(3)
benchmark_receipts._store = lambda *args, **kwargs: None  # preview: persist nothing
result = benchmark_receipts.decide(str(root), m["pin_id"], m["manifest_sha256"], ids)["result"]
metric = result.get("metric")
print("status:", result.get("status"), "| eligible:", result.get("eligible"),
      "| worst-load ratio:", f"{metric:.3f}" if isinstance(metric, (int, float)) else metric)
for load, ratio in sorted((result.get("ratios_by_load") or {}).items(), key=lambda kv: -kv[1]):
    print(f"  {load:28s} {ratio:.3f}")
for reason in result.get("reasons") or []:
    print("  reason:", reason.get("code"), str(reason.get("detail"))[:160])
if result.get("status") == "FAIL" or (isinstance(metric, (int, float)) and metric > 1):
    sys.exit(4)
sys.exit(0 if result.get("status") == "PASS" and result.get("eligible") is True else 3)
PY
