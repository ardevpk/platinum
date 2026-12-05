#!/usr/bin/env python3
"""Kill drill on the live rig (SAFETY.md, tier "drill").

Host A writes 4 KiB records with pwrite + fsync on a shared volume and logs
each record whose fsync returned 0 (acknowledged) to its local disk. Faults:
  1. kill -9 of A's client (pt-sharedfs mount) mid-run; A remounts on the
     same cache dir (lease journal replay) and the writer resumes;
  2. restart of metad on B mid-run (writes stall, then resume).
Then host B mounts the volume fresh and reads every acknowledged record:
any record missing or torn is a durability failure. Exit 1 on any loss.
"""
import json
import shlex
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import run as R  # noqa: E402

DRILL = f"drill{int(time.time())}"
FILE = "/srv/sfsperf/mnt/a/drill.dat"
ACK = "/srv/sfsperf/drill-ack.log"


def writer(start, secs):
    return R.bg("A", "drill-writer", "--file", FILE, "--ack", ACK, "--drill", DRILL, "--start", start, "--secs", secs)


def main():
    R.install_helpers()
    with R.locked():  # the drill restarts metad: hold B's rig lock (RIG.md)
        drill()


def drill():
    R.clean_mounts()
    R.sh("A", f"sudo rm -f {ACK}")
    vol = DRILL
    res = {"drill": DRILL}
    R.mount("A", vol)
    # phase 1: kill -9 the writer's client mid-run
    w = writer(0, 30)
    time.sleep(8)
    R.sh("A", "sudo pkill -9 -f 'pt-sharedfs mount .* /srv/sfsperf/mnt/a$'")
    try:
        p1 = R.bg_wait(w)
    except RuntimeError as e:
        p1 = {"error": str(e)[-300:]}
    res["phase1_kill_client"] = p1
    R.sh("A", "sudo umount -l /srv/sfsperf/mnt/a; true", check=False)
    # same cache dir: the remount replays the lease journal
    res["remount_ms"] = R.mount("A", vol, fresh=False, drop=False)
    last = int(R.sh("A", f"sudo tail -1 {ACK} || echo -1").strip() or -1)
    # phase 2: restart metad mid-run
    w = writer(last + 1, 30)
    time.sleep(8)
    R.sh("B", "sudo systemctl restart sfsperf-metad")
    res["phase2_metad_restart"] = R.bg_wait(w)
    # verify from the other host, on a fresh mount, and on A
    R.mount("B", vol)
    acks = R.sh("A", f"sudo cat {ACK}")  # the acknowledged seqs, logged on A's local disk
    R.sh("B", f"printf '%s' {shlex.quote(acks)} | sudo tee {ACK} >/dev/null")
    res["verify_B"] = R.B("B", "drill-verify", "--file", "/srv/sfsperf/mnt/b/drill.dat", "--ack", ACK, "--drill", DRILL, "--drop")
    res["verify_A"] = R.B("A", "drill-verify", "--file", FILE, "--ack", ACK, "--drill", DRILL, "--drop")
    R.clean_mounts()
    print(json.dumps(res, indent=1))
    lost = res["verify_B"]["lost_or_torn"] + res["verify_A"]["lost_or_torn"]
    print(f"drill: {res['verify_B']['acked']} acknowledged records, {lost} lost or torn -> {'PASS' if lost == 0 else 'FAIL'}")
    if lost:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
