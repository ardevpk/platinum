"""A volume mount's image map on its host: vold's in-memory map of the mount's base image (a sha per 1 MiB
block, held by 4 GiB segment, a hole segment holding nothing) and base.bin, its local copy of that map under
the host's volume data dir (mounts/<mount>/g<gen>/base.bin: the image size, then a raw 32-byte sha per
block). Each open logs what the map holds: `[vold] <mount> image map: <n> MiB image, <s> of <S> segments
hold blocks, <p> blocks present, held <h> KiB (flat <f> KiB)`, f being one sha per block of the image."""
import hashlib
import re
import time

import gutil as g
from checks_deep_volumes import _VOL, Vols, _host_log, get, mount_of
from core import Fail, Skip, check

MIB = 1 << 20
MOUNTS = "/var/platinum/data/vol/mounts"
MAP_LINE = re.compile(r"\[vold\] (\S+) image map: (\d+) MiB image, (\d+) of (\d+) segments hold blocks, "
                      r"(\d+) blocks present, held (\d+) KiB \(flat (\d+) KiB\)")


def parse_map_line(text, mount_id):
    """The newest image map line of mount_id in text, as a dict, or None."""
    found = None
    for line in text.splitlines():
        m = MAP_LINE.search(line)
        if m and m.group(1) == mount_id:
            found = {"image_mib": int(m.group(2)), "segs_held": int(m.group(3)), "segs": int(m.group(4)),
                     "present": int(m.group(5)), "held_kib": int(m.group(6)), "flat_kib": int(m.group(7))}
    return found


def map_line(ctx, sid, mount_id, timeout=60):
    """The host's image map line for the mount's open."""
    if not re.fullmatch(r"[\w-]+", str(mount_id)):
        raise Fail(f"mount id {mount_id!r}")
    got = {}

    def seen():
        got["v"] = parse_map_line(_host_log(ctx, sid, "30 min ago", f"{mount_id} image map:"), mount_id)
        return got["v"]
    return g.until(seen, timeout, 3, f"{mount_id}: the host's image map line (vold logs it at open)")


def vold_rss_kib(ctx, sid):
    """(VmRSS, VmHWM) of the host's volume daemon in KiB, read as root."""
    out = g.host_ssh("sudo -n sh -c 'p=$(pgrep -of \"host-agent __vold\"); grep -E \"^Vm(RSS|HWM):\" /proc/$p/status'",
                     timeout=30, ctx=ctx, sid=sid)
    vals = dict(re.findall(r"^Vm(RSS|HWM):\s+(\d+) kB$", out, re.M))
    if set(vals) != {"RSS", "HWM"}:
        raise Fail(f"the host's vold status: {out[:200]!r}")
    return int(vals["RSS"]), int(vals["HWM"])


def write_commit_read(ctx, sid, vol, name, mib=8):
    """mib MiB of random bytes written at /data/<name> in the guest, committed, read back through the API."""
    ctx.exec(sid, f"head -c {mib * MIB} /dev/urandom > /data/{name} && sha256sum /data/{name} > /root/{name}.sum && sync",
             timeout_ms=120000)
    want = ctx.exec(sid, f"cut -d' ' -f1 /root/{name}.sum")[0].strip()
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/volumes/%2Fdata/commit", {"wait": True}, timeout=180)
    if code != 200:
        raise Fail(f"commit of /data/{name} -> {code}: {str(b)[:160]}")
    if hashlib.sha256(get(ctx, vol, f"/{name}")[1]).hexdigest() != want:
        raise Fail(f"/data/{name} did not read back after its commit")


@check("volume.image_map_follows_data", "volume", kind="correctness", cost="heavy")
def image_map_follows_data(ctx):
    """A new volume's mount holds an image map that follows what the image holds, not its size: the open's
    image map line says it holds at most an eighth of a sha per block of the image (a fresh ext4 volume holds
    a few blocks per 4 GiB segment), and files written through the mount commit and read back through the
    API, twice (the second commit's map is copied from the first's)."""
    with _VOL:
        vols = Vols(ctx)
        try:
            _, made = vols.make("imagemap")
            vol = made.get("id") or made["name"]
            sid, _ = ctx.create(volumes={"/data": {"volume": vol}})
            g.until(lambda: (mount_of(ctx, sid, "/data") or {}).get("state") == "mounted", 90, 1, "/data mounted")
            mount = mount_of(ctx, sid, "/data")
            m = map_line(ctx, sid, mount["id"])
            ctx.note(f"{mount['id']}: {m['image_mib'] >> 10} GiB image, {m['segs_held']} of {m['segs']} segments hold "
                     f"blocks, {m['present']} blocks present: map holds {m['held_kib']} KiB, flat {m['flat_kib']} KiB")
            ctx.metric("image_map_held_kib", m["held_kib"])
            ctx.metric("image_map_flat_kib", m["flat_kib"])
            if m["flat_kib"] != (m["image_mib"] * 32 + 1023) // 1024:
                raise Fail(f"image map line {m}: flat {m['flat_kib']} KiB is not 32 bytes per MiB of the image")
            if m["segs"] != (m["image_mib"] + 4095) // 4096 or m["segs_held"] > m["segs"]:
                raise Fail(f"image map line {m}: not one segment per 4 GiB of the image")
            if m["held_kib"] * 8 > m["flat_kib"]:
                raise Fail(f"the open map holds {m['held_kib']} KiB of a {m['image_mib'] >> 10} GiB image, "
                           f"want at most an eighth of the flat {m['flat_kib']} KiB")
            write_commit_read(ctx, sid, vol, "map1.bin")
            write_commit_read(ctx, sid, vol, "map2.bin")
            ctx.note("two 8 MiB files written through the mount committed and read back")
        finally:
            vols.cleanup()


class TibVolume:
    """A volume of the 1024 GiB size class, made with the org's per-volume ceiling raised to it by an org
    override (as volume.deep.override_size_class_1tib does), the override put back as it was on exit.
    Needs the target's admin token (skipped without one)."""

    def __init__(self, ctx, vols, tag):
        self.ctx, self.vols, self.tag = ctx, vols, tag

    def _patch(self, body):
        from checks_load_cp import admin_req
        r = admin_req(self.ctx, "PATCH", f"/internal/admin/org-overrides/{g.q(self.org)}", body)
        return isinstance(r, dict) and r.get("ok") is True, r

    def __enter__(self):
        from checks_load_cp import admin_req
        if not g.admin_token(self.ctx):
            raise Skip("no admin token for this target: a 1 TiB volume needs an org override")
        self.org = self.ctx.req("GET", "/v1/me")[1].get("orgId")
        detail = admin_req(self.ctx, "GET", f"/internal/admin/orgs/{g.q(self.org)}/volume-limits")
        if not isinstance(detail, dict) or "effective" not in detail:
            raise Fail(f"volume-limits -> {str(detail)[:200]}")
        self.was = {f: (detail.get("override") or {}).get(f) for f in ("volMaxGiB", "volMaxStoredGiB")}
        stored = detail["effective"].get("volMaxStoredGiB") or 0
        ok, r = self._patch({"set": {"volMaxStoredGiB": stored, "volMaxGiB": 1024}})
        if not ok:
            raise Fail(f"volMaxGiB 1024 with a stored budget -> {str(r)[:200]}")
        end = time.time() + 300
        while True:  # the 1024 GiB empty image may still be building on this object store
            try:
                _, made = self.vols.make(self.tag)
                break
            except Fail as e:
                if "503" not in str(e) or time.time() > end:
                    raise
                time.sleep(10)
        self.vol = made.get("id") or made["name"]
        self.size = int(made.get("size_limit_bytes") or 0)
        return self

    def __exit__(self, *exc):
        back = {"set": {f: x for f, x in self.was.items() if x is not None},
                "unset": [f for f, x in self.was.items() if x is None]}
        if not back["set"]:
            back.pop("set")
        ok, r = self._patch(back)
        if not ok:
            self.ctx.note(f"the org override could not be put back ({str(r)[:160]}): {self.was}")
        return False


def base_bin(ctx, sid, mount_id):
    """The mount's newest generation's base.bin on sid's host: apparent and allocated bytes and its header
    (the image size). Read as root, as vold owns it."""
    if not re.fullmatch(r"[\w-]+", str(mount_id)):
        raise Fail(f"mount id {mount_id!r}")
    script = (f"d=$(ls -d {MOUNTS}/{mount_id}/g* 2>/dev/null | sort -V | tail -1); f=\"$d/base.bin\"; "
              "[ -f \"$f\" ] || exit 0; echo size=$(stat -c %s \"$f\"); echo alloc=$(( $(stat -c %b \"$f\") * 512 )); "
              "echo hdr=$(od -An -t u8 -N 8 \"$f\" | tr -d \" \")")
    out = g.host_ssh(f"sudo -n sh -c '{script}'", timeout=60, ctx=ctx, sid=sid)
    vals = dict(re.findall(r"^(size|alloc|hdr)=(\d+)$", out, re.M))
    return {k: int(v) for k, v in vals.items()} if set(vals) == {"size", "alloc", "hdr"} else None


@check("volume.base_bin_streamed", "volume", kind="correctness", cost="heavy")
def base_bin_streamed(ctx):
    """A 1 TiB volume's mount writes base.bin behind each commit without holding a copy of the whole map: the
    volume daemon's peak RSS over three one-block commits (each followed by its base.bin write) grows by less
    than half of base.bin's 32 MiB, and base.bin keeps its format (the image size, then 32 bytes per block)
    and the files read back. Where vold's heap already has 32 MiB free the old build passes this too; it
    never fails a build that streams."""
    with _VOL:
        vols = Vols(ctx)
        try:
            with TibVolume(ctx, vols, "basebin") as tv:
                sid, _ = ctx.create(volumes={"/data": {"volume": tv.vol}})
                g.until(lambda: (mount_of(ctx, sid, "/data") or {}).get("state") == "mounted", 120, 1, "/data mounted")
                mount = mount_of(ctx, sid, "/data")
                bb = g.until(lambda: base_bin(ctx, sid, mount["id"]), 60, 2, f"{mount['id']}: base.bin on the host")
                nb = tv.size // MIB
                if bb["size"] != 8 + 32 * nb or bb["hdr"] != tv.size:
                    raise Fail(f"base.bin {bb} of a {tv.size >> 30} GiB image, want {8 + 32 * nb} bytes headed by the size")
                g.host_ssh("sudo -n sh -c 'echo 5 > /proc/$(pgrep -of \"host-agent __vold\")/clear_refs'", timeout=30, ctx=ctx, sid=sid)
                rss0, _ = vold_rss_kib(ctx, sid)
                for i in range(3):
                    write_commit_read(ctx, sid, tv.vol, f"bb{i}.bin", mib=1)
                time.sleep(5)  # base.bin is written behind the commit
                _, hwm = vold_rss_kib(ctx, sid)
                grow = hwm - rss0
                after = base_bin(ctx, sid, mount["id"]) or {}
                ctx.note(f"{mount['id']}: base.bin {bb['size'] / MIB:.1f} MiB ({bb['alloc'] / MIB:.1f} MiB allocated); vold RSS "
                         f"{rss0 >> 10} MiB, peak {hwm >> 10} MiB over three commits")
                ctx.metric("vold_peak_growth_mib_3_commits_1tib", round(grow / 1024, 1))
                if after.get("size") != bb["size"]:
                    raise Fail(f"base.bin after the commits: {after}, want {bb['size']} bytes")
                if grow * 1024 * 2 >= bb["size"]:
                    raise Fail(f"vold's peak RSS grew {grow >> 10} MiB over three commits of a {tv.size >> 30} GiB volume: "
                               f"want under half its {bb['size'] >> 20} MiB base.bin")
        finally:
            vols.cleanup()


def mount_format(ctx, sid, mount_id):
    """The storage format of the mount's newest generation (its state.json policy; 1 when unset).
    vold writes state.json indented (json.MarshalIndent), so the field reads `"format": 2`. The pattern
    holds no quote characters of its own: the script runs inside sh -c '...', where a single quote would
    end the script and a bare double quote would be dropped."""
    script = (f"d=$(ls -d {MOUNTS}/{mount_id}/g* 2>/dev/null | sort -V | tail -1); "
              "grep -oE \"format.: *[0-9]+\" \"$d/state.json\" | head -1")
    out = g.host_ssh(f"sudo -n sh -c '{script}'", timeout=30, ctx=ctx, sid=sid)
    m = re.search(r"format.:\s*(\d+)", out)
    return int(m.group(1)) if m else 1


@check("volume.recipe_hints_cold_read", "volume", kind="correctness", cost="heavy")
def recipe_hints_cold_read(ctx):
    """A format 2 volume of the 1024 GiB class read cold: 64 files written and committed by one sandbox read
    back byte for byte in a second, whose mount names the image's blocks to the store (recipe-bundle hints,
    one group of 64 blocks at a time; a group of holes keeps nothing) before its first read. The volume
    daemon's peak RSS over the cold read is recorded."""
    with _VOL:
        vols = Vols(ctx)
        try:
            with TibVolume(ctx, vols, "hints") as tv:
                sid, _ = ctx.create(volumes={"/data": {"volume": tv.vol}})
                g.until(lambda: (mount_of(ctx, sid, "/data") or {}).get("state") == "mounted", 120, 1, "/data mounted")
                mount = mount_of(ctx, sid, "/data")
                fmt = mount_format(ctx, sid, mount["id"])
                if fmt != 2:
                    raise Skip(f"the new volume is format {fmt}; recipe-bundle hints are format 2's")
                ctx.exec(sid, "mkdir -p /data/h && for i in $(seq 1 64); do head -c 1048576 /dev/urandom > /data/h/f$i; done; "
                         "cd /data/h && ls | sort | xargs sha256sum | sha256sum | cut -d' ' -f1 > /root/h.sum; sync", timeout_ms=180000)
                want = ctx.exec(sid, "cat /root/h.sum")[0].strip()
                code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/volumes/%2Fdata/commit", {"wait": True}, timeout=180)
                if code != 200:
                    raise Fail(f"commit -> {code}: {str(b)[:160]}")
                ctx.delete(sid)
                rd, _ = ctx.create(volumes={"/data": {"volume": tv.vol, "read_only": True}})
                g.until(lambda: (mount_of(ctx, rd, "/data") or {}).get("state") == "mounted", 120, 1, "/data mounted read-only")
                g.host_ssh("sudo -n sh -c 'echo 5 > /proc/$(pgrep -of \"host-agent __vold\")/clear_refs'", timeout=30, ctx=ctx, sid=rd)
                rss0, _ = vold_rss_kib(ctx, rd)
                got = ctx.exec(rd, "cd /data/h && ls | sort | xargs sha256sum | sha256sum | cut -d' ' -f1", timeout_ms=180000)[0].strip()
                _, hwm = vold_rss_kib(ctx, rd)
                ctx.metric("vold_peak_growth_mib_cold_read_1tib", round((hwm - rss0) / 1024, 1))
                ctx.note(f"cold read of 64 MiB on a {tv.size >> 30} GiB format 2 volume: vold RSS {rss0 >> 10} MiB, peak {hwm >> 10} MiB")
                if got != want:
                    raise Fail(f"the cold mount reads other bytes (wrote {want[:12]}, read {got[:12]})")
        finally:
            vols.cleanup()
