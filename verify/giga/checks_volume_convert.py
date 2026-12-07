"""Move a block drive onto a shared volume from the API (docs/volumes.md, "Move a block volume onto a
shared volume"): a written block volume in drive mode, a dry run, POST /convert {"to": "shared"}, GET
/convert until it ends, then every file reads back byte for byte from the shared volume under the same
name. A second move answers 409 already_shared, and a git-mode block volume is 409 not_drive_mode."""
from __future__ import annotations

import time

from checks_deep_volumes import _VOL, Vols, get, must_put, sha
from core import Fail, Skip, check

# Folders, an empty file, a 3 MiB file (more than one shared-volume chunk) and a name with spaces.
_FILES = {
    "/a.txt": b"alpha\n",
    "/empty": b"",
    "/dir/b.json": b'{"b": 1}\n',
    "/dir/deep/c.bin": bytes(range(256)) * 12_288,
    "/dir/with space.txt": b"spaced\n",
}


@check("volume.convert.drive_to_shared", "volume", kind="correctness", cost="light", needs=("fleet",))
def convert_drive_to_shared(ctx):
    """A block drive with five files moves onto a shared volume in place: the dry run is 200 eligible,
    the POST is 202 running, GET /convert ends done/converted with type sharedfs, GET /v1/volumes reads
    type sharedfs under the same id, and every file reads back with the same bytes. Converting it again
    is 409 already_shared; a git-mode block volume is 409 not_drive_mode."""
    with _VOL:
        vols = Vols(ctx)
        try:
            _convert(ctx, vols)
        finally:
            vols.cleanup()


def _convert(ctx, vols):
    v, made = vols.make("conv", type="block", sync_mode="drive")
    for path, data in _FILES.items():
        must_put(ctx, v, path, data)

    ctx.metric("reached", "dry_run")
    code, b, _ = ctx.req("POST", f"/v1/volumes/{v}/convert", {"to": "shared", "dry_run": True}, retry_503=False)
    if code == 503 and isinstance(b, dict) and b.get("code") == "sharedfs_unavailable":
        raise Skip(f"shared volumes are not served on {ctx.t.name}")
    if code != 200 or not (b or {}).get("eligible"):
        raise Fail(f"dry run -> {code}: {str(b)[:200]}")

    ctx.metric("reached", "convert")
    t0 = time.monotonic()
    code, run, _ = ctx.req("POST", f"/v1/volumes/{v}/convert", {"to": "shared"}, retry_503=False)
    if code != 202 or (run or {}).get("state") != "running":
        raise Fail(f"POST convert -> {code}: {str(run)[:200]}")
    end = time.monotonic() + 600
    st = run
    while time.monotonic() < end:
        code, st, _ = ctx.req("GET", f"/v1/volumes/{v}/convert")
        if code != 200:
            raise Fail(f"GET convert -> {code}: {str(st)[:200]}")
        if st.get("state") != "running":
            break
        time.sleep(2)
    ctx.time("volume_convert_total", (time.monotonic() - t0) * 1000)
    if st.get("state") != "done" or st.get("result") != "converted" or st.get("type") != "sharedfs":
        raise Fail(f"convert ended {st.get('state')}/{st.get('result')} type={st.get('type')}: {str(st.get('detail'))[:300]}")

    code, after, _ = ctx.req("GET", f"/v1/volumes/{v}")
    if code != 200 or after.get("type") != "sharedfs" or after.get("id") != made.get("id"):
        raise Fail(f"GET volume after -> {code} type={(after or {}).get('type')} id={(after or {}).get('id')} (was {made.get('id')})")

    ctx.metric("reached", "read_back")
    bad = []
    for path, data in _FILES.items():
        code, body, _ = get(ctx, v, path)
        if code != 200 or sha(body) != sha(data):
            bad.append(f"{path}: {code}, {len(body or b'')} bytes (want {len(data)})")
    if bad:
        raise Fail("files differ on the shared side: " + "; ".join(bad))

    code, b, _ = ctx.req("POST", f"/v1/volumes/{v}/convert", {"to": "shared"}, retry_503=False)
    if code != 409 or (b or {}).get("code") != "already_shared":
        raise Fail(f"second convert -> {code}: {str(b)[:200]}")

    git, _ = vols.make("convgit", type="block", sync_mode="git")
    code, b, _ = ctx.req("POST", f"/v1/volumes/{git}/convert", {"to": "shared"}, retry_503=False)
    if code != 409 or (b or {}).get("code") != "not_drive_mode":
        raise Fail(f"convert of a git-mode volume -> {code}: {str(b)[:200]}")
