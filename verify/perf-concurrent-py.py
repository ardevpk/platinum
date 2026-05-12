#!/usr/bin/env python3
"""
Head-to-head perf bench against CubeSandbox's "50 concurrent: avg 67ms, P95 90ms, P99 137ms".

Uses a single http.client.HTTPConnection per worker with keep-alive, threaded
ThreadPoolExecutor with N workers each issuing one create+delete pair. Removes
per-request fork/curl overhead from the curl-based script.

Usage:  python3 verify/perf-concurrent-py.py [N]
"""
import os, sys, json, time, http.client, concurrent.futures, statistics

N = int(sys.argv[1]) if len(sys.argv) > 1 else 50
API = os.environ.get("API", "http://127.0.0.1:3000")
TOKEN = os.environ.get("ADMIN_TOKEN", "dev_admin_token_change_me")
host, port = API.replace("http://", "").split(":")
port = int(port)

HEADERS = {
    "Authorization": f"Bearer {TOKEN}",
    "Content-Type": "application/json",
    "Connection": "keep-alive",
}
BODY = json.dumps({"template": "dnah-base", "ram_mb": 256, "cpu": 1, "disk_gb": 1})

def one_request():
    conn = http.client.HTTPConnection(host, port, timeout=30)
    t0 = time.perf_counter_ns()
    conn.request("POST", "/v1/sandboxes", BODY, HEADERS)
    resp = conn.getresponse()
    raw = resp.read()
    t1 = time.perf_counter_ns()
    if resp.status >= 400:
        conn.close()
        return None, (t1 - t0) / 1_000_000, resp.status, raw
    sid = json.loads(raw)["id"]
    # Don't measure delete; just clean up
    conn.request("DELETE", f"/v1/sandboxes/{sid}", "", {"Authorization": HEADERS["Authorization"], "Connection": "close"})
    conn.getresponse().read()
    conn.close()
    return sid, (t1 - t0) / 1_000_000, resp.status, None

def pct(arr, q):
    s = sorted(arr)
    idx = max(0, min(len(s)-1, int(q/100 * (len(s)-1))))
    return s[idx]

print(f"═══ {N}-concurrent create — keep-alive HTTP, Python ThreadPool ═══")
print(f"target: Cube 50-concurrent: avg 67ms · P95 90ms · P99 137ms")

# Warm up the path
for _ in range(3):
    one_request()
time.sleep(2)

t_start = time.perf_counter_ns()
with concurrent.futures.ThreadPoolExecutor(max_workers=N) as ex:
    results = list(ex.map(lambda _: one_request(), range(N)))
t_end = time.perf_counter_ns()
wall_ms = (t_end - t_start) / 1_000_000

oks = [r for r in results if r[0]]
fails = [r for r in results if not r[0]]
lats = [r[1] for r in oks]

print(f"\n  N={N}  ok={len(oks)}  fail={len(fails)}  wall={wall_ms:.0f}ms")
if lats:
    print(f"  min={min(lats):.0f}ms  avg={statistics.mean(lats):.1f}ms  "
          f"P50={pct(lats,50):.0f}ms  P90={pct(lats,90):.0f}ms  "
          f"P95={pct(lats,95):.0f}ms  P99={pct(lats,99):.0f}ms  max={max(lats):.0f}ms")
    print(f"  throughput: {len(oks) / (wall_ms/1000):.2f} sbx/s (wall-clock)")
else:
    print("all failed:", fails[:3])
