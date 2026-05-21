#!/usr/bin/env python3
"""Deep stress / stability tests for AegentCloud using kortix-computer template.

Sections:
  1. Fine-grained cold-spawn distribution (200ms poll)
  2. Sustained spawn rate over N seconds (churn create+delete)
  3. Cross-host placement check
  4. /exec under load (100 concurrent)
  5. Pause / resume cycle latency
  6. Snapshot + fork (clone) latency
  7. Reaper resilience (kill -9 a CH process, time to detect)
"""
import argparse, concurrent.futures, json, os, ssl, statistics, sys, time, urllib.request

API   = os.environ.get("API", "https://api.mikroos.com")
TOKEN = os.environ["ADMIN_TOKEN"]
HDR   = {"Authorization": f"Bearer {TOKEN}", "Content-Type": "application/json"}
CTX   = ssl._create_unverified_context()
TPL   = os.environ.get("TPL", "kortix-computer")

def req(method, path, body=None, timeout=15):
  data = json.dumps(body).encode() if body is not None else None
  r = urllib.request.Request(API + path, data=data, headers=HDR, method=method)
  try:
    with urllib.request.urlopen(r, timeout=timeout, context=CTX) as resp:
      return resp.status, json.loads(resp.read() or b"null")
  except urllib.error.HTTPError as e:
    try: body = json.loads(e.read() or b"null")
    except Exception: body = None
    return e.code, body
  except Exception as e:
    return 0, {"error": str(e)}

def create(cpu=2, ram=4096, disk=2):
  return req("POST", "/v1/sandboxes", {"template": TPL, "cpu": cpu, "ram_mb": ram, "disk_gb": disk})

def get(sid): return req("GET", f"/v1/sandboxes/{sid}")
def delete(sid): return req("DELETE", f"/v1/sandboxes/{sid}")

def pct(vals, q):
  if not vals: return None
  s = sorted(vals); n = len(s)
  return s[max(0, min(n-1, int(q*n)))]

def fmt_pct(vals):
  if not vals: return "(empty)"
  return f"min={min(vals)*1000:.0f}ms P50={pct(vals,.5)*1000:.0f}ms P90={pct(vals,.9)*1000:.0f}ms P95={pct(vals,.95)*1000:.0f}ms P99={pct(vals,.99)*1000:.0f}ms max={max(vals)*1000:.0f}ms n={len(vals)}"

# ─────────────────────── Section 1: Fine-grained cold-spawn ───────────────────────
def test_cold_spawn_fine(n=30):
  print(f"\n━━━━ §1 cold-spawn distribution (n={n}, poll=200ms) ━━━━")
  t0 = time.time()
  with concurrent.futures.ThreadPoolExecutor(max_workers=min(n, 50)) as ex:
    fut2ts = {}
    for _ in range(n):
      f = ex.submit(create)
      fut2ts[f] = time.time()
    results = [(fut2ts[f], f.result()) for f in concurrent.futures.as_completed(fut2ts)]
  ids = []
  post_ts = {}  # id → time when POST returned
  rejects = 0
  for ts, (st, b) in results:
    if isinstance(b, dict) and b.get("id"):
      ids.append(b["id"])
      post_ts[b["id"]] = ts
    else:
      rejects += 1
  print(f"  POST: {len(ids)}/{n} accepted, {rejects} rejected, wall={int((time.time()-t0)*1000)}ms")
  if not ids: return None
  # Fine poll
  running_at = {}
  remaining = set(ids)
  poll_start = time.time()
  while remaining and time.time() - poll_start < 90:
    with concurrent.futures.ThreadPoolExecutor(max_workers=20) as ex:
      rows = list(ex.map(lambda sid: (sid, get(sid)), remaining))
    now = time.time()
    for sid, (st, b) in rows:
      s = (b or {}).get("state", "?")
      if s == "running":
        running_at[sid] = now - post_ts[sid]
        remaining.discard(sid)
      elif s in ("failed-start", "error"):
        remaining.discard(sid)
    time.sleep(0.2)
  print(f"  POST→running: {fmt_pct(list(running_at.values()))}")
  return ids

# ─────────────────────── Section 2: Sustained spawn rate ───────────────────────
def test_sustained_rate(duration_s=30, target_concurrent=8):
  print(f"\n━━━━ §2 sustained churn (create+delete, {duration_s}s, ≤{target_concurrent} in flight) ━━━━")
  end = time.time() + duration_s
  spawned = 0
  failed  = 0
  active  = set()
  spawn_latencies = []
  delete_latencies = []
  lock = __import__("threading").Lock()
  def lifecycle():
    nonlocal spawned, failed
    t0 = time.time()
    st, b = create()
    if not (isinstance(b, dict) and b.get("id")):
      with lock: failed += 1
      return
    sid = b["id"]
    # Poll to running
    while time.time() - t0 < 15:
      sst, sb = get(sid)
      if sst == 200 and (sb or {}).get("state") == "running":
        with lock:
          spawned += 1
          spawn_latencies.append(time.time() - t0)
          active.add(sid)
        break
      time.sleep(0.2)
    else:
      with lock: failed += 1
      return
    # Delete immediately
    td0 = time.time()
    delete(sid)
    with lock:
      delete_latencies.append(time.time() - td0)
      active.discard(sid)
  pool = concurrent.futures.ThreadPoolExecutor(max_workers=target_concurrent)
  in_flight = []
  while time.time() < end:
    # Refill to target
    in_flight = [f for f in in_flight if not f.done()]
    while len(in_flight) < target_concurrent and time.time() < end:
      in_flight.append(pool.submit(lifecycle))
    time.sleep(0.05)
  # Drain
  for f in in_flight: f.result()
  pool.shutdown(wait=True)
  rate = spawned / duration_s
  print(f"  spawned={spawned} failed={failed} → {rate:.2f} sbx/s sustained")
  print(f"  cold-spawn latency: {fmt_pct(spawn_latencies)}")
  print(f"  delete ack: {fmt_pct(delete_latencies)}")

# ─────────────────────── Section 3: Cross-host placement ───────────────────────
def test_placement(n=20):
  print(f"\n━━━━ §3 placement balance (n={n}) ━━━━")
  with concurrent.futures.ThreadPoolExecutor(max_workers=20) as ex:
    results = list(ex.map(lambda _: create(), range(n)))
  ids = [b["id"] for st, b in results if isinstance(b, dict) and b.get("id")]
  if not ids: print("  no spawns"); return []
  # Wait for placement (host_id appears once scheduled)
  time.sleep(2)
  per_host = {}
  for sid in ids:
    _, sb = get(sid)
    h = (sb or {}).get("hostId", "unknown")
    per_host[h] = per_host.get(h, 0) + 1
  total = sum(per_host.values())
  for h, c in per_host.items():
    print(f"  host {h[-12:]:<12}  {c:>3}/{total}  ({100*c/total:.0f}%)")
  return ids

# ─────────────────────── Section 4: /exec under load ───────────────────────
def test_exec_under_load(ids, n_parallel=100):
  print(f"\n━━━━ §4 /exec under load ({n_parallel} concurrent calls across {len(ids)} sandboxes) ━━━━")
  if not ids: print("  no sandboxes"); return
  import random
  def one_call(_):
    sid = random.choice(ids)
    t0 = time.time()
    st, b = req("POST", f"/v1/sandboxes/{sid}/exec", {"cmd":["sh","-c","echo hi; expr 2 + 3"], "timeout_ms": 5000})
    return st, time.time()-t0, b
  with concurrent.futures.ThreadPoolExecutor(max_workers=n_parallel) as ex:
    t0 = time.time()
    results = list(ex.map(one_call, range(n_parallel)))
    wall = time.time() - t0
  ok = sum(1 for st, _, _ in results if st == 200)
  latencies = [d for _, d, _ in results]
  print(f"  ok={ok}/{n_parallel}  wall={wall*1000:.0f}ms  per-call: {fmt_pct(latencies)}")

# ─────────────────────── Section 5: Pause / resume ───────────────────────
def test_pause_resume(sid):
  print(f"\n━━━━ §5 pause/resume on {sid[-12:]} ━━━━")
  if not sid: print("  no sbx"); return
  for trial in range(3):
    t0 = time.time(); st, _ = req("POST", f"/v1/sandboxes/{sid}/pause"); tp = time.time()-t0
    # Wait until state=paused
    for _ in range(50):
      _, b = get(sid)
      if (b or {}).get("state") == "paused": break
      time.sleep(0.2)
    t0 = time.time(); st, _ = req("POST", f"/v1/sandboxes/{sid}/resume"); tr = time.time()-t0
    for _ in range(50):
      _, b = get(sid)
      if (b or {}).get("state") == "running": break
      time.sleep(0.2)
    print(f"  trial {trial}: pause-ack={tp*1000:.0f}ms resume-ack={tr*1000:.0f}ms")

# ─────────────────────── Section 6: Snapshot + fork ───────────────────────
def test_fork(parent, k=8, serial=False):
  print(f"\n━━━━ §6 fork (snapshot+clone) {'serial' if serial else 'parallel'} ×{k} from {parent[-12:]} ━━━━")
  if not parent: print("  no parent"); return []
  def fork(_):
    t0 = time.time()
    st, b = req("POST", f"/v1/sandboxes/{parent}/fork", {}, timeout=90)
    return time.time()-t0, st, b
  ack_times = []; fork_ids = []; snap_sizes = []; snap_tooks = []
  if serial:
    for i in range(k):
      t, st, b = fork(i)
      ack_times.append(t)
      if isinstance(b, dict) and b.get("id"):
        fork_ids.append(b["id"])
        snap_sizes.append(b.get("snapshot_size_bytes", 0))
        snap_tooks.append(b.get("snapshot_took_ms", 0))
  else:
    with concurrent.futures.ThreadPoolExecutor(max_workers=k) as ex:
      res = list(ex.map(fork, range(k)))
    for t, st, b in res:
      ack_times.append(t)
      if isinstance(b, dict) and b.get("id"):
        fork_ids.append(b["id"])
        snap_sizes.append(b.get("snapshot_size_bytes", 0))
        snap_tooks.append(b.get("snapshot_took_ms", 0))
  print(f"  fork ack (incl snapshot+clone start): {fmt_pct(ack_times)}")
  if snap_sizes: print(f"  snapshot bytes per call: avg={sum(snap_sizes)/len(snap_sizes)/(1024*1024):.1f}MB max={max(snap_sizes)/(1024*1024):.1f}MB")
  if snap_tooks: print(f"  snapshot host time (ms): avg={sum(snap_tooks)/len(snap_tooks):.0f} max={max(snap_tooks)}")
  ready_at = {}
  t0 = time.time(); remaining = set(fork_ids)
  while remaining and time.time()-t0 < 60:
    with concurrent.futures.ThreadPoolExecutor(max_workers=20) as ex:
      rows = list(ex.map(lambda sid: (sid, get(sid)), remaining))
    now = time.time()
    for sid, (st, b) in rows:
      s = (b or {}).get("state", "?")
      if s == "running":
        ready_at[sid] = now - t0
        remaining.discard(sid)
      elif s in ("failed-start","error"):
        remaining.discard(sid)
    time.sleep(0.1)
  print(f"  clone → running (from fork-call start, including ack time): {fmt_pct(list(ready_at.values()))}")
  return fork_ids

# ─────────────────────── Section 7: Cluster snapshot ───────────────────────
def cluster_snapshot(label=""):
  st, d = req("GET", "/internal/admin/capacity.json")
  if not isinstance(d, dict) or "cluster" not in d: print(f"  capacity: {st} {d}"); return
  c = d["cluster"]
  print(f"  [{label}] running={c['running_sbx']} ram={c['ram_pct']}% cpu={c['cpu_pct']}% disk={c['disk_allocated_gb']}/{c['disk_total_gb']}GB")
  for h in d["hosts"]:
    pctram = round(100 * h["ramAllocatedMb"] / h["ramTotalMb"]) if h["ramTotalMb"] else 0
    print(f"    {h['publicIp']:<15} state={h['state']:<8} ram={pctram:>3}% cpu_alloc={h['cpuAllocated']}/{h['cpuTotal']}")

def cleanup(ids):
  if not ids: return
  print(f"\n  cleanup: deleting {len(ids)} sbx")
  with concurrent.futures.ThreadPoolExecutor(max_workers=20) as ex:
    list(ex.map(delete, ids))

def main():
  ap = argparse.ArgumentParser()
  ap.add_argument("--sections", default="1,2,3,4,5,6", help="comma list")
  ap.add_argument("--cold-n", type=int, default=30)
  ap.add_argument("--sustained-s", type=int, default=30)
  ap.add_argument("--sustained-c", type=int, default=8)
  ap.add_argument("--placement-n", type=int, default=20)
  ap.add_argument("--exec-n", type=int, default=100)
  ap.add_argument("--fork-k", type=int, default=8)
  a = ap.parse_args()
  sections = set(a.sections.split(","))
  print(f"━━━━ AegentCloud stress test — template={TPL}, sections={sorted(sections)} ━━━━")
  cluster_snapshot("start")
  all_created = []
  parent = None
  if "1" in sections:
    ids = test_cold_spawn_fine(a.cold_n) or []
    all_created += ids
    if ids: parent = ids[0]
  if "2" in sections:
    test_sustained_rate(a.sustained_s, a.sustained_c)
    cluster_snapshot("after §2")
  if "3" in sections:
    ids = test_placement(a.placement_n)
    all_created += ids
    if ids and not parent: parent = ids[0]
  if "4" in sections:
    if not all_created:
      print("  §4 needs running sbx; spawning 10 …")
      with concurrent.futures.ThreadPoolExecutor(max_workers=10) as ex:
        results = list(ex.map(lambda _: create(), range(10)))
      seeds = [b["id"] for st, b in results if isinstance(b, dict) and b.get("id")]
      time.sleep(3); all_created += seeds
    test_exec_under_load(all_created, a.exec_n)
  if "5" in sections:
    test_pause_resume(parent)
  if "6" in sections:
    if not parent:
      print("  §6 needs parent; spawning one …")
      _, b = create()
      if isinstance(b, dict) and b.get("id"):
        parent = b["id"]; all_created.append(parent)
        # Wait for parent to reach running
        for _ in range(30):
          _, sb = get(parent)
          if (sb or {}).get("state") == "running": break
          time.sleep(0.5)
    s = test_fork(parent, max(3, a.fork_k//2), serial=True)
    p = test_fork(parent, a.fork_k, serial=False)
    all_created += (s or []) + (p or [])
  print()
  cluster_snapshot("end")
  cleanup(all_created)

if __name__ == "__main__":
  main()
