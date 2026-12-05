#!/usr/bin/env python3
"""B-side executor of a locked bench session (run.py Worker). Started as
`flock -w 1800 /tmp/sfsperf.lock timeout 900 python3 lockworker.py`: it says
{"locked": true} once running (so the lock is held), then runs each
{"id", "cmd"} line from stdin with bash, concurrently, answering
{"id", "rc", "out", "err"}. Exits on stdin EOF; timeout(1) bounds it to 15 min."""
import json
import subprocess
import sys
import threading

mu = threading.Lock()


def run(m):
    p = subprocess.run(["bash", "-c", m["cmd"]], capture_output=True, text=True)
    with mu:
        sys.stdout.write(json.dumps({"id": m["id"], "rc": p.returncode, "out": p.stdout, "err": p.stderr}) + "\n")
        sys.stdout.flush()


print(json.dumps({"locked": True}), flush=True)
ts = []
for ln in sys.stdin:
    t = threading.Thread(target=run, args=(json.loads(ln),))
    t.start()
    ts.append(t)
for t in ts:
    t.join()
