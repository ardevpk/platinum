#!/usr/bin/env python3
"""Shared-volume benchmark orchestrator (verify/sfs-perf, see RIG.md).

    verify/sfs-perf/run.sh <label> [--runs 3] [--only mount,seqwrite,...] [--local-ref]

Runs from any machine that can ssh to both rig hosts (the Mac). Host A
(allen-metal) is the measured client: it is NOT the metad box, so every op
crosses the network as on a production host. Host B (jang) runs FDB, MinIO
and metad, and is the second client for the cross-host tests.

Each run makes a fresh volume (its first mount is the volume create) and
runs every section; each metric is the median of the runs, with min and max.
Writes results/<label>-<utc>/{raw.json,summary.json,table.md}.
"""
import argparse
import datetime as dt
import json
import os
import shlex
import statistics
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
SECTIONS = ["mount", "seqwrite", "seqread", "rand", "fsync", "small", "vis", "agent"]


def load_env():
    env = {
        "SFSPERF_A": "ubuntu@100.85.91.114",
        "SFSPERF_B": "ubuntu@100.84.113.65",
        "SFSPERF_METAD": "51.159.110.98:7700",
        "SFSPERF_HTTP": "51.159.110.98:7701",
        "SFSPERF_KEY": os.path.expanduser("~/.ssh/id_ed25519"),
        "SFSPERF_CACHE_MB": "474",  # host-agent default: 1/64 of 30 GiB (sharedfs.go sharedfsDefaultCacheMB)
        "SFSPERF_MOUNT_ARGS": "",  # extra `pt-sharedfs mount` flags under test, e.g. "-x all"
        "SFSPERF_GIT_REPO": "/srv/sfsperf/cache/repo.git",
        "SFSPERF_RA_KB": "0",  # harness knob: set each mount's bdi read_ahead_kb (0 = leave the kernel's)
    }
    p = os.path.join(HERE, "rig.env")
    if os.path.exists(p):
        for ln in open(p):
            ln = ln.strip()
            if ln and not ln.startswith("#") and "=" in ln:
                k, v = ln.split("=", 1)
                env[k] = v
    for k in list(env):
        env[k] = os.environ.get(k, env[k])
    return env


E = load_env()
CTL = os.path.join(os.environ.get("TMPDIR", "/tmp"), "sfsperf-ssh-%r@%h")
SSH = ["ssh", "-i", E["SFSPERF_KEY"], "-o", "ControlMaster=auto", "-o", f"ControlPath={CTL}",
       "-o", "ControlPersist=600", "-o", "ServerAliveInterval=15", "-o", "BatchMode=yes"]
HOST = {"A": E["SFSPERF_A"], "B": E["SFSPERF_B"]}
LOG = []


def log(msg):
    line = f"[{time.strftime('%H:%M:%S')}] {msg}"
    print(line, flush=True)
    LOG.append(line)


# ---------------------------------------------------------------- the rig lock
# Several agents share the rig. Every command on B runs inside ONE ssh call that
# holds B's lock: `flock -w 1800 /tmp/sfsperf.lock timeout 900 python3 lockworker.py`.
# The worker runs the commands this process sends on its stdin and exits on EOF
# or after 15 min, so the lock is released whenever this run ends, dies or overruns.
LOCK_WAIT, LOCK_MAX = 1800, 900
_worker = None


class Worker:
    def __init__(self):
        import threading
        self.p = subprocess.Popen(
            SSH + [HOST["B"], f"flock -w {LOCK_WAIT} /tmp/sfsperf.lock timeout {LOCK_MAX} python3 /srv/sfsperf/bin/lockworker.py"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, bufsize=1)
        self.mu, self.n, self.wait = threading.Lock(), 0, {}
        hello = json.loads(self.p.stdout.readline() or "{}")  # sent once the lock is held
        if not hello.get("locked"):
            raise RuntimeError("could not take the rig lock on B (/tmp/sfsperf.lock) within 30 min")
        self.t0 = time.time()
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self):
        for ln in self.p.stdout:
            m = json.loads(ln)
            ev = self.wait.pop(m["id"], None)
            if ev:
                ev[1].update(m)
                ev[0].set()
        for ev in list(self.wait.values()):  # worker gone (EOF, timeout 900)
            ev[1].update({"rc": 255, "out": "", "err": "lock worker exited (15 min lock limit?)"})
            ev[0].set()

    def submit(self, cmd):
        import threading
        with self.mu:
            self.n += 1
            ev = (threading.Event(), {})
            self.wait[self.n] = ev
            self.p.stdin.write(json.dumps({"id": self.n, "cmd": cmd}) + "\n")
            self.p.stdin.flush()
        return ev

    def close(self):
        try:
            self.p.stdin.close()
        except OSError:
            pass
        self.p.wait(timeout=60)


class locked:
    """with locked(): ... holds B's rig lock for the block (at most 15 min)."""

    def __enter__(self):
        global _worker
        for attempt in range(3):  # a deep queue can outlast flock -w 1800; keep the run alive
            log("waiting for the rig lock on B ...")
            try:
                _worker = Worker()
                break
            except RuntimeError as e:
                log(f"  {e}; retrying")
        else:
            raise RuntimeError("no rig lock after 3 x 30 min")
        log("rig lock held")
        return _worker

    def __exit__(self, *exc):
        global _worker
        w, _worker = _worker, None
        w.close()
        log(f"rig lock released after {time.time() - w.t0:.0f}s")


def sh(h, cmd, check=True):
    if h == "B" and _worker is not None:
        ev = _worker.submit(cmd)
        ev[0].wait()
        r = ev[1]
        rc, out, err = r["rc"], r["out"], r["err"]
    else:
        if h == "B":
            raise RuntimeError("a command on B outside the rig lock (use `with locked():`)")
        p = subprocess.run(SSH + [HOST[h], cmd], capture_output=True, text=True)
        rc, out, err = p.returncode, p.stdout, p.stderr
    if check and rc != 0:
        raise RuntimeError(f"{h}: {cmd}\n{out[-2000:]}\n{err[-2000:]}")
    return out


def bench_cmd(*args):
    return "sudo SFSPERF_BIN=/srv/sfsperf/bin/pt-sharedfs python3 /srv/sfsperf/bin/sfsbench.py " + " ".join(shlex.quote(str(a)) for a in args)


def B(h, *args):
    """Run an sfsbench subcommand on host h; return its JSON."""
    o = sh(h, bench_cmd(*args))
    return json.loads(o.strip().splitlines()[-1])


class _Bg:
    def __init__(self, h, cmd):
        if h == "B":
            self.ev = _worker.submit(cmd)
            self.p = None
        else:
            self.p = subprocess.Popen(SSH + [HOST[h], cmd], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)


def bg(h, *args):
    return _Bg(h, bench_cmd(*args))


def bg_wait(b):
    if b.p is None:
        b.ev[0].wait()
        rc, o, e = b.ev[1]["rc"], b.ev[1]["out"], b.ev[1]["err"]
    else:
        o, e = b.p.communicate()
        rc = b.p.returncode
    if rc != 0:
        raise RuntimeError(f"background bench failed: {e[-2000:]}")
    return json.loads(o.strip().splitlines()[-1])


def install_helpers():
    """Copy sfsbench.py to both hosts and lockworker.py to B (no lock needed: files only)."""
    for h in HOST:
        files = [os.path.join(HERE, "sfsbench.py")] + ([os.path.join(HERE, "lockworker.py")] if h == "B" else [])
        subprocess.run(["scp", "-q", "-i", E["SFSPERF_KEY"], "-o", f"ControlPath={CTL}", *files, f"{HOST[h]}:/tmp/"], check=True)
        names = " ".join("/tmp/" + os.path.basename(f) for f in files)
        subprocess.run(SSH + [HOST[h], f"sudo install -m 0755 {names} /srv/sfsperf/bin/"], check=True)


MNT = {"A": "/srv/sfsperf/mnt/a", "B": "/srv/sfsperf/mnt/b"}
_cache_n = {"A": 0, "B": 0}


def mount(h, vol, fresh=True, drop=True):
    if fresh:
        _cache_n[h] += 1
    cache = f"/srv/sfsperf/client/{h.lower()}-{_cache_n[h]}"
    r = B(h, "mount", "--metad", E["SFSPERF_METAD"], "--http", E["SFSPERF_HTTP"], "--vol", vol,
          "--mnt", MNT[h], "--cache", cache, "--id", f"{h.lower()}-{_cache_n[h]}/{vol}",
          "--cache-mb", E["SFSPERF_CACHE_MB"], "--debug", "127.0.0.1:7710",
          "--extra", E["SFSPERF_MOUNT_ARGS"], "--ra-kb", E["SFSPERF_RA_KB"], *(["--fresh-cache"] if fresh else []), *(["--drop"] if drop else []))
    return r["ready_ms"]


def umount(h):
    B(h, "umount", "--mnt", MNT[h])


def clean_mounts():
    for h in ("A", "B"):
        sh(h, f"sudo umount -l {MNT[h]} 2>/dev/null; true", check=False)
        sh(h, f"sudo pkill -f 'pt-sharedfs mount .* {MNT[h]}$' ; sudo rm -rf /srv/sfsperf/client/{h.lower()}-*; true", check=False)


# ------------------------------------------------------------------ sections
def sec_mount(r, vol):
    m = {}
    m["create_ms"] = mount("A", vol)  # first mount of a new name creates the volume (client2/conn.go:99)
    umount("A")
    m["cold_ms"] = mount("A", vol, fresh=True, drop=True)
    umount("A")
    m["warm_ms"] = mount("A", vol, fresh=False, drop=False)
    return m


def sec_seqwrite(r, vol):
    a = MNT["A"]
    one = B("A", "seqwrite", "--dir", f"{a}/seq", "--streams", 1, "--prefix", "s1-")
    four = B("A", "seqwrite", "--dir", f"{a}/seq", "--streams", 4, "--prefix", "s4-")
    B("A", "rm", "--path", f"{a}/seq")
    return {"1x_mib_s": one["mib_s"], "1x_close_s": one["close_s_max"], "1x_fsync_s": one["fsync_s_max"],
            "1x_write_s": one["write_s_max"], "4x_mib_s": four["mib_s"], "4x_close_s": four["close_s_max"]}


def sec_seqread(r, vol):
    # B (another host) writes the file; A reads it through a fresh mount
    # (empty client cache, page cache dropped): cold. Then again with the
    # page cache dropped: client disk cache warm.
    mount("B", vol)
    w = B("B", "seqwrite", "--dir", f"{MNT['B']}/rd", "--streams", 1, "--prefix", "r-")
    umount("A")
    mount("A", vol, fresh=True, drop=True)
    cold = B("A", "seqread", "--file", f"{MNT['A']}/rd/r-0.dat", "--drop")
    warm = B("A", "seqread", "--file", f"{MNT['A']}/rd/r-0.dat", "--drop")
    pc = B("A", "seqread", "--file", f"{MNT['A']}/rd/r-0.dat")
    # coldest: metad's chunk cache dropped too (metad server.go POST /cache/drop),
    # so every chunk comes from the bucket, as after a metad move or eviction
    umount("A")
    sh("B", "curl -s -X POST 'http://127.0.0.1:7701/cache/drop?recipes=1'")
    mount("A", vol, fresh=True, drop=True)
    s3 = B("A", "seqread", "--file", f"{MNT['A']}/rd/r-0.dat", "--drop")
    B("A", "rm", "--path", f"{MNT['A']}/rd")
    return {"cold_s3_mib_s": s3["mib_s"], "cold_s3_first_byte_ms": s3["first_byte_ms"],
            "cold_mib_s": cold["mib_s"], "cold_first_byte_ms": cold["first_byte_ms"],
            "warm_mib_s": warm["mib_s"], "pagecache_mib_s": pc["mib_s"], "B_write_1x_mib_s": w["mib_s"]}


def sec_rand(r, vol):
    # 4 KiB random write at qd16 into a 1 GiB file (fio lays it out first),
    # then random read of it on a fresh mount (client cache cold)
    d = f"{MNT['A']}/rnd"
    w = B("A", "fio-rand", "--dir", d, "--rw", "randwrite", "--mib", 1024, "--qd", 16, "--secs", 20)
    umount("A")
    mount("A", vol, fresh=True, drop=True)
    rd = B("A", "fio-rand", "--dir", d, "--rw", "randread", "--mib", 1024, "--qd", 16, "--secs", 20, "--drop")
    B("A", "rm", "--path", d)
    return {"randwrite_iops": w["iops"], "randwrite_p99_ms": w["clat_p99_ms"], "randwrite_direct": w["direct"],
            "randread_cold_iops": rd["iops"], "randread_p99_ms": rd["clat_p99_ms"], "randread_direct": rd["direct"]}


def sec_fsync(r, vol):
    f = B("A", "fsync", "--dir", f"{MNT['A']}/fs", "--mode", "fsync", "--secs", 15)
    o = B("A", "fsync", "--dir", f"{MNT['A']}/fs", "--mode", "osync", "--secs", 15)
    B("A", "rm", "--path", f"{MNT['A']}/fs")
    return {"fsync_n": f["n"], "fsync_p50_ms": f["p50_ms"], "fsync_p95_ms": f["p95_ms"], "fsync_p99_ms": f["p99_ms"],
            "osync_n": o["n"], "osync_p50_ms": o["p50_ms"], "osync_p95_ms": o["p95_ms"], "osync_p99_ms": o["p99_ms"]}


def sec_small(r, vol):
    d = f"{MNT['A']}/sf"
    w = B("A", "smallwrite", "--dir", d, "--n", 10000, "--size", 8192)
    sw = B("A", "statall", "--dir", d)
    umount("A")
    mount("A", vol, fresh=True, drop=True)
    fc = B("A", "find", "--dir", d, "--drop")
    sc = B("A", "statall", "--dir", d)
    rc = B("A", "smallread", "--dir", d, "--drop")
    rm = B("A", "rm", "--path", d)
    return {"write_ops_s": w["ops_s"], "write_p50_ms": w["p50_ms"], "write_p99_ms": w["p99_ms"], "write_s": w["secs"],
            "stat_warm_s": sw["secs"], "find_cold_s": fc["secs"], "stat_after_find_s": sc["secs"],
            "read_cold_ops_s": rc["ops_s"], "read_cold_p50_ms": rc["p50_ms"], "read_cold_p99_ms": rc["p99_ms"],
            "read_cold_s": rc["secs"], "rm_s": rm["secs"], "files_found": fc["files"]}


def _vis(src, dst, tag, n=100):
    rd = bg(dst, "vis-reader", "--dir", f"{MNT[dst]}/vis", "--tag", tag, "--n", n, "--timeout", 300)
    wr = B(src, "vis-writer", "--dir", f"{MNT[src]}/vis", "--tag", tag, "--n", n, "--gap", 0.2, "--start-delay", 2)
    rr = bg_wait(rd)
    lat = [(s - c) * 1000 for c, s in zip(wr["closed_at"], rr["seen_at"])]
    return lat, rr.get("timeout_at")


def sec_vis(r, vol):
    # both mounted on the same volume; make the dir from A first
    sh("A", f"sudo mkdir -p {MNT['A']}/vis")
    if not is_mounted("B"):
        mount("B", vol)
    time.sleep(1)
    ab, ta = _vis("A", "B", f"ab{r}")
    ba, tb = _vis("B", "A", f"ba{r}")
    res = {"A_to_B_p50_ms": pct(ab, 50), "A_to_B_p95_ms": pct(ab, 95), "B_to_A_p50_ms": pct(ba, 50),
           "B_to_A_p95_ms": pct(ba, 95),
           # the two directions' clock offsets cancel in the mean
           "sym_p50_ms": (pct(ab, 50) + pct(ba, 50)) / 2, "sym_p95_ms": (pct(ab, 95) + pct(ba, 95)) / 2,
           "n": len(ab) + len(ba)}
    if ta is not None or tb is not None:
        res["timeouts"] = [ta, tb]
    return res


def sec_agent(r, vol):
    g = B("A", "gitclone", "--src", E["SFSPERF_GIT_REPO"], "--dst", f"{MNT['A']}/git")
    q = B("A", "sqlite", "--dir", f"{MNT['A']}/sq", "--n", 10000, "--secs", 120)
    B("A", "rm", "--path", f"{MNT['A']}/git")
    return {"git_clone_s": g["clone_s"], "git_status_s": g["status_s"], "git_files": g["files"],
            "sqlite_txns": q["txns"], "sqlite_txn_s": q["txn_s"], "sqlite_p50_ms": q["p50_ms"],
            "sqlite_p99_ms": q["p99_ms"], "sqlite_10k_est_s": q["est_10k_s"]}


def is_mounted(h):
    leaf = MNT[h].rsplit("/", 2)[-2:]  # mnt/a: A's /srv/sfsperf is a symlink, /proc/mounts shows the real path
    return bool(sh(h, f"awk '$3==\"fuse.sfs2\" && $2 ~ /\\/{leaf[0]}\\/{leaf[1]}$/' /proc/mounts", check=False).strip())


def local_ref():
    """The same workloads on host A's local data disk (XFS on NVMe RAID0)."""
    d = "/srv/sfsperf/localref"
    sh("A", f"sudo rm -rf {d}; sudo mkdir -p {d}")
    out = {}
    w1 = B("A", "seqwrite", "--dir", d, "--streams", 1, "--prefix", "s1-")
    w4 = B("A", "seqwrite", "--dir", d, "--streams", 4, "--prefix", "s4-")
    rd = B("A", "seqread", "--file", f"{d}/s1-0.dat", "--drop")
    out["seqwrite"] = {"1x_mib_s": w1["mib_s"], "4x_mib_s": w4["mib_s"]}
    out["seqread"] = {"cold_mib_s": rd["mib_s"]}
    rw = B("A", "fio-rand", "--dir", d, "--rw", "randwrite", "--mib", 1024, "--qd", 16, "--secs", 10)
    rr = B("A", "fio-rand", "--dir", d, "--rw", "randread", "--mib", 1024, "--qd", 16, "--secs", 10, "--drop")
    out["rand"] = {"randwrite_iops": rw["iops"], "randread_cold_iops": rr["iops"]}
    f = B("A", "fsync", "--dir", d, "--mode", "fsync", "--secs", 5)
    o = B("A", "fsync", "--dir", d, "--mode", "osync", "--secs", 5)
    out["fsync"] = {"fsync_p50_ms": f["p50_ms"], "fsync_p99_ms": f["p99_ms"], "osync_p50_ms": o["p50_ms"], "osync_p99_ms": o["p99_ms"]}
    s = B("A", "smallwrite", "--dir", f"{d}/sf")
    sr = B("A", "smallread", "--dir", f"{d}/sf", "--drop")
    fc = B("A", "find", "--dir", f"{d}/sf", "--drop")
    out["small"] = {"write_p50_ms": s["p50_ms"], "write_p99_ms": s["p99_ms"], "write_ops_s": s["ops_s"],
                    "read_cold_ops_s": sr["ops_s"], "find_cold_s": fc["secs"]}
    g = B("A", "gitclone", "--src", E["SFSPERF_GIT_REPO"], "--dst", f"{d}/git")
    q = B("A", "sqlite", "--dir", f"{d}/sq", "--n", 10000, "--secs", 120)
    out["agent"] = {"git_clone_s": g["clone_s"], "sqlite_txn_s": q["txn_s"], "sqlite_p50_ms": q["p50_ms"], "sqlite_10k_est_s": q["est_10k_s"]}
    sh("A", f"sudo rm -rf {d}")
    return out


# ------------------------------------------------------------------ environment
def environment():
    env = {}
    env["client_version"] = {h: sh(h, "sudo /srv/sfsperf/bin/pt-sharedfs version").strip() for h in HOST}
    env["metad_version"] = sh("B", "grep -h 'metad git:' /srv/sfsperf/metad/metad.log | tail -1 | awk '{print $NF}'").strip()
    env["metad_args"] = sh("B", "sudo grep '^METAD_ARGS' /srv/sfsperf/metad.env").strip()
    env["metad_listen_line"] = sh("B", "grep -h 'metad listening' /srv/sfsperf/metad/metad.log | tail -1").strip()
    try:
        st = json.loads(sh("B", "fdbcli --exec 'status json' --timeout 20"))
        c = st["cluster"]
        env["fdb"] = {"version": sorted({p.get("version") for p in c["processes"].values()}),
                      "redundancy": c["configuration"]["redundancy_mode"],
                      "storage_engine": c["configuration"]["storage_engine"],
                      "processes": sorted(p.get("class_type", "?") for p in c["processes"].values()),
                      "commit_latency_p50_s": c.get("latency_probe", {}).get("commit_seconds"),
                      "grv_latency_s": c.get("latency_probe", {}).get("transaction_start_seconds")}
    except Exception as e:  # noqa: BLE001
        env["fdb"] = f"status failed: {e}"
    env["rtt_A_to_B"] = sh("A", f"sudo ping -c 20 -i 0.05 -q {E['SFSPERF_METAD'].split(':')[0]} | tail -1").strip()
    env["mount_args_extra"] = E["SFSPERF_MOUNT_ARGS"]
    env["ra_kb_knob"] = E["SFSPERF_RA_KB"]
    # disk profile (rig.sh plp): "write through" on every NVMe = flushes skipped (PLP model)
    env["nvme_write_cache"] = {h: sh(h, "cat /sys/block/nvme*n1/queue/write_cache | sort -u | paste -sd,").strip() for h in HOST}
    env["disk_profile"] = "plp" if all(v == "write through" for v in env["nvme_write_cache"].values()) else \
        "disk" if all(v == "write back" for v in env["nvme_write_cache"].values()) else "mixed"
    env["client_config"] = {
        "cto": "stream (default, client2/client.go defaults())",
        "async_close": "off (mount -async-close not passed)",
        "journal_sync": "1s (default)",
        "cache_mb": E["SFSPERF_CACHE_MB"],
        "cache_dirs": "A: /var/platinum/data/sfsperf/client (XFS RAID0 NVMe); B: /srv/sfsperf/client (ext4 RAID1 NVMe)",
        "fuse_init_line": sh("A", "sudo grep -h 'fuse init' /srv/sfsperf/client.log | tail -1").strip(),
    }
    for h in HOST:
        env[f"host_{h}"] = sh(h, "hostname; uname -r; nproc; lscpu | grep 'Model name' | sed 's/  */ /g'; free -g | awk '/Mem/{print $2\" GiB\"}'").strip().split("\n")
    env["disks"] = {"A": "client cache + localref: XFS on md RAID0 of 2x Samsung MZVLQ1T0 NVMe",
                    "B": "FDB data/log, MinIO, metad chunk cache: ext4 on md RAID1 of 2x Samsung MZVL21T0 NVMe"}
    return env


def pct(xs, p):
    xs = sorted(xs)
    if not xs:
        return None
    k = (len(xs) - 1) * p / 100.0
    lo, hi = int(k), min(int(k) + 1, len(xs) - 1)
    return xs[lo] + (xs[hi] - xs[lo]) * (k - lo)


def summarize(runs):
    out = {}
    for run in runs:
        for sec, m in run.items():
            if not isinstance(m, dict):
                continue
            for k, v in m.items():
                if isinstance(v, (int, float)):
                    out.setdefault(sec, {}).setdefault(k, []).append(v)
    return {s: {k: {"median": statistics.median(v), "min": min(v), "max": max(v), "n": len(v)} for k, v in m.items()}
            for s, m in out.items()}


def fmt(v):
    if v is None:
        return "-"
    return f"{v:.0f}" if abs(v) >= 100 else f"{v:.1f}" if abs(v) >= 10 else f"{v:.2f}"


def table(label, summ, ref, env):
    rows = [f"# sfs-perf {label}", "",
            f"client {env['client_version']['A']}, metad {env['metad_version']}; disk profile **{env['disk_profile']}**; RTT A->B {env['rtt_A_to_B']}", "",
            "| section | metric | median | min | max | n | local disk |", "|---|---|---|---|---|---|---|"]
    for sec in SECTIONS:
        for k, s in summ.get(sec, {}).items():
            lr = (ref or {}).get(sec, {}).get(k)
            rows.append(f"| {sec} | {k} | {fmt(s['median'])} | {fmt(s['min'])} | {fmt(s['max'])} | {s['n']} | {fmt(lr) if lr is not None else ''} |")
    return "\n".join(rows) + "\n"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("label")
    ap.add_argument("--runs", type=int, default=3)
    ap.add_argument("--only", default=",".join(SECTIONS))
    ap.add_argument("--local-ref", action="store_true", help="also run the workloads on A's local disk")
    a = ap.parse_args()
    only = [s for s in a.only.split(",") if s]
    ts = dt.datetime.now(dt.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    outdir = os.path.join(HERE, "results", f"{a.label}-{ts}")
    os.makedirs(outdir, exist_ok=True)
    install_helpers()
    env = None
    runs = []
    for r in range(a.runs):
        vol = f"pf{ts[2:8]}{ts[9:15]}r{r}".lower()
        with locked():  # one rep per lock (a rep takes ~7 min; the lock allows 15)
            clean_mounts()
            if env is None:
                env = environment()
                log(f"env: {json.dumps(env)[:400]}")
            # the rig is shared: another agent may have deployed another build or profile
            exp = os.environ.get("SFSPERF_EXPECT", "")  # e.g. "git:de7a4fd7e307" (client and metad)
            got = {"A": sh("A", "sudo /srv/sfsperf/bin/pt-sharedfs version").strip(),
                   "B": sh("B", "/srv/sfsperf/bin/pt-sharedfs version").strip(),
                   "metad": sh("B", "grep -h 'metad git:' /srv/sfsperf/metad/metad.log | tail -1 | awk '{print $NF}'").strip()}
            if exp and not all(v.startswith(exp) for v in got.values()):
                raise SystemExit(f"rig runs {got}, not {exp}: someone redeployed it (rig.sh deploy)")
            if got["A"] != env["client_version"]["A"] or got["metad"] != env["metad_version"]:
                raise SystemExit(f"the rig changed builds between runs: {got} vs {env['client_version']}/{env['metad_version']}")
            log(f"run {r}: volume {vol}")
            res = {}
            mounted = False
            for sec in SECTIONS:
                if sec not in only:
                    continue
                if sec != "mount" and not mounted:
                    mount("A", vol)
                mounted = True
                t0 = time.time()
                try:
                    res[sec] = globals()[f"sec_{sec}"](r, vol)
                except Exception as e:  # noqa: BLE001
                    res[sec] = {"error": str(e)[-1500:]}
                    log(f"  {sec} FAILED: {str(e)[-400:]}")
                    clean_mounts()
                    mount("A", vol)
                log(f"  {sec} ({time.time() - t0:.0f}s): {json.dumps(res[sec])}")
            clean_mounts()
        runs.append(res)
        json.dump({"env": env, "runs": runs}, open(os.path.join(outdir, "raw.json"), "w"), indent=1)
    ref = None
    if a.local_ref:
        log("local-disk reference on A")
        with locked():
            ref = local_ref()
        log(f"  local: {json.dumps(ref)}")
    summ = summarize(runs)
    flat_ref = None
    if ref:
        flat_ref = ref
    json.dump({"label": a.label, "utc": ts, "env": env, "summary": summ, "local_ref": ref},
              open(os.path.join(outdir, "summary.json"), "w"), indent=1)
    json.dump({"env": env, "runs": runs, "local_ref": ref}, open(os.path.join(outdir, "raw.json"), "w"), indent=1)
    md = table(a.label, summ, flat_ref, env)
    open(os.path.join(outdir, "table.md"), "w").write(md)
    open(os.path.join(outdir, "run.log"), "w").write("\n".join(LOG) + "\n")
    print(md)
    print(f"results: {outdir}")


if __name__ == "__main__":
    main()
