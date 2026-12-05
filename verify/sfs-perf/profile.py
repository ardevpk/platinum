#!/usr/bin/env python3
"""Profile one workload on the rig (RIG.md, "Profiling").

    verify/sfs-perf/profile.py fsync|seqwrite|seqwrite4|seqread|mount [--secs 25]

Mounts host A, starts the workload, and while it runs takes a CPU profile of
metad (B, :7701/debug/pprof, loopback only so it is fetched on B) and of A's
client (-debug 127.0.0.1:7710), plus /stats of both before and after. Writes
results/profile-<workload>-<utc>/{metad.pprof,client.pprof,*.stats.json,
metad.top.txt,client.top.txt,workload.json}. The top tables are made with the
go toolchain on B (`go tool pprof -top`).
"""
import argparse
import datetime as dt
import json
import os
import subprocess
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import run as R  # noqa: E402


def fetch(h, url, dest):
    data = subprocess.run(R.SSH + [R.HOST[h], f"curl -s '{url}'"], capture_output=True).stdout
    open(dest, "wb").write(data)
    return data


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("workload", choices=["fsync", "seqwrite", "seqwrite4", "seqread", "mount"])
    ap.add_argument("--secs", type=int, default=20)
    a = ap.parse_args()
    ts = dt.datetime.now(dt.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    out = os.path.join(R.HERE, "results", f"profile-{a.workload}-{ts}")
    os.makedirs(out)
    R.install_helpers()
    with R.locked():  # the whole profile under B's rig lock (RIG.md)
        run_profile(a, ts, out)


def run_profile(a, ts, out):
    R.clean_mounts()
    vol = f"prof{ts[2:8]}{ts[9:15]}".lower()
    R.mount("A", vol)
    if a.workload == "seqread":  # a 4 GiB file written on B, read cold on A
        R.mount("B", vol)
        R.B("B", "seqwrite", "--dir", f"{R.MNT['B']}/rd", "--mib", 4096, "--prefix", "r-")
        R.umount("A")
        R.mount("A", vol)
    fetch("A", "http://127.0.0.1:7710/stats", f"{out}/client.before.stats.json")
    fetch("B", "http://127.0.0.1:7701/stats", f"{out}/metad.before.stats.json")
    wl = {
        "fsync": ("fsync", "--dir", f"{R.MNT['A']}/fs", "--secs", a.secs + 5),
        "seqwrite": ("seqwrite", "--dir", f"{R.MNT['A']}/seq", "--mib", 4096, "--streams", 1),
        "seqwrite4": ("seqwrite", "--dir", f"{R.MNT['A']}/seq", "--mib", 2048, "--streams", 4),
        "seqread": ("seqread", "--file", f"{R.MNT['A']}/rd/r-0.dat", "--drop"),
    }.get(a.workload)
    if a.workload == "mount":
        p = None
    else:
        p = R.bg("A", *wl)
    time.sleep(1 if a.workload != "seqwrite" else 0.3)
    prof_m = subprocess.Popen(R.SSH + [R.HOST["B"], f"curl -s 'http://127.0.0.1:7701/debug/pprof/profile?seconds={a.secs}' > /tmp/sfsperf-metad.pprof"])
    prof_c = subprocess.Popen(R.SSH + [R.HOST["A"], f"curl -s 'http://127.0.0.1:7710/debug/pprof/profile?seconds={a.secs}' > /tmp/sfsperf-client.pprof"])
    if a.workload == "mount":
        ms = []
        for i in range(20):
            R.umount("A")
            ms.append(R.mount("A", vol))
        res = {"mount_ms": ms}
    else:
        res = R.bg_wait(p)
    prof_m.wait()
    prof_c.wait()
    fetch("A", "http://127.0.0.1:7710/stats", f"{out}/client.after.stats.json")
    fetch("B", "http://127.0.0.1:7701/stats", f"{out}/metad.after.stats.json")
    json.dump(res, open(f"{out}/workload.json", "w"), indent=1)
    # pprof files + top tables (built on B where a Go toolchain is)
    subprocess.run(R.SSH + [R.HOST["A"], "cat /tmp/sfsperf-client.pprof"], stdout=open(f"{out}/client.pprof", "wb"))
    subprocess.run(R.SSH + [R.HOST["B"], "cat /tmp/sfsperf-metad.pprof"], stdout=open(f"{out}/metad.pprof", "wb"))
    subprocess.run(R.SSH + [R.HOST["B"], "cat > /tmp/sfsperf-client.pprof"], stdin=open(f"{out}/client.pprof", "rb"))
    for who, binp in (("metad", "/srv/sfsperf/bin/pt-sharedfs-fdb"), ("client", "/srv/sfsperf/bin/pt-sharedfs")):
        top = R.sh("B", f"GOTOOLCHAIN=go1.26.10 go tool pprof -top -nodecount=45 {binp} /tmp/sfsperf-{who}.pprof 2>/dev/null | head -60", check=False)
        cum = R.sh("B", f"GOTOOLCHAIN=go1.26.10 go tool pprof -top -cum -nodecount=45 {binp} /tmp/sfsperf-{who}.pprof 2>/dev/null | head -60", check=False)
        open(f"{out}/{who}.top.txt", "w").write(top + "\n\n=== cumulative\n" + cum)
    R.clean_mounts()
    print(json.dumps(res)[:1500])
    print(f"profile: {out}")


if __name__ == "__main__":
    main()
