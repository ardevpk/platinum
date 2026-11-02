#!/usr/bin/env python3
"""relocate_e2e.py — on the load lane: a STOPPED box with a real drive mount, whose own host is
full, is started. Does it relocate, with the file it wrote and the process it ran intact?

  lane-run relocate-e2e --wait 3600 -- python3 -I relocate_e2e.py > result.json

Run it on the bench CP (78.232.61.137), from a giga checkout (GIGA_DIR, default /opt/giga).
Steps, all on the lane (CP 78.232.61.154 + its two hosts):
  1. a volume, a sandbox, the volume attached at /data; 1 MiB of random bytes written there and
     its sha256 kept; RAM state armed like giga's: 64 MiB in /dev/shm (RAM only) and a setsid'd
     process (its pid)
  2. stop; wait until the stop snapshot is pushed to S3 (snap_refs_uploaded_at >= stopped_at,
     what a relocation needs); read the mount row (state, dirty bytes, unsaved) and the host beat
  3. make the box's host FULL: hosts.cpu_total = 1 on the lane DB (the box needs the lane's shape, 4 vCPU), checked to
     hold across a heartbeat
  4. POST /start; then where it runs, the drive file's sha256, the RAM file's sha256 and whether
     the process lives (RAM intact = a memory restore, not a cold boot)
  5. always: the host's cpu_total put back, the sandbox and the volume deleted
Prints one JSON object; "outcome" is relocated | refused_capacity | other.
"""
import hashlib, json, os, subprocess, sys, time, urllib.error, urllib.request

sys.path.insert(0, os.environ.get("GIGA_DIR", "/opt/giga"))
from core import Target  # noqa: E402

T = Target.load("lane")
CP = "root@78.232.61.154"
CP_KEY = "/root/.ssh/lane_cp_ed25519"
SSHO = ["-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes", "-o", "ConnectTimeout=15"]
out = {"at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "steps": []}


def note(step, **kw):
    out["steps"].append({"step": step, "t": round(time.time() - T0, 1), **kw})
    print(f"[{time.time() - T0:6.1f}s] {step} {json.dumps(kw)[:300]}", file=sys.stderr)


def api(method, path, body=None, timeout=180):
    r = urllib.request.Request(T.api + path, data=json.dumps(body).encode() if body is not None else None, method=method,
                               headers={"Authorization": f"Bearer {T.key}", "Content-Type": "application/json", "User-Agent": "relocate-e2e/1"})
    try:
        with urllib.request.urlopen(r, timeout=timeout) as x:
            raw = x.read()
            return x.status, json.loads(raw or b"null")
    except urllib.error.HTTPError as e:
        raw = e.read()
        try:
            return e.code, json.loads(raw or b"null")
        except ValueError:
            return e.code, {"raw": raw[:200].decode("utf-8", "replace")}


def sql(q):
    """Rows 'a|b|c' from the lane CP's DB (lane-roll-q.sh: credentials from the CP's env file)."""
    r = subprocess.run(["ssh", "-i", CP_KEY, *SSHO, CP, "/root/lane-roll-q.sh"], input=q, capture_output=True, text=True, timeout=60)
    if r.returncode:
        raise RuntimeError(f"lane sql failed: {r.stderr.strip()[:200]}")
    return [l.split("|") for l in r.stdout.strip().splitlines() if l]


def exec_(sid, cmd, timeout_ms=60000):
    code, b = api("POST", f"/v1/sandboxes/{sid}/exec", {"cmd": ["sh", "-c", cmd], "timeout_ms": timeout_ms})
    res = ((b.get("result") or b) if isinstance(b, dict) else {}) or {}   # {"result": {"stdout", "exit_code"}}
    return code, str(res.get("stdout") or "") if res.get("exit_code") == 0 else "", b


def until(fn, timeout, step=2.0):
    end = time.time() + timeout
    while time.time() < end:
        v = fn()
        if v:
            return v
        time.sleep(step)
    return None


T0 = time.time()
sid = vol = host = None
orig_cpu = None
try:
    out["lane_version"] = api("GET", "/")[1].get("sourceVersion")
    name = f"reloc-e2e-{int(T0)}"
    code, v = api("POST", "/v1/volumes", {"name": name})
    vol = (v or {}).get("id") or (v or {}).get("name")
    note("volume", code=code, id=vol)
    code, s = api("POST", "/v1/sandboxes?wait_for_state=running",
                  {"template": T.template, "cpu": T.shape[0], "ram_mb": T.shape[1], "disk_gb": T.shape[2], "metadata": {"probe": "relocate-e2e"}})
    sid = (s or {}).get("id")
    note("create", code=code, id=sid, state=(s or {}).get("state"), shape=list(T.shape), error=str((s or {}).get("error", ""))[:160])
    if not sid:
        raise RuntimeError(f"create failed: {code} {str(s)[:200]}")
    code, m = api("POST", f"/v1/sandboxes/{sid}/volumes/_", {"volume": name, "mount_path": "/data"}, timeout=120)
    mid = (m or {}).get("id")
    mounted = until(lambda: api("GET", f"/v1/sandboxes/{sid}/volumes/{mid}")[1].get("state") == "mounted", 120)
    note("attach", code=code, mount=mid, mounted=bool(mounted))
    code, sha_out, _ = exec_(sid, "head -c 1048576 /dev/urandom > /data/proof.bin && sync && sha256sum /data/proof.bin | cut -d' ' -f1")
    want_sha = sha_out.strip()
    # RAM state the way giga arms it (checks_integrity._arm_ram): tmpfs bytes live only in RAM,
    # so they survive only a memory restore; a setsid'd process outlives the exec session.
    exec_(sid, "head -c 64M /dev/urandom > /dev/shm/proof && sync")
    exec_(sid, "setsid sh -c 'echo $$ > /run/proof.pid; exec sleep 1000000' </dev/null >/dev/null 2>&1 & i=0; "
               "while [ ! -s /run/proof.pid ] && [ $i -lt 100 ]; do sleep 0.05; i=$((i+1)); done")
    pid = exec_(sid, "cat /run/proof.pid")[1].strip()
    want_ram = exec_(sid, "sha256sum /dev/shm/proof | cut -d' ' -f1")[1].strip()
    alive0 = exec_(sid, f"kill -0 {pid} && echo alive || echo gone")[1].strip()
    note("arm", file_sha=want_sha, ram_sha=want_ram, pid=pid, alive_before_stop=alive0, code=code)
    host = sql(f"BEGIN READ ONLY; SELECT host_id FROM sandboxes WHERE id = '{sid}'; ROLLBACK;\n")[0][0]
    note("placed", host=host)

    code, b = api("POST", f"/v1/sandboxes/{sid}/stop?wait_for_state=stopped", {}, timeout=300)
    note("stop", code=code, state=(b or {}).get("state"))
    pushed = until(lambda: sql(f"BEGIN READ ONLY; SELECT (snap_refs_uploaded_at IS NOT NULL AND snap_refs_uploaded_at >= stopped_at)::text "
                               f"FROM sandboxes WHERE id = '{sid}'; ROLLBACK;\n")[0][0] == "true", 300, 3)
    note("snapshot_pushed", ok=bool(pushed))
    mrow = sql(f"BEGIN READ ONLY; SELECT m.state, m.dirty_bytes, (m.unsaved_since IS NULL)::text, (h.last_heartbeat > m.updated_at)::text, "
               f"(h.metadata ? 'volUnflushed')::text FROM volume_mounts m JOIN hosts h ON h.id = '{host}' "
               f"WHERE m.sandbox_id = '{sid}' AND m.unmounted_at IS NULL; ROLLBACK;\n")
    until(lambda: sql(f"BEGIN READ ONLY; SELECT (h.last_heartbeat > m.updated_at)::text FROM volume_mounts m JOIN hosts h ON h.id = '{host}' "
                      f"WHERE m.sandbox_id = '{sid}' AND m.unmounted_at IS NULL; ROLLBACK;\n")[0][0] == "true", 60, 2)
    note("mount_after_stop", rows=mrow)

    orig_cpu = sql(f"BEGIN READ ONLY; SELECT cpu_total FROM hosts WHERE id = '{host}'; ROLLBACK;\n")[0][0]
    sql(f"UPDATE hosts SET cpu_total = 1 WHERE id = '{host}';\n")
    time.sleep(12)  # one heartbeat or more: the fill must hold
    held = sql(f"BEGIN READ ONLY; SELECT cpu_total FROM hosts WHERE id = '{host}'; ROLLBACK;\n")[0][0]
    note("host_full", host=host, cpu_total_was=orig_cpu, cpu_total_now=held)

    t = time.time()
    code, b = api("POST", f"/v1/sandboxes/{sid}/start?wait_for_state=running", {}, timeout=300)
    start_ms = round((time.time() - t) * 1000)
    note("start", code=code, ms=start_ms, state=(b or {}).get("state"), code_field=(b or {}).get("code"), error=str((b or {}).get("error", ""))[:160])
    out["start_code"] = code
    if code in (200, 202):
        until(lambda: api("GET", f"/v1/sandboxes/{sid}")[1].get("state") == "running", 300)
        new_host = sql(f"BEGIN READ ONLY; SELECT host_id FROM sandboxes WHERE id = '{sid}'; ROLLBACK;\n")[0][0]
        c3, got_sha, _ = exec_(sid, "sha256sum /data/proof.bin | cut -d' ' -f1")
        c4, alive, _ = exec_(sid, f"kill -0 {pid} 2>/dev/null && echo alive || echo gone")
        got_ram = exec_(sid, "sha256sum /dev/shm/proof 2>/dev/null | cut -d' ' -f1")[1].strip()
        out["ram_intact"] = bool(want_ram) and got_ram == want_ram
        mafter = sql(f"BEGIN READ ONLY; SELECT state, host_id FROM volume_mounts WHERE sandbox_id = '{sid}' AND unmounted_at IS NULL; ROLLBACK;\n")
        out.update(moved=new_host != host, file_intact=got_sha.strip() == want_sha and bool(want_sha), process=alive.strip())
        note("after_start", host=new_host, moved=new_host != host, file_sha=got_sha.strip(), intact=out["file_intact"],
             ram_intact=out["ram_intact"], process=alive.strip(), mount=mafter)
        out["outcome"] = "relocated" if out["moved"] else "started_in_place"
    elif code == 503 and (b or {}).get("code") == "capacity":
        out["outcome"] = "refused_capacity"
    else:
        out["outcome"] = "other"
except Exception as e:  # noqa: BLE001
    out["outcome"] = "error"
    out["error"] = f"{type(e).__name__}: {str(e)[:300]}"
finally:
    if host and orig_cpu is not None:
        sql(f"UPDATE hosts SET cpu_total = {int(orig_cpu)} WHERE id = '{host}';\n")
        note("host_restored", cpu_total=orig_cpu)
    if sid:
        note("delete_sandbox", code=api("DELETE", f"/v1/sandboxes/{sid}")[0])
    if vol:
        time.sleep(5)
        note("delete_volume", code=api("DELETE", f"/v1/volumes/{vol}")[0])
    print(json.dumps(out, indent=1))
