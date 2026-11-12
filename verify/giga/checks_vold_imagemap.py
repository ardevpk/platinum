"""A volume mount's image map on its host: vold's in-memory map of the mount's base image (a sha per 1 MiB
block, held by 4 GiB segment, a hole segment holding nothing) and base.bin, its local copy of that map under
the host's volume data dir (mounts/<mount>/g<gen>/base.bin: the image size, then a raw 32-byte sha per
block). Each open logs what the map holds: `[vold] <mount> image map: <n> MiB image, <s> of <S> segments
hold blocks, <p> blocks present, held <h> KiB (flat <f> KiB)`, f being one sha per block of the image."""
import hashlib
import re

import gutil as g
from checks_deep_volumes import _VOL, Vols, _host_log, get, mount_of
from core import Fail, check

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
