#!/usr/bin/env bash
# stop-remaining.sh <job> <release-sha> [--test-live]   — laptop
#
# Free the lane after preview-decision.sh exits 4 (a hillclimb loss): stop every run of the cohort
# that is not final yet, paced for the loadlab API's one-POST-per-10-s admission. The coordinator
# is left running on purpose: it sees the stopped runs as final, posts the decision over the 8
# native loads, and publishes the regression on the PR. Refuses unless the cohort is a benchmark
# cohort (qualified pin: a test-live baseline's correctness runs are never cut short) and all 8
# natives are final. --test-live overrides the first rule for a test-live cohort that can no longer
# become a baseline (an INVALID native), to free the lane for the next one.
set -euo pipefail
JOB=${1:?job id}; REL=${2:?worker release sha}; ALLOW=${3:-}
[ -z "$ALLOW" ] || [ "$ALLOW" = --test-live ] || { echo "third argument must be --test-live" >&2; exit 2; }
bench() { ssh -i ~/.ssh/pt_bench_ed25519 -o BatchMode=yes -o ConnectTimeout=20 root@78.232.61.137 "$@"; }
bench "python3 - $JOB /var/lib/giga/pr-bench/epochs/$REL/loadlab $ALLOW" <<'PY'
import json, pathlib, sys, time, urllib.error, urllib.request
job, root = sys.argv[1], pathlib.Path(sys.argv[2])
m = json.load(open(f"/var/lib/giga/pr-bench/jobs/{job}/manifest.json"))
final = ("done", "failed", "stopped")
def state(rid):
    # The worker's own finality rule (_observation_finalized): terminal and after-exit work done.
    s = json.load(open(root / rid / "status.json")) if rid and (root / rid / "status.json").exists() else {}
    return s.get("state") if (s.get("after_exit") or {}).get("done") is True else None
if m.get("pin_state") != "qualified" and sys.argv[3:] != ["--test-live"]:
    print("refused: not a benchmark cohort (no qualified pin)"); sys.exit(3)
natives = [e.get("id") for e in m["jobs"] if e.get("native")]
if len(natives) != 8 or any(state(rid) not in final for rid in natives):
    print("refused: the 8 native loads are not all final"); sys.exit(3)
token = open("/etc/giga/pr-benchmark-api.token").read().strip()
stopped = 0
for e in m["jobs"]:
    rid = e.get("id")
    raw = json.load(open(root / rid / "status.json")).get("state") if rid and (root / rid / "status.json").exists() else None
    if not rid or raw in final:  # already stopping or stopped; its after-exit work is in progress
        continue
    for attempt in range(6):
        req = urllib.request.Request(f"http://127.0.0.1:39533/v1/runs/{rid}/stop", method="POST", data=b"{}",
                                     headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"})
        try:
            urllib.request.urlopen(req, timeout=30).read(); stopped += 1; break
        except urllib.error.HTTPError as err:
            if err.code != 429:
                raise
            time.sleep(11)
    time.sleep(11)
print(f"stopped {stopped} runs; the coordinator stays up to post the decision")
PY
