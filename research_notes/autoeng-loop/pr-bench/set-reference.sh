#!/usr/bin/env bash
# usage: set-reference.sh <job-id> <release-sha>
# When the cohort's 8 native loads are final: export them through the installed receipts code.
# Only a PASS native verdict with a 'pass' receipt and no export errors becomes reference_run_ids.
# The lane environment bench-candidate.sh recorded for the job becomes the reference's
# (/etc/giga/pr-benchmark-lane-env.ref), so benchmark mode can refuse a lane that changed since.
set -euo pipefail
JOB=$1; REL=$2
bench() { ssh -i ~/.ssh/pt_bench_ed25519 -o BatchMode=yes -o ConnectTimeout=20 root@78.232.61.137 "$@"; }
log() { printf '[%s] %s\n' "$(date -u +%H:%M:%SZ)" "$*"; }
log "waiting for the 8 native loads of $JOB"
while :; do
  n=$(bench "python3 - $JOB /var/lib/giga/pr-bench/epochs/$REL/loadlab" <<'PY' 2>/dev/null || echo 0
import json, pathlib, sys
job, root = sys.argv[1], pathlib.Path(sys.argv[2])
m = json.load(open(f"/var/lib/giga/pr-bench/jobs/{job}/manifest.json"))
st = lambda rid: json.load(open(root / rid / "status.json")).get("state") if (root / rid / "status.json").exists() else None
print(sum(st(e["id"]) in ("done", "failed", "stopped") for e in m["jobs"] if e.get("native") and e.get("id")))
PY
)
  [ "$n" = 8 ] && break
  sleep 300
done
log "8/8 native loads final; exporting"
bench "cd /opt/platinum-pr-bench/releases/$REL/verify/giga && GIGA_TARGETS=/etc/giga/pr-benchmark-targets.json \
  GIGA_LOADLAB_DIR=/var/lib/giga/pr-bench/epochs/$REL/loadlab \
  GIGA_SOURCE_SHA256=\$(python3 -c 'import json; print(json.load(open(\"/etc/giga/pr-benchmark.json\"))[\"source_sha256\"])') \
  python3 - $JOB /var/lib/giga/pr-bench/epochs/$REL/loadlab" <<'PY'
import json, os, shutil, sys, time
sys.path.insert(0, ".")
import benchmark_plan, benchmark_receipts, pr_benchmark_worker
job, root = sys.argv[1], sys.argv[2]
m = json.load(open(f"/var/lib/giga/pr-bench/jobs/{job}/manifest.json"))
ids = [e["id"] for e in m["jobs"] if e.get("native")]
receipt, context = benchmark_receipts.export_runs(root, ids, "reference", benchmark_plan.plan()["selection"]["feature_ids"])
verdicts = [(l.get("load_id"), l.get("product_verdict")) for l in receipt["loads"]]
print("per-load:", verdicts)
print("native verdict:", context["native_verdict"], "| receipt:", receipt["status"], "| export errors:", receipt["export_errors"] or "none")
if context["native_verdict"] != "PASS" or receipt["status"] != "pass" or receipt["export_errors"] or not context["runtime_identity"]:
    print("NOT A REFERENCE: hillclimbing stays UNKNOWN until a cohort passes all 8 loads")
    sys.exit(3)
path = "/etc/giga/pr-benchmark.json"
cfg = json.load(open(path))
shutil.copy2(path, f"{path}.pre-reference-{time.strftime('%Y%m%dT%H%M%SZ', time.gmtime())}")
cfg["reference_run_ids"] = ids
tmp = path + ".tmp"
with open(tmp, "w") as f:
    json.dump(cfg, f, indent=2); f.write("\n")
os.chmod(tmp, 0o600); os.replace(tmp, path)
pr_benchmark_worker.load_config(path)
print("REFERENCE SET:", ids)
PY
bench "install -m 0644 /var/lib/giga/pr-bench/lane-env/$JOB.txt /etc/giga/pr-benchmark-lane-env.ref" \
  && log "reference lane environment: /etc/giga/pr-benchmark-lane-env.ref (from $JOB)" \
  || log "WARNING: no lane environment recorded for $JOB; benchmark mode refuses until /etc/giga/pr-benchmark-lane-env.ref exists"
