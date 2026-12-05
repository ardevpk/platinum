"""One org's own guest disk limits (apps/api/src/config.ts orgDiskLimits, host-agent vm_disklimits.go).

Every host caps each guest disk with PT_VM_DISK_MBPS / PT_VM_DISK_IOPS (vm_ratelimit.go): prod runs
200 MB/s and 10000 IOPS, so a 256 MB write + sync in a rootfs measured 345-386 MB/s on NVMe (one full
200 MB bucket plus 200 MB/s of refill). limits.org_overrides[org].vmDiskMBps / vmDiskIOPS give one org
its own numbers in place of the host's, sent to the host on every command that brings a VM up.

The check:
  - gives its own org vmDiskMBps 2000 with the operator key (meta.admin_key_file);
  - waits for every control-plane node to load it, creates a sandbox, and writes 1 GiB with
    `dd ... oflag=direct` in it, recording the throughput (disk_seq_write_mbps);
  - asks the sandbox's host (when the target gives host access) for the host agent's PT_VM_DISK_MBPS
    and for the root disk's limiter in CH's vm.info. When the host limits disk, the root disk must
    carry the org's 2000 MB/s bucket and the write must pass 300 MB/s. Without host access, or on a
    host that does not limit disk, the number is recorded and the check passes with a note;
  - puts the org's override back as it was.
Other sandboxes of the same org booted during the window also get 2000 MB/s (never less than the host's
200), so no other check is slowed.
"""
from __future__ import annotations

import json
import os
import re

import gutil as g
from core import Fail, Skip, check, request_pause

SETTLE_S = 45  # app_config refreshes every 20 s on every control-plane node (config.ts REFRESH_MS)
FIELDS = ("vmDiskMBps",)
GRANT_MBPS = 2000
MIN_MBPS = 300
WRITE_MIB = 1024


def _admin_key(ctx):
    path = ctx.t.meta.get("admin_key_file")
    if path and os.path.exists(os.path.expanduser(path)):
        return open(os.path.expanduser(path)).read().strip() or None
    return None


def _as(ctx, key, method, path, data=None):
    return g.raw(ctx, method, path, data=data, auth=False, retry_429=False, timeout=30,
                 headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"})


def _patch(ctx, admin, org, body):
    code, b = _as(ctx, admin, "PATCH", f"/internal/admin/org-overrides/{org}", json.dumps(body).encode())
    b = g.jbody(b)
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"PATCH /internal/admin/org-overrides/{org} {body} -> {code}: {str(b)[:200]}")
    return b


def parse_host_view(out):
    """(host PT_VM_DISK_MBPS or None, root disk bandwidth bucket bytes or None) from the host query."""
    host_mbps = None
    m = re.search(r"^PT_VM_DISK_MBPS=\s*(\d+)\s*$", out or "", re.M)
    if m:
        host_mbps = int(m.group(1))
    bucket = None
    i = (out or "").find("{")
    if i >= 0:
        try:
            info = json.loads(out[i:])
            disks = [d for d in ((info.get("config") or {}).get("disks") or []) if d.get("serial") != "pt-kmod"]
            bw = ((disks[0].get("rate_limiter_config") or {}).get("bandwidth") or {}) if disks else {}
            bucket = bw.get("size")
        except (ValueError, AttributeError, IndexError):
            bucket = None
    return host_mbps, bucket


def _host_view(ctx, sid):
    """The host agent's disk flag and the root disk's CH limiter, or (None, None) without host access."""
    cmd = ("P=$(systemctl show -p MainPID --value platinum-host-agent); "
           "sudo -n tr '\\0' '\\n' < /proc/$P/environ | grep -E '^PT_VM_DISK_MBPS=' ; "
           f"sudo -n curl -s --max-time 5 --unix-socket /var/platinum/data/vms/{sid}/api.sock http://localhost/api/v1/vm.info")
    try:
        return parse_host_view(g.host_ssh(cmd, timeout=60, ctx=ctx, sid=sid))
    except Skip:
        return None, None


@check("limits.org_disk_allowance", "limits", kind="correctness", cost="light", needs=("fleet",))
def org_disk_allowance(ctx):
    """An org's own vmDiskMBps 2000 replaces the host's per-disk cap: a 1 GiB direct write in a new sandbox
    passes 300 MB/s on a host that limits disk (prod 200 MB/s), and the root disk's CH limiter is 2000 MB/s."""
    admin = _admin_key(ctx)
    if not admin:
        raise Skip("needs the operator key (meta.admin_key_file)")
    code, me = ctx.req("GET", "/v1/me", timeout=20)[:2]
    org = me.get("orgId") if code == 200 and isinstance(me, dict) else None
    if not org:
        raise Fail(f"GET /v1/me -> {code}: {str(me)[:160]}")
    old = (_patch(ctx, admin, org, {"set": {"vmDiskMBps": GRANT_MBPS}}).get("old") or {})
    try:
        request_pause(ctx, SETTLE_S)
        sid, _ = ctx.create()
        out, _, _ = ctx.exec(sid, f"s=$(date +%s%N); dd if=/dev/zero of=/root/f bs=1M count={WRITE_MIB} oflag=direct status=none; "
                                  "e=$(date +%s%N); rm -f /root/f; echo $((e - s))", timeout_ms=180000)
        ns = int((out.strip().splitlines() or ["0"])[-1] or 0)
        if ns <= 0:
            raise Fail(f"dd timing unreadable: {out[:120]!r}")
        mbps = round(WRITE_MIB * 1048576 / 1e6 / (ns / 1e9), 1)
        ctx.metric("disk_seq_write_mbps", mbps)
        host_mbps, bucket = _host_view(ctx, sid)
        if host_mbps is None and bucket is None:
            ctx.note(f"no host access: {mbps} MB/s recorded, the host's own disk limit unknown")
            return
        ctx.metric("host_disk_mbps_flag", host_mbps or 0)
        if not host_mbps:
            ctx.note(f"the host does not limit disk (PT_VM_DISK_MBPS unset): {mbps} MB/s recorded; root disk bucket {bucket}")
            return
        if bucket != GRANT_MBPS * 1_000_000:
            raise Fail(f"root disk limiter {bucket} bytes/s, wanted the org's {GRANT_MBPS * 1_000_000} "
                       f"in place of the host's PT_VM_DISK_MBPS={host_mbps}")
        if mbps <= MIN_MBPS:
            raise Fail(f"1 GiB direct write ran {mbps} MB/s with vmDiskMBps {GRANT_MBPS} (host {host_mbps} MB/s); wanted > {MIN_MBPS}")
    finally:
        back = {k: old[k] for k in FIELDS if k in old}
        gone = [k for k in FIELDS if k not in old]
        _patch(ctx, admin, org, {**({"set": back} if back else {}), **({"unset": gone} if gone else {})})
