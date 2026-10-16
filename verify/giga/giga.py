#!/usr/bin/env python3
"""giga eval: does Platinum work, and how fast does every kind of start feel.

  python3 verify/giga/giga.py list
  python3 verify/giga/giga.py run --target bench [--only correctness|perf] [--category integrity,startkind] [--check id,...]
  python3 verify/giga/giga.py run --target prod --cost light --out /var/lib/giga/results.jsonl
  python3 verify/giga/giga.py summary --in results.jsonl [--json summary.json]

Every check is in checks_*.py (see core.py for the contract). A run writes one
JSON line per check (status pass|fail|skip|error, timings, metrics) plus a run
header; `summary` folds the latest run per target into a pass matrix and the
start-kind latency table the panel shows. Exit code 1 when any correctness
check failed, so CI and release gates can use it directly.
"""
from __future__ import annotations

import argparse
import concurrent.futures as cf
import glob
import importlib
import json
import os
import sys
import time
import uuid

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import core  # noqa: E402


def load_checks():
    for path in sorted(glob.glob(os.path.join(os.path.dirname(os.path.abspath(__file__)), "checks_*.py"))):
        importlib.import_module(os.path.basename(path)[:-3])
    return core.REGISTRY


def select(reg, a, target):
    out = []
    for c in reg.values():
        if a.only and c.kind != a.only:
            continue
        if a.category and c.category not in a.category.split(","):
            continue
        if a.check and c.id not in a.check.split(","):
            continue
        allowed = a.cost.split(",") if a.cost else list(target.allow)
        if c.cost not in allowed:
            continue
        out.append(c)
    return out


def cmd_run(a):
    reg = load_checks()
    target = core.Target.load(a.target)
    checks = select(reg, a, target)
    run_id = time.strftime("%Y%m%dT%H%M%S", time.gmtime()) + "-" + uuid.uuid4().hex[:6]
    out = open(a.out, "a") if a.out else None
    header = {"run": run_id, "target": target.name, "header": True, "checks": [c.id for c in checks],
              "ts": time.time(), "host": os.uname().nodename}
    if out:
        out.write(json.dumps(header) + "\n")
        out.flush()
    results = []
    # Correctness checks run in parallel (they are independent and cheap); destructive
    # ones (host-side tricks, fleet-wide accounting) and perf checks run one at a time
    # afterwards so they neither disturb nor measure each other.
    corr = [c for c in checks if c.kind == "correctness" and c.cost != "destructive"]
    serial = [c for c in checks if c.kind == "correctness" and c.cost == "destructive"]
    perf = [c for c in checks if c.kind == "perf"]
    with cf.ThreadPoolExecutor(max(1, a.parallel)) as ex:
        for r in ex.map(lambda c: core.run_check(c, target, run_id), corr):
            results.append(r)
            _emit(r, out)
    for c in serial + perf:
        r = core.run_check(c, target, run_id)
        results.append(r)
        _emit(r, out)
    failed = [r for r in results if r["status"] in ("fail", "error") and r["kind"] == "correctness"]
    print(f"\n{target.name} run {run_id}: {sum(r['status'] == 'pass' for r in results)} pass, "
          f"{sum(r['status'] == 'fail' for r in results)} fail, {sum(r['status'] == 'error' for r in results)} error, "
          f"{sum(r['status'] == 'skip' for r in results)} skip")
    return 1 if failed else 0


def _emit(r, out):
    mark = {"pass": "PASS", "fail": "FAIL", "skip": "skip", "error": "ERR "}[r["status"]]
    t = " ".join(f"{k}={min(v) if len(v) == 1 else sorted(v)[len(v) // 2]:.0f}ms" for k, v in r["timings"].items())
    print(f"{mark} {r['check']:42s} {r['wall_ms'] / 1000:6.1f}s {t[:90]}  {r['detail'][:120] if r['status'] != 'pass' else ''}",
          flush=True)
    if out:
        out.write(json.dumps(r) + "\n")
        out.flush()


def cmd_summary(a):
    rows = [json.loads(x) for x in open(a.inp) if x.strip()]
    latest = {}
    for r in rows:
        if r.get("header"):
            latest[r["target"]] = r["run"]
    per_target = {}
    for r in rows:
        if r.get("header") or latest.get(r["target"]) != r["run"]:
            continue
        per_target.setdefault(r["target"], []).append(r)
    summ = {"ts": time.time(), "targets": {}}
    for tgt, rs in per_target.items():
        starts = {}
        for r in rs:
            if r["category"] == "startkind" and r["status"] == "pass":
                for k, v in r["timings"].items():
                    starts.setdefault(k, []).extend(v)
        summ["targets"][tgt] = {
            "run": latest[tgt],
            "pass": sum(r["status"] == "pass" for r in rs), "fail": sum(r["status"] == "fail" for r in rs),
            "error": sum(r["status"] == "error" for r in rs), "skip": sum(r["status"] == "skip" for r in rs),
            "failed": [{"check": r["check"], "detail": r["detail"][:300]} for r in rs if r["status"] in ("fail", "error")],
            "checks": {r["check"]: {"status": r["status"], "category": r["category"], "kind": r["kind"],
                                    "timings": {k: sorted(v)[len(v) // 2] for k, v in r["timings"].items() if v}} for r in rs},
            "start_kinds": {k: {"n": len(v), "p50": sorted(v)[len(v) // 2], "p90": sorted(v)[int(0.9 * (len(v) - 1))],
                                "max": max(v)} for k, v in starts.items()},
        }
    print(json.dumps(summ, indent=1)[:4000])
    if a.json:
        json.dump(summ, open(a.json, "w"))


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("list")
    r = sub.add_parser("run")
    r.add_argument("--target", required=True)
    r.add_argument("--only", choices=["correctness", "perf"])
    r.add_argument("--category")
    r.add_argument("--check")
    r.add_argument("--cost", help="comma list; default = what the target allows")
    r.add_argument("--parallel", type=int, default=4)
    r.add_argument("--out")
    s = sub.add_parser("summary")
    s.add_argument("--in", dest="inp", required=True)
    s.add_argument("--json")
    a = ap.parse_args()
    if a.cmd == "list":
        for c in load_checks().values():
            print(f"{c.id:44s} {c.kind:11s} {c.category:12s} {c.cost:11s} {c.doc.splitlines()[0][:70] if c.doc else ''}")
        return 0
    if a.cmd == "run":
        return cmd_run(a)
    return cmd_summary(a)


if __name__ == "__main__":
    sys.exit(main() or 0)
