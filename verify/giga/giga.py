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


def load_openapi(src):
    import urllib.request
    if src.startswith("http"):  # Cloudflare answers 403 to urllib's default User-Agent
        raw = urllib.request.urlopen(urllib.request.Request(src, headers={"User-Agent": "giga-eval/1"}), timeout=30).read()
    else:
        raw = open(src, "rb").read()
    return json.loads(raw)


def operations(spec, skip_tags=("internal",)):
    """[(tag, METHOD, template, regex)] for every operation outside skip_tags, most specific first."""
    import re
    ops = []
    for path, item in spec.get("paths", {}).items():
        for m, op in item.items():
            if m.lower() not in ("get", "post", "put", "patch", "delete"):
                continue
            tag = (op.get("tags") or ["untagged"])[0]
            if tag in skip_tags:
                continue
            rx = re.compile("^" + re.sub(r"\\{[^/]+?\\}", "[^/]+", re.escape(path)) + "$")
            ops.append((tag, m.upper(), path, rx))
    ops.sort(key=lambda o: (o[2].count("{"), -len(o[2])))  # literal segments beat parameters
    return ops


def cmd_coverage(a):
    """Which operations of the public API did a run exercise, and did a PASSING check do it?"""
    spec = load_openapi(a.openapi)
    skip = tuple(t for t in ("internal", "admin") if t not in (a.include or "").split(","))
    ops = operations(spec, skip)
    rows = [json.loads(x) for x in open(a.inp) if x.strip()]
    runs = {r["run"] for r in rows if r.get("header") and (not a.target or r["target"] == a.target)}
    if a.latest and runs:
        runs = {max(runs)}
    hit, hit_pass = {}, {}
    for r in rows:
        if r.get("header") or r.get("run") not in runs:
            continue
        for call in r.get("calls", []):
            m, p, code = call.split(" ", 2)
            for tag, om, tpl, rx in ops:
                if om == m and rx.match(p):
                    key = f"{om} {tpl}"
                    hit.setdefault(key, set()).add(r["check"])
                    if r["status"] == "pass":
                        hit_pass.setdefault(key, set()).add(r["check"])
                    break
    by_tag = {}
    for tag, om, tpl, _ in ops:
        key = f"{om} {tpl}"
        t = by_tag.setdefault(tag, {"total": 0, "exercised": 0, "passing": 0, "uncovered": []})
        t["total"] += 1
        t["exercised"] += key in hit
        t["passing"] += key in hit_pass
        if key not in hit_pass:
            t["uncovered"].append(key)
    total = sum(t["total"] for t in by_tag.values())
    passing = sum(t["passing"] for t in by_tag.values())
    print(f"coverage of {total} public operations: {passing} exercised by a passing check ({100 * passing / max(total, 1):.0f}%)")
    for tag, t in sorted(by_tag.items(), key=lambda kv: -kv[1]["total"]):
        print(f"  {tag:12s} {t['passing']:3d}/{t['total']:<3d} passing   {t['exercised'] - t['passing']:2d} exercised-but-failing")
    out = {"ts": time.time(), "total": total, "passing": passing, "by_tag": by_tag,
           "checks_per_op": {k: sorted(v) for k, v in hit_pass.items()}}
    if a.json:
        json.dump(out, open(a.json, "w"), indent=1)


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
    cv = sub.add_parser("coverage")
    cv.add_argument("--openapi", default="https://api.platinum.dev/openapi.json")
    cv.add_argument("--in", dest="inp", required=True)
    cv.add_argument("--target")
    cv.add_argument("--latest", action="store_true", help="only the latest run of the target")
    cv.add_argument("--include", help="also count these normally skipped tags, e.g. admin")
    cv.add_argument("--json")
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
    if a.cmd == "coverage":
        return cmd_coverage(a)
    return cmd_summary(a)


if __name__ == "__main__":
    sys.exit(main() or 0)
