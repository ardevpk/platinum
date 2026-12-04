"""A burst of creates spreads over the fleet (apps/api/src/scheduler.ts hostInFlightDepth, notePendingSpawn).

With placement.reserve_before_spawn_tx a create reserves its host before its spawn transaction, and its
host_commands row (what the in-flight depth key counts) is only visible once that transaction commits. So a
burst that arrives within one transaction's time read depth 0 everywhere and the lottery placed it on its
weights, which do not move within a second: on Dev (2026-12-04) 19 of 20 creates at once landed on one host.
The control plane now also counts its own placements of the last 2 s.

The check reads the ready hosts with the operator key (meta.admin_key_file), creates 3 per host at once (at
most 15, under the per-IP spawn burst of 20) in the smallest shape, and fails when any host took more than
twice its even share. Every sandbox is deleted.
"""
from __future__ import annotations

import json
import os
from collections import Counter
from concurrent.futures import ThreadPoolExecutor

import gutil as g
from core import Fail, Skip, check

PER_HOST = 3
MAX_BURST = 15


def _admin(ctx):
    p = ctx.t.meta.get("admin_key_file")
    return open(os.path.expanduser(p)).read().strip() if p and os.path.exists(os.path.expanduser(p)) else None


@check("placement.burst_spreads_over_hosts", "placement", kind="correctness", cost="heavy", needs=("fleet",))
def burst_spreads_over_hosts(ctx):
    """3 creates per ready host, all at once: no host takes more than twice its even share."""
    admin = _admin(ctx)
    if not admin:
        raise Skip("needs the operator key (meta.admin_key_file) to count the ready hosts")
    code, body = g.raw(ctx, "GET", "/v1/admin/hosts", auth=False, timeout=30,
                       headers={"Authorization": f"Bearer {admin}"})
    rows = g.jbody(body)
    rows = rows.get("hosts", rows) if isinstance(rows, dict) else rows
    if code != 200 or not isinstance(rows, list):
        raise Fail(f"GET /v1/admin/hosts -> {code}: {str(body)[:160]}")
    ready = [h for h in rows if isinstance(h, dict) and h.get("state") == "ready"
             and (h.get("hb_age_s") is None or float(h.get("hb_age_s")) < 60)
             and str((h.get("metadata") or {}).get("cordoned", "")) != "true" and not h.get("pool")]
    if len(ready) < 2:
        raise Skip(f"{len(ready)} ready general-pool host(s): nothing to spread over")
    n = min(MAX_BURST, PER_HOST * len(ready))
    if ctx.created + n > ctx.t.budget_sandboxes:
        raise Skip("sandbox budget")
    spec = json.dumps({"template": ctx.t.template, "cpu": 1, "ram_mb": 512, "wait": True,
                       "metadata": {"giga_run": ctx.run_id}}).encode()

    def one(_):
        c, b = g.raw(ctx, "POST", "/v1/sandboxes", data=spec, timeout=180, headers={"Content-Type": "application/json"})
        return c, g.jbody(b) or {}

    with ThreadPoolExecutor(max_workers=n) as pool:
        made = list(pool.map(one, range(n)))
    for _, b in made:
        if isinstance(b, dict) and b.get("id"):
            ctx.created += 1
            ctx.sandboxes.append(b["id"])
    bad = [(c, str(b)[:120]) for c, b in made if c not in (200, 201, 202) or not (b or {}).get("host_id")]
    if bad:
        raise Fail(f"{len(bad)} of {n} creates failed or named no host: {bad[:2]}")
    split = Counter(b["host_id"] for _, b in made)
    share = -(-n // len(ready))
    ctx.metric("burst_creates", n)
    ctx.metric("burst_hosts_ready", len(ready))
    ctx.metric("burst_hosts_used", len(split))
    ctx.metric("burst_max_on_one_host", max(split.values()))
    if max(split.values()) > 2 * share:
        raise Fail(f"{n} creates at once over {len(ready)} ready hosts: one host took {max(split.values())} "
                   f"(even share {share}): {dict(split)}")
