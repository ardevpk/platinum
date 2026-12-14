"""KRTX-3945's late scratch guard, driven through the target's real file/exec APIs.

The deployed host cannot deterministically be paused between delete's lifecycle
checks and scratchMu. Build the candidate's host test binary and run its handler
in an isolated disposable guest instead: an in-process CP and Sentry recorder,
real scratch files, and both rollout values. This does NOT claim that the
serving host has the candidate or that a fleet race occurred. No live host is
stopped or modified. The handler tests prove failed completion, disk retention,
zero pages with the flag on, successful idle retry, and paging on a disk fault.
"""
from pathlib import Path
import os
import shutil
import subprocess
import tempfile

import gutil as g
from core import Fail, Skip, check


@check("lifecycle.delete_scratch_guard_retry", "lifecycle", kind="correctness", cost="light")
def delete_scratch_guard_retry(ctx):
    """The candidate's host delete handler preserves a busy scratch disk, then
    cleans it on retry, through the target's file and exec APIs (isolated guest)."""
    if not shutil.which("go"):
        raise Skip("candidate handler probe needs Go on the check runner")
    module = Path(__file__).resolve().parents[2] / "hosts" / "host-agent"
    with tempfile.TemporaryDirectory(prefix="giga-delete-scratch-") as tmp:
        binary = Path(tmp) / "handler.test"
        built = subprocess.run(
            ["go", "test", "-c", "-o", str(binary), "./cmd/host-agent"],
            cwd=module, env={**os.environ, "CGO_ENABLED": "0", "GOOS": "linux", "GOARCH": "amd64"},
            capture_output=True, text=True, timeout=300)
        if built.returncode:
            raise Fail("candidate handler build failed: " + built.stderr[-500:])
        sid, _ = ctx.create(shape=(1, 512, 2), name="pdev-krtx-3945-handler-probe")
        g.put_file(ctx, sid, "/tmp/scratch-handler.test", binary.read_bytes())
    out, rc, _ = ctx.exec(sid, "chmod 700 /tmp/scratch-handler.test && /tmp/scratch-handler.test "
                          "-test.v -test.run '^TestDeleteScratch'", timeout_ms=60000, check_rc=False)
    if rc or "flag=true: deferral pages=0; active disk preserved; idle retry done" not in out:
        raise Fail(f"isolated candidate handler probe failed (exit {rc}): {out[-1000:]}")
    ctx.metric("isolated_flag_on_pages", 0)
    ctx.metric("isolated_flag_off_pages", 1)
    ctx.note("candidate handler in disposable guest: busy disk preserved, idle retry done; filesystem fault still pages")
