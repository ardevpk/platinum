"""Burst browsers (apps/api/src/config.ts browserCpuBurstFor; browsers/image.ts BURST_VCPUS; host-agent cpu_burst.go).

limits.org_overrides[org].browserCpuBurst = true gives the org browsers that are charged as the default
2 vCPU, 2 GiB sandbox (placement, the warm pool, its own pool, billing, GET /v1/browsers/limits) and run
4 vCPU threads: their own template is captured by a 4 vCPU builder, the restore names the threads to the
host, and the host caps the VM at 4 cores and weighs it as its 2. Until that template is captured on the
host a create lands on, the browser is a plain 2 vCPU one. The override is set with the target's
operator credential and put back after.

- browsers.cpu_burst_switch (light): the admin PATCH takes a boolean only, and never beside browserVcpu 4;
  everything put back as it was.
- browsers.cpu_burst (heavy): with the grant, GET /v1/browsers/limits still says 2 vCPU and 2048 MB, the
  browser's sandbox reads cpu 2, its guest has 4 CPUs and about 2 GiB, and four CPU-bound workers in it run
  together at more than the 2 cores it is charged (the host's cap is above 200%); timed as
  browser_cpu_burst_create, with the measured parallel speedup as the metric cpu_burst_speedup.
No operator credential: Skip.
"""
import time

import gutil as g
from core import Fail, Skip, check
from checks_browsers import _operator_key, browsers_on, failure_metric

FIELD = "browserCpuBurst"
OTHER = "browserVcpu"

# One CPU-bound worker alone, then four at once, in the guest: the ms of each, one line.
_SPEEDUP_JS = (
    "const {Worker}=require('worker_threads');"
    "const job=`let s=0;for(let i=0;i<2e8;i++)s+=i;require('worker_threads').parentPort.postMessage(s)`;"
    "const run=n=>new Promise(r=>{const t=Date.now();let d=0;for(let i=0;i<n;i++){const w=new Worker(job,{eval:true});"
    "w.on('message',()=>{w.terminate();if(++d===n)r(Date.now()-t)})}});"
    "(async()=>{const a=await run(1);const b=await run(4);console.log(a+' '+b)})()"
)


def _as(key):
    return {"Authorization": f"Bearer {key}"}


def _override(ctx, admin, org, body, expect=200):
    code, b, _ = ctx.req("PATCH", f"/internal/admin/org-overrides/{g.q(org)}", body, retry_503=False, headers=_as(admin))
    if code != expect:
        raise Fail(f"PATCH /internal/admin/org-overrides/{org} {body} -> {code} (wanted {expect}): {str(b)[:240]}")
    return b if isinstance(b, dict) else {}


def _org(ctx):
    code, me, _ = ctx.req("GET", "/v1/me")
    org = me.get("orgId") if code == 200 and isinstance(me, dict) else None
    if not org:
        raise Fail(f"GET /v1/me -> {code}: {str(me)[:160]}")
    return org


def _read(ctx, admin, org):
    """The org's entry for the two fields, as the answer to a PATCH that changes no behaviour: the grant
    set false (what an absent one reads as). _restore puts the field back as it was."""
    b = _override(ctx, admin, org, {"set": {FIELD: False}})
    return {k: v for k, v in (b.get("old") or {}).items() if k in (FIELD, OTHER)}


def _restore(ctx, admin, org, old):
    """Both fields back to `old`: unset first, then set, so browserVcpu 4 and the grant are never stored together."""
    entry = {}
    gone = [f for f in (FIELD, OTHER) if f not in old]
    if gone:
        entry = _override(ctx, admin, org, {"unset": gone}).get("entry") or {}
    keep = {f: old[f] for f in (FIELD, OTHER) if f in old}
    if keep:
        entry = _override(ctx, admin, org, {"set": keep}).get("entry") or {}
    back = {k: v for k, v in entry.items() if k in (FIELD, OTHER)}
    if back != old:
        raise Fail(f"after the restore the org reads {back}, not {old}")


@check("browsers.cpu_burst_switch", "browsers", kind="correctness", cost="light", serial=True)
def browsers_cpu_burst_switch(ctx):
    """The burst grant: a boolean, never beside browserVcpu 4, put back after."""
    admin = _operator_key(ctx)
    if not admin:
        raise Skip("no operator credential for this target: burst browsers are granted per org by an override")
    org = _org(ctx)
    old = _read(ctx, admin, org)
    try:
        if OTHER in old:
            _override(ctx, admin, org, {"unset": [OTHER]})
        for bad in ("true", 1, 4):
            _override(ctx, admin, org, {"set": {FIELD: bad}}, expect=400)
        r = _override(ctx, admin, org, {"set": {FIELD: True}})
        if (r.get("entry") or {}).get(FIELD) is not True:
            raise Fail(f"the org's entry does not read {FIELD} true after the PATCH: {str(r.get('entry'))[:200]}")
        # One size or the other: 4 vCPU is refused while the grant is on.
        _override(ctx, admin, org, {"set": {OTHER: 4, "maxCpu": 4, "maxRamMb": 4096}}, expect=400)
        r = _override(ctx, admin, org, {"set": {FIELD: False}})
        if (r.get("entry") or {}).get(FIELD) is not False:
            raise Fail(f"the org's entry does not read {FIELD} false after the PATCH: {str(r.get('entry'))[:200]}")
    finally:
        _restore(ctx, admin, org, old)


def _guest(ctx, sid):
    out = ctx.exec(sid, "nproc; awk '/MemTotal/ {print $2}' /proc/meminfo", timeout_ms=20000)[0]
    lines = [x.strip() for x in str(out).splitlines() if x.strip()]
    if len(lines) >= 2 and all(x.isdigit() for x in lines[:2]):
        return int(lines[0]), int(lines[1])
    return None, None


@check("browsers.cpu_burst", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_cpu_burst(ctx):
    """A burst browser is charged 2 vCPU and 2 GiB and runs 4 vCPU threads past 2 cores."""
    admin = _operator_key(ctx)
    if not admin:
        raise Skip("no operator credential for this target: burst browsers are granted per org by an override")
    with browsers_on(ctx), failure_metric(ctx):
        org = _org(ctx)
        old = _read(ctx, admin, org)
        try:
            if OTHER in old:
                _override(ctx, admin, org, {"unset": [OTHER]})
            _override(ctx, admin, org, {"set": {FIELD: True}})
            code, lim, _ = ctx.req("GET", "/v1/browsers/limits")
            size = (lim or {}).get("browser_size") if isinstance(lim, dict) else None
            if code != 200 or not size or (size.get("cpu"), size.get("ram_mb")) != (2, 2048):
                raise Fail(f"GET /v1/browsers/limits -> {code}: browser_size {size}, not the 2 vCPU / 2048 MB it is charged")
            # Until the burst template is built and captured on the host a create lands on, a burst org's
            # browser is a plain 2 vCPU one: create until one has 4 CPUs, within the template's first build.
            deadline, tries, last = time.monotonic() + 900, 0, None
            while True:
                tries += 1
                t = time.monotonic()
                code, b, _ = ctx.req("POST", "/v1/browsers", {"name": "giga-cpu-burst", "idle_timeout_minutes": 5}, timeout=240, retry_503=False)
                ms = int((time.monotonic() - t) * 1000)
                if code != 201 or not isinstance(b, dict) or b.get("status") != "running":
                    raise Fail(f"create a burst browser -> {code}: {str(b)[:200]}")
                try:
                    cpus, mem_kb = _guest(ctx, b["sandbox_id"])
                    last = (cpus, mem_kb)
                    if cpus == 4:
                        ctx.time("browser_cpu_burst_create", ms)
                        break
                    if cpus != 2:
                        raise Fail(f"a burst org's browser has {cpus} CPUs: neither its 4 threads nor a plain 2 vCPU browser's")
                    if time.monotonic() > deadline:
                        raise Fail(f"no burst browser after {tries} creates in 15 minutes: every one had 2 CPUs (its template never captured where it landed)")
                finally:
                    if (last or (None,))[0] != 4:
                        ctx.req("DELETE", f"/v1/browsers/{b['id']}", timeout=120)
                time.sleep(20)
            ctx.metric("cpu_burst_creates", tries)
            try:
                # MemTotal is 2 GiB less what the guest kernel keeps: its RAM is the charged size's.
                if not mem_kb or not 1_600_000 <= mem_kb <= 2_200_000:
                    raise Fail(f"a burst browser's guest has {mem_kb} kB of memory, not about 2 GiB")
                code, sbx, _ = ctx.req("GET", f"/v1/sandboxes/{g.q(b['sandbox_id'])}")
                sbx = sbx if isinstance(sbx, dict) else {}
                charged = (sbx.get("cpu"), sbx.get("ramMb", sbx.get("ram_mb")))
                if code != 200 or charged != (2, 2048):
                    raise Fail(f"GET /v1/sandboxes/{b['sandbox_id']} -> {code}: cpu and memory {charged}; a burst browser is charged 2 vCPU and 2048 MB")
                # Four CPU-bound workers together against one alone: past 2 only with the host's cap above
                # 200% (a VM capped at its 2 vCPU charge reads about 2). Best of three, so a busy moment on the
                # host does not decide it.
                best = 0.0
                for _ in range(3):
                    out = ctx.exec(b["sandbox_id"], f'node -e "{_SPEEDUP_JS}"', timeout_ms=90000)[0]
                    parts = str(out).split()
                    if len(parts) < 2 or not all(p.isdigit() for p in parts[:2]):
                        raise Fail(f"the guest's CPU probe printed {str(out)[:120]!r}")
                    one, four = int(parts[0]), int(parts[1])
                    best = max(best, 4 * one / max(four, 1))
                    if best >= 2.6:
                        break
                ctx.metric("cpu_burst_speedup", round(best, 2))
                if best < 2.6:
                    raise Fail(f"four CPU-bound workers in a burst browser ran {best:.2f}x one alone (best of 3): "
                               "the host held the VM to about its 2 vCPU charge (an agent without cpu_burst.go, or a host with no idle cores)")
            finally:
                ctx.req("DELETE", f"/v1/browsers/{b['id']}", timeout=120)
        finally:
            _restore(ctx, admin, org, old)
