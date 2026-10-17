#!/usr/bin/env python3
"""Nightly Load Lab battery: run every catalog preset through the Load Lab API, then compare
each with the previous night's run of the same preset.

  python3 loadlab_nightly.py            # submit all presets, wait, compare, alert
  python3 loadlab_nightly.py --dry-run  # show what would be submitted

A preset is a regression when, compared with its previous night:
  - any workflow grade got worse (✓ -> ~ or ✗, ~ -> ✗);
  - state_loss > 0, or leaked > 0 (always, regardless of the previous night);
  - a check's fail rate went up by more than 5 percentage points.
A regression raises a Better Stack event (same DSN as the prod synthetic, /etc/giga/alert.dsn);
every night writes /var/lib/giga/loadlab/nightly/<date>.json (served next to the panel data).
Runs queue on their target's lock in the engine; nothing here preempts anything.
"""
from __future__ import annotations

import argparse
import json
import os
import time
import urllib.error
import urllib.request

API = os.environ.get("LOADLAB_API", "http://127.0.0.1:8090/v1")
TOKEN_FILE = os.environ.get("LOADLAB_TOKEN_FILE", "/etc/giga/loadlab.token")
OUT_DIR = "/var/lib/giga/loadlab/nightly"
RANK = {"✓": 0, "~": 1, "✗": 2}
TERMINAL = {"done", "failed", "stopped"}


def call(method, path, body=None, timeout=60):
    tok = open(TOKEN_FILE).read().strip()
    req = urllib.request.Request(API + path, method=method, data=json.dumps(body).encode() if body is not None else None,
                                 headers={"Authorization": f"Bearer {tok}", "Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read() or b"null")


def unwrap(x, key):
    return x.get(key, x) if isinstance(x, dict) else x


def previous(preset_id, before_id):
    """The latest finished run of this preset that is not tonight's."""
    runs = unwrap(call("GET", "/runs?limit=200"), "runs") or []
    for r in runs:
        if r.get("id") == before_id or r.get("state") != "done":
            continue
        if (r.get("preset") or (r.get("spec") or {}).get("preset")) == preset_id or r.get("label", "").startswith(f"[nightly {preset_id}]"):
            return r["id"]
    return None


def regressions(now, prev):
    out = []
    s, p = now.get("summary") or {}, (prev or {}).get("summary") or {}
    if (s.get("state_loss") or 0) > 0:
        out.append(f"state_loss {s['state_loss']}")
    if (s.get("leaked") or 0) > 0:
        out.append(f"leaked {s['leaked']}")
    for w, g in (s.get("grades") or {}).items():
        pg = (p.get("grades") or {}).get(w)
        if pg in RANK and g in RANK and RANK[g] > RANK[pg]:
            out.append(f"{w} {pg} -> {g}: {'; '.join((s.get('why') or {}).get(w) or [])[:160]}")
    for c, v in (s.get("checks") or {}).items():
        pv = (p.get("checks") or {}).get(c) or {}
        def rate(x):
            n = (x.get("pass") or 0) + (x.get("fail") or 0)
            return (x.get("fail") or 0) / n if n else 0.0
        if pv and rate(v) - rate(pv) > 0.05:
            out.append(f"check {c} fail rate {rate(pv):.0%} -> {rate(v):.0%}")
    return out


def alert(title, body):
    """Better Stack via the prod synthetic's sender (/opt/giga/alert.py send(), DSN in /etc/giga/alert.dsn)."""
    import sys
    sys.path.insert(0, "/opt/giga")
    try:
        import alert as giga_alert
        giga_alert.send(title, level="error", tags={"kind": "loadlab-nightly"}, extra={"detail": body[:4000]})
    except Exception as e:  # noqa: BLE001 — a failed alert must not hide the report
        print(f"[nightly] alert failed: {e}", flush=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--wait-h", type=float, default=10.0)
    a = ap.parse_args()
    cat = unwrap(call("GET", "/catalog"), "catalog")
    presets = cat.get("presets") or []
    date = time.strftime("%Y-%m-%d", time.gmtime())
    jobs = []
    for p in presets:
        spec = dict(p["spec"])
        spec["label"] = f"[nightly {p['id']}] " + spec.get("label", p["id"])
        spec["preset"] = p["id"]
        if a.dry_run:
            print("would submit", p["id"], spec["target"], spec.get("duration_s"))
            continue
        r = unwrap(call("POST", "/runs", spec), "run")
        jobs.append({"preset": p["id"], "id": r["id"], "target": spec["target"]})
        print(f"[nightly] {p['id']} -> {r['id']} ({spec['target']})", flush=True)
    if a.dry_run:
        return 0
    deadline = time.time() + a.wait_h * 3600
    pending = {j["id"] for j in jobs}
    while pending and time.time() < deadline:
        for rid in list(pending):
            r = unwrap(call("GET", f"/runs/{rid}"), "run")
            if r.get("state") in TERMINAL:
                pending.discard(rid)
        time.sleep(60)
    report = {"date": date, "ts": time.time(), "runs": []}
    bad = []
    for j in jobs:
        r = unwrap(call("GET", f"/runs/{j['id']}"), "run")
        prev_id = previous(j["preset"], j["id"])
        prev = unwrap(call("GET", f"/runs/{prev_id}"), "run") if prev_id else None
        regs = regressions(r, prev) if r.get("state") == "done" else [f"run ended {r.get('state')}"]
        report["runs"].append({**j, "state": r.get("state"), "previous": prev_id,
                               "grades": (r.get("summary") or {}).get("grades"), "regressions": regs})
        if regs:
            bad.append(f"{j['preset']} ({j['id']} vs {prev_id}): " + "; ".join(regs))
    if pending:
        report["unfinished"] = sorted(pending)
        bad.append(f"{len(pending)} run(s) did not finish within {a.wait_h} h")
    os.makedirs(OUT_DIR, exist_ok=True)
    json.dump(report, open(f"{OUT_DIR}/{date}.json", "w"), indent=1)
    json.dump(report, open(f"{OUT_DIR}/latest.json", "w"), indent=1)
    print(json.dumps(report, indent=1)[:3000])
    if bad:
        alert(f"giga Load Lab nightly: {len(bad)} regression(s) {date}", "\n".join(bad))
    return 1 if bad else 0


if __name__ == "__main__":
    raise SystemExit(main())
