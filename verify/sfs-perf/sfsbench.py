#!/usr/bin/env python3
"""Per-host primitives of the shared-volume benchmark (verify/sfs-perf).

Runs as root on a rig host (installed at /srv/sfsperf/bin/sfsbench.py by
rig.sh deploy). Every subcommand prints ONE JSON object on its last stdout
line; run.py (the orchestrator) parses it. Times are wall clock
(time.perf_counter for durations, time.time for cross-host instants).

Every write test times open -> last close, with the fsync inside: a shared
volume publishes a file at close (client2 CTO), so a number that stops at
write(2) or at fsync would leave the publish out.
"""
import argparse
import json
import multiprocessing as mp
import os
import shutil
import signal
import sqlite3
import statistics
import subprocess
import sys
import time

MIB = 1 << 20
NONCE = os.urandom(8)  # per process: no two runs write the same bytes


class Unique:
    """Incompressible bytes that never repeat: a random pool, and every block
    stamped with (nonce, pid, counter) in its first 24 bytes. The chunk store
    is content addressed (sha256 of each chunk), so a repeated buffer would
    upload once and measure dedupe, not the data path."""

    def __init__(self, bs):
        self.bs, self.pool, self.n, self.off = bs, os.urandom(64 * MIB + bs), 0, 0
        self.tag = NONCE + os.getpid().to_bytes(8, "little")

    def next(self):
        b = bytearray(self.pool[self.off:self.off + self.bs])
        self.off = (self.off + 4099 * 1024) % (64 * MIB)
        self.n += 1
        b[0:24] = self.tag + self.n.to_bytes(8, "little")
        if self.bs > 4096:  # one stamp per 4 KiB page too: no two pages repeat
            for o in range(4096, self.bs, 4096):
                b[o:o + 8] = self.n.to_bytes(8, "little")
        return b
BIN = os.environ.get("SFSPERF_BIN", "/srv/sfsperf/bin/pt-sharedfs")


def out(d):
    print(json.dumps(d), flush=True)


def pct(xs, p):
    if not xs:
        return None
    xs = sorted(xs)
    k = (len(xs) - 1) * p / 100.0
    lo, hi = int(k), min(int(k) + 1, len(xs) - 1)
    return xs[lo] + (xs[hi] - xs[lo]) * (k - lo)


def lat_summary(ms):
    return {"n": len(ms), "p50_ms": pct(ms, 50), "p95_ms": pct(ms, 95), "p99_ms": pct(ms, 99),
            "mean_ms": statistics.fmean(ms) if ms else None, "max_ms": max(ms) if ms else None}


def drop_caches():
    os.sync()
    with open("/proc/sys/vm/drop_caches", "w") as f:
        f.write("3\n")


def is_sfs_mount(mnt):
    mnt = os.path.realpath(mnt)
    with open("/proc/mounts") as f:
        for ln in f:
            p = ln.split()
            if len(p) >= 3 and p[1] == mnt and p[2].startswith("fuse.sfs2"):
                return True
    return False


# ---------------------------------------------------------------- mounts
def cmd_mount(a):
    """Start `pt-sharedfs mount` detached; time until the mountpoint is a
    fuse.sfs2 mount in /proc/mounts AND stat of it succeeds through FUSE."""
    if is_sfs_mount(a.mnt):
        raise SystemExit(f"{a.mnt} is already mounted")
    if a.fresh_cache and os.path.exists(a.cache):
        shutil.rmtree(a.cache)
    os.makedirs(a.mnt, exist_ok=True)
    os.makedirs(a.cache, exist_ok=True)
    if a.drop:
        drop_caches()
    args = [BIN, "mount", "-metad", a.metad, "-http", a.http, "-vol", a.vol, "-cache", a.cache,
            "-id", a.id, "-cache-mb", str(a.cache_mb)]
    if a.debug:
        args += ["-debug", a.debug]
    args += a.extra.split() if a.extra else []
    args.append(a.mnt)
    log = open(a.log, "ab")
    log.write(f"\n=== {time.strftime('%F %T')} {' '.join(args)}\n".encode())
    log.flush()
    t0 = time.perf_counter()
    p = subprocess.Popen(args, stdout=log, stderr=log, stdin=subprocess.DEVNULL, start_new_session=True)
    deadline = t0 + a.timeout
    ok = False
    while time.perf_counter() < deadline:
        if p.poll() is not None:
            break
        if is_sfs_mount(a.mnt):
            try:
                os.stat(a.mnt)
                os.listdir(a.mnt)  # one READDIR through FUSE: the root is usable
                ok = True
                break
            except OSError:
                pass
        time.sleep(0.0005)
    ms = (time.perf_counter() - t0) * 1000
    if not ok:
        raise SystemExit(f"mount of {a.vol} at {a.mnt} not ready after {ms:.0f} ms (exit={p.poll()}); see {a.log}")
    with open(a.mnt + ".pid" if not a.pidfile else a.pidfile, "w") as f:
        f.write(str(p.pid))
    ra = None
    if a.ra_kb:  # harness knob: the mount's kernel readahead (bdi read_ahead_kb), set after ready
        dev = os.stat(a.mnt).st_dev
        bdi = f"/sys/class/bdi/{os.major(dev)}:{os.minor(dev)}/read_ahead_kb"
        with open(bdi, "w") as f:
            f.write(str(a.ra_kb))
        ra = int(open(bdi).read())
    out({"op": "mount", "vol": a.vol, "ready_ms": ms, "pid": p.pid, "read_ahead_kb": ra})


def cmd_umount(a):
    mnt = os.path.realpath(a.mnt)
    pidf = a.mnt + ".pid"
    pid = None
    try:
        pid = int(open(pidf).read().strip())
    except (OSError, ValueError):
        pass
    t0 = time.perf_counter()
    if is_sfs_mount(mnt):
        r = subprocess.run(["umount", mnt], capture_output=True)
        if r.returncode != 0:
            subprocess.run(["umount", "-l", mnt], capture_output=True)
    if pid:
        for _ in range(3000):  # up to 30 s for the client to drain and exit
            try:
                os.kill(pid, 0)
            except ProcessLookupError:
                break
            time.sleep(0.01)
        else:
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        try:
            os.unlink(pidf)
        except OSError:
            pass
    out({"op": "umount", "ms": (time.perf_counter() - t0) * 1000})


# ---------------------------------------------------------------- sequential
def _writer(path, size, bs, barrier, q):
    u = Unique(bs)
    bufs = [u.next() for _ in range(size // bs)]  # made before the clock starts
    barrier.wait()
    t0 = time.perf_counter()
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o644)
    n = 0
    for b in bufs:
        n += os.write(fd, b)
    t1 = time.perf_counter()
    os.fsync(fd)
    t2 = time.perf_counter()
    os.close(fd)
    t3 = time.perf_counter()
    q.put({"path": path, "t0": t0, "write_s": t1 - t0, "fsync_s": t2 - t1, "close_s": t3 - t2, "end": t3})


def cmd_seqwrite(a):
    os.makedirs(a.dir, exist_ok=True)
    size, bs = a.mib * MIB, a.bs_kib * 1024
    barrier, q = mp.Barrier(a.streams + 1), mp.Queue()
    ps = [mp.Process(target=_writer, args=(os.path.join(a.dir, f"{a.prefix}{i}.dat"), size, bs, barrier, q))
          for i in range(a.streams)]
    for p in ps:
        p.start()
    barrier.wait()
    t0 = time.perf_counter()
    res = [q.get() for _ in ps]
    t1 = max(r["end"] for r in res)
    for p in ps:
        p.join()
    total = size * a.streams
    secs = t1 - t0
    out({"op": "seqwrite", "streams": a.streams, "bytes": total, "secs": secs, "mib_s": total / MIB / secs,
         "write_s_max": max(r["write_s"] for r in res), "fsync_s_max": max(r["fsync_s"] for r in res),
         "close_s_max": max(r["close_s"] for r in res)})


def cmd_seqread(a):
    if a.drop:
        drop_caches()
    bs = a.bs_kib * 1024
    t0 = time.perf_counter()
    n = 0
    first = None
    fd = os.open(a.file, os.O_RDONLY)
    while True:
        b = os.read(fd, bs)
        if first is None:
            first = time.perf_counter() - t0
        if not b:
            break
        n += len(b)
    os.close(fd)
    secs = time.perf_counter() - t0
    out({"op": "seqread", "bytes": n, "secs": secs, "mib_s": n / MIB / secs, "first_byte_ms": first * 1000})


# ---------------------------------------------------------------- fsync
def cmd_fsync(a):
    os.makedirs(a.dir, exist_ok=True)
    path = os.path.join(a.dir, f"fsync-{a.mode}.dat")
    u = Unique(4096)
    flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC
    if a.mode == "osync":
        flags |= os.O_SYNC
    fd = os.open(path, flags, 0o644)
    lat = []
    end = time.perf_counter() + a.secs
    while len(lat) < a.n and time.perf_counter() < end:
        t0 = time.perf_counter()
        os.write(fd, u.next())
        if a.mode == "fsync":
            os.fsync(fd)
        lat.append((time.perf_counter() - t0) * 1000)
    t0 = time.perf_counter()
    os.close(fd)
    close_ms = (time.perf_counter() - t0) * 1000
    out({"op": "fsync", "mode": a.mode, **lat_summary(lat), "close_ms": close_ms})


# ---------------------------------------------------------------- small files
def cmd_smallwrite(a):
    os.makedirs(a.dir, exist_ok=True)
    u = Unique(a.size)
    bufs = [u.next() for _ in range(a.n)]
    lat = []
    t0 = time.perf_counter()
    for i in range(a.n):
        d = os.path.join(a.dir, f"d{i // a.per_dir:03d}")
        if i % a.per_dir == 0:
            os.makedirs(d, exist_ok=True)
        s = time.perf_counter()
        fd = os.open(os.path.join(d, f"f{i:05d}"), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o644)
        os.write(fd, bufs[i])
        os.close(fd)
        lat.append((time.perf_counter() - s) * 1000)
    secs = time.perf_counter() - t0
    out({"op": "smallwrite", "secs": secs, "ops_s": a.n / secs, **lat_summary(lat)})


def _walk_files(root):
    for dp, dn, fn in os.walk(root):
        dn.sort()
        for f in sorted(fn):
            yield os.path.join(dp, f)


def cmd_smallread(a):
    if a.drop:
        drop_caches()
    lat = []
    n = 0
    t0 = time.perf_counter()
    for p in _walk_files(a.dir):
        s = time.perf_counter()
        with open(p, "rb", buffering=0) as f:
            n += len(f.read())
        lat.append((time.perf_counter() - s) * 1000)
    secs = time.perf_counter() - t0
    out({"op": "smallread", "files": len(lat), "bytes": n, "secs": secs, "ops_s": len(lat) / secs, **lat_summary(lat)})


def cmd_statall(a):
    if a.drop:
        drop_caches()
    t0 = time.perf_counter()
    n = 0
    for dp, dn, fn in os.walk(a.dir):
        for f in fn:
            os.lstat(os.path.join(dp, f))
            n += 1
    secs = time.perf_counter() - t0
    out({"op": "statall", "files": n, "secs": secs, "ops_s": n / secs})


def cmd_find(a):
    if a.drop:
        drop_caches()
    t0 = time.perf_counter()
    r = subprocess.run(["find", a.dir, "-type", "f"], capture_output=True, check=True)
    secs = time.perf_counter() - t0
    out({"op": "find", "files": r.stdout.count(b"\n"), "secs": secs})


# ---------------------------------------------------------------- visibility
def cmd_vis_writer(a):
    """Create file i (content = its name), close, record the instant close
    returned (time.time); wait a.gap; next. The reader on the other host
    records when it first reads the full content."""
    os.makedirs(a.dir, exist_ok=True)
    marks = []
    time.sleep(a.start_delay)
    for i in range(a.n):
        name = f"{a.tag}-{i:04d}"
        fd = os.open(os.path.join(a.dir, name), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o644)
        os.write(fd, name.encode())
        os.close(fd)
        marks.append(time.time())
        time.sleep(a.gap)
    out({"op": "vis_writer", "closed_at": marks})


def cmd_vis_reader(a):
    seen = []
    deadline = time.time() + a.timeout
    for i in range(a.n):
        name = f"{a.tag}-{i:04d}"
        p = os.path.join(a.dir, name)
        want = name.encode()
        polls = 0
        while True:
            polls += 1
            try:
                with open(p, "rb", buffering=0) as f:
                    if f.read() == want:
                        seen.append(time.time())
                        break
            except FileNotFoundError:
                pass
            if time.time() > deadline:
                out({"op": "vis_reader", "seen_at": seen, "timeout_at": i})
                return
            time.sleep(a.poll)
    out({"op": "vis_reader", "seen_at": seen})


# ---------------------------------------------------------------- agent workload
def cmd_gitclone(a):
    if os.path.exists(a.dst):
        shutil.rmtree(a.dst)
    if a.drop:
        drop_caches()
    t0 = time.perf_counter()
    subprocess.run(["git", "-c", "core.fsync=all", "clone", "-q", "--no-hardlinks", a.src, a.dst], check=True)
    clone = time.perf_counter() - t0
    t1 = time.perf_counter()
    subprocess.run(["git", "-C", a.dst, "status", "--porcelain"], check=True, capture_output=True)
    status = time.perf_counter() - t1
    files = sum(len(fn) for _, _, fn in os.walk(a.dst))
    out({"op": "gitclone", "clone_s": clone, "status_s": status, "files": files})


def cmd_sqlite(a):
    os.makedirs(a.dir, exist_ok=True)
    db = os.path.join(a.dir, "bench.db")
    for suf in ("", "-journal", "-wal", "-shm"):
        try:
            os.unlink(db + suf)
        except FileNotFoundError:
            pass
    con = sqlite3.connect(db, isolation_level=None)
    con.execute("PRAGMA synchronous=FULL")
    con.execute(f"PRAGMA journal_mode={a.journal}")
    con.execute("CREATE TABLE t (id INTEGER PRIMARY KEY, v BLOB)")
    payload = os.urandom(100)  # rows differ by id; pages differ anyway
    lat = []
    end = time.perf_counter() + a.secs
    t0 = time.perf_counter()
    while len(lat) < a.n and time.perf_counter() < end:
        s = time.perf_counter()
        con.execute("BEGIN")
        con.execute("INSERT INTO t (v) VALUES (?)", (payload,))
        con.execute("COMMIT")
        lat.append((time.perf_counter() - s) * 1000)
    secs = time.perf_counter() - t0
    con.close()
    out({"op": "sqlite", "journal": a.journal, "txns": len(lat), "target": a.n, "secs": secs,
         "txn_s": len(lat) / secs, "est_10k_s": 10000 / (len(lat) / secs), **lat_summary(lat)})


# ---------------------------------------------------------------- random I/O (fio)
def cmd_fio_rand(a):
    """4 KiB random I/O at queue depth a.qd on one a.mib file (fio, libaio).
    O_DIRECT when the filesystem takes it, else buffered (reported)."""
    os.makedirs(a.dir, exist_ok=True)
    path = os.path.join(a.dir, "rand.dat")
    base = ["fio", "--name=r", f"--filename={path}", f"--size={a.mib}m", "--bs=4k", f"--iodepth={a.qd}",
            "--ioengine=libaio", f"--runtime={a.secs}", "--time_based", "--group_reporting",
            "--randrepeat=0", "--refill_buffers", "--output-format=json"]
    if a.drop:
        drop_caches()
    res = None
    for direct in (1, 0):
        r = subprocess.run(base + [f"--rw={a.rw}", f"--direct={direct}"] + (["--end_fsync=1"] if a.rw == "randwrite" else []),
                           capture_output=True, text=True)
        if r.returncode == 0:
            j = json.loads(r.stdout[r.stdout.index("{"):])["jobs"][0]
            side = j["write"] if a.rw == "randwrite" else j["read"]
            lat = side.get("clat_ns", {}).get("percentile", {})
            res = {"op": "fio_rand", "rw": a.rw, "direct": direct, "qd": a.qd, "iops": side["iops"],
                   "mib_s": side["bw_bytes"] / MIB, "clat_p50_ms": lat.get("50.000000", 0) / 1e6,
                   "clat_p99_ms": lat.get("99.000000", 0) / 1e6}
            break
        err = r.stderr[-300:]
    if res is None:
        raise SystemExit(f"fio failed: {err}")
    out(res)


# ---------------------------------------------------------------- kill drill
def _drill_rec(drill, seq):
    import hashlib
    h = hashlib.sha256(f"{drill}:{seq}".encode()).digest()
    head = f"seq:{seq:010d}:{drill}:".encode()
    return (head + h * (4096 // 32 + 1))[:4096]


def cmd_drill_writer(a):
    """pwrite record seq at seq*4096, fsync, then log seq as acknowledged
    (local disk, fsynced). Stops at the first error: the caller restarts it
    after the fault with --start = last acked + 1."""
    ack = open(a.ack, "a")
    fd = os.open(a.file, os.O_RDWR | os.O_CREAT, 0o644)
    seq, err, lat = a.start, None, []
    end = time.perf_counter() + a.secs
    try:
        while time.perf_counter() < end:
            t0 = time.perf_counter()
            os.pwrite(fd, _drill_rec(a.drill, seq), seq * 4096)
            os.fsync(fd)
            lat.append((time.perf_counter() - t0) * 1000)
            ack.write(f"{seq}\n")
            ack.flush()
            os.fsync(ack.fileno())
            seq += 1
    except OSError as e:
        err = f"{e.__class__.__name__}: {e}"
    try:
        os.close(fd)
    except OSError:
        pass
    out({"op": "drill_writer", "first": a.start, "last_acked": seq - 1, "error": err, **lat_summary(lat)})


def cmd_drill_verify(a):
    acked = sorted({int(x) for x in open(a.ack).read().split()})
    if a.drop:
        drop_caches()
    fd = os.open(a.file, os.O_RDONLY)
    bad = []
    for seq in acked:
        if os.pread(fd, 4096, seq * 4096) != _drill_rec(a.drill, seq):
            bad.append(seq)
    os.close(fd)
    out({"op": "drill_verify", "acked": len(acked), "lost_or_torn": len(bad), "first_bad": bad[:20]})


def cmd_rm(a):
    t0 = time.perf_counter()
    shutil.rmtree(a.path, ignore_errors=True)
    out({"op": "rm", "secs": time.perf_counter() - t0})


def cmd_drop(a):
    drop_caches()
    out({"op": "drop"})


def main():
    ap = argparse.ArgumentParser()
    sp = ap.add_subparsers(dest="cmd", required=True)

    m = sp.add_parser("mount")
    m.add_argument("--metad", required=True)
    m.add_argument("--http", required=True)
    m.add_argument("--vol", required=True)
    m.add_argument("--mnt", required=True)
    m.add_argument("--cache", required=True)
    m.add_argument("--id", required=True)
    m.add_argument("--cache-mb", type=int, default=474)
    m.add_argument("--debug", default="")
    m.add_argument("--extra", default="")
    m.add_argument("--log", default="/srv/sfsperf/client.log")
    m.add_argument("--pidfile", default="")
    m.add_argument("--fresh-cache", action="store_true")
    m.add_argument("--ra-kb", type=int, default=0)
    m.add_argument("--drop", action="store_true")
    m.add_argument("--timeout", type=float, default=60)
    m.set_defaults(fn=cmd_mount)

    u = sp.add_parser("umount")
    u.add_argument("--mnt", required=True)
    u.set_defaults(fn=cmd_umount)

    w = sp.add_parser("seqwrite")
    w.add_argument("--dir", required=True)
    w.add_argument("--mib", type=int, default=1024)
    w.add_argument("--bs-kib", type=int, default=1024)
    w.add_argument("--streams", type=int, default=1)
    w.add_argument("--prefix", default="seq")
    w.set_defaults(fn=cmd_seqwrite)

    r = sp.add_parser("seqread")
    r.add_argument("--file", required=True)
    r.add_argument("--bs-kib", type=int, default=1024)
    r.add_argument("--drop", action="store_true")
    r.set_defaults(fn=cmd_seqread)

    f = sp.add_parser("fsync")
    f.add_argument("--dir", required=True)
    f.add_argument("--mode", choices=["fsync", "osync"], default="fsync")
    f.add_argument("--n", type=int, default=2000)
    f.add_argument("--secs", type=float, default=15)
    f.set_defaults(fn=cmd_fsync)

    s = sp.add_parser("smallwrite")
    s.add_argument("--dir", required=True)
    s.add_argument("--n", type=int, default=10000)
    s.add_argument("--size", type=int, default=8192)
    s.add_argument("--per-dir", type=int, default=1000)
    s.set_defaults(fn=cmd_smallwrite)

    for name, fn in (("smallread", cmd_smallread), ("statall", cmd_statall), ("find", cmd_find)):
        x = sp.add_parser(name)
        x.add_argument("--dir", required=True)
        x.add_argument("--drop", action="store_true")
        x.set_defaults(fn=fn)

    vw = sp.add_parser("vis-writer")
    vw.add_argument("--dir", required=True)
    vw.add_argument("--tag", required=True)
    vw.add_argument("--n", type=int, default=100)
    vw.add_argument("--gap", type=float, default=0.2)
    vw.add_argument("--start-delay", type=float, default=1.0)
    vw.set_defaults(fn=cmd_vis_writer)

    vr = sp.add_parser("vis-reader")
    vr.add_argument("--dir", required=True)
    vr.add_argument("--tag", required=True)
    vr.add_argument("--n", type=int, default=100)
    vr.add_argument("--poll", type=float, default=0.0005)
    vr.add_argument("--timeout", type=float, default=300)
    vr.set_defaults(fn=cmd_vis_reader)

    g = sp.add_parser("gitclone")
    g.add_argument("--src", required=True)
    g.add_argument("--dst", required=True)
    g.add_argument("--drop", action="store_true")
    g.set_defaults(fn=cmd_gitclone)

    q = sp.add_parser("sqlite")
    q.add_argument("--dir", required=True)
    q.add_argument("--n", type=int, default=10000)
    q.add_argument("--secs", type=float, default=120)
    q.add_argument("--journal", default="delete")
    q.set_defaults(fn=cmd_sqlite)

    fr = sp.add_parser("fio-rand")
    fr.add_argument("--dir", required=True)
    fr.add_argument("--rw", choices=["randwrite", "randread"], required=True)
    fr.add_argument("--mib", type=int, default=1024)
    fr.add_argument("--qd", type=int, default=16)
    fr.add_argument("--secs", type=int, default=20)
    fr.add_argument("--drop", action="store_true")
    fr.set_defaults(fn=cmd_fio_rand)

    dw = sp.add_parser("drill-writer")
    dw.add_argument("--file", required=True)
    dw.add_argument("--ack", required=True)
    dw.add_argument("--drill", required=True)
    dw.add_argument("--start", type=int, default=0)
    dw.add_argument("--secs", type=float, default=20)
    dw.set_defaults(fn=cmd_drill_writer)

    dv = sp.add_parser("drill-verify")
    dv.add_argument("--file", required=True)
    dv.add_argument("--ack", required=True)
    dv.add_argument("--drill", required=True)
    dv.add_argument("--drop", action="store_true")
    dv.set_defaults(fn=cmd_drill_verify)

    rm = sp.add_parser("rm")
    rm.add_argument("--path", required=True)
    rm.set_defaults(fn=cmd_rm)

    d = sp.add_parser("drop")
    d.set_defaults(fn=cmd_drop)

    a = ap.parse_args()
    a.fn(a)


if __name__ == "__main__":
    main()
