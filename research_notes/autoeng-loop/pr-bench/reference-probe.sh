#!/usr/bin/env bash
# Can test-live native runs serve as a benchmark reference? Offline export of a cohort's 8 native runs
# through the installed receipts code (no SUT, no pin written). Usage: reference-probe.sh <job> <release-sha>
set -euo pipefail
JOB=${1:-pr-2030-3efbbea932a978842eb009e7b4ce1e569242b9b0}
REL=${2:-3efbbea932a978842eb009e7b4ce1e569242b9b0}
ssh -i ~/.ssh/pt_bench_ed25519 -o BatchMode=yes root@78.232.61.137 "cd /opt/platinum-pr-bench/releases/$REL/verify/giga && \
  GIGA_TARGETS=/etc/giga/pr-benchmark-targets.json GIGA_LOADLAB_DIR=/var/lib/giga/pr-bench/epochs/$REL/loadlab \
  GIGA_SOURCE_SHA256=\$(sed -n 's/^GIGA_SOURCE_SHA256=//p' /root/pr-bench-install/$REL/pr-benchmark-api.env) \
  python3 - $JOB /var/lib/giga/pr-bench/epochs/$REL/loadlab" <<'PY'
import json, sys
sys.path.insert(0, ".")
import benchmark_plan, benchmark_receipts
job, root = sys.argv[1], sys.argv[2]
m = json.load(open(f"/var/lib/giga/pr-bench/jobs/{job}/manifest.json"))
ids = [e["id"] for e in m["jobs"] if e.get("native")]
feature_ids = benchmark_plan.plan()["selection"]["feature_ids"]
receipt, context = benchmark_receipts.export_runs(root, ids, "reference", feature_ids)
print("native verdict:", context["native_verdict"], "| receipt status:", receipt["status"],
      "| common runtime:", bool(context["runtime_identity"]))
print("per-load:", [(l.get("load_id"), l.get("product_verdict")) for l in receipt["loads"]])
print("export errors:", receipt["export_errors"] or "none")
PY
