#!/usr/bin/env python3
"""Mass-spawn Kortix Suna sandboxes via AegentCloud's REST API. Measure perf."""
import argparse, concurrent.futures, json, os, ssl, sys, time, urllib.request

API   = os.environ.get("API", "https://api.mikroos.com")
TOKEN = os.environ["ADMIN_TOKEN"]
HDR   = {"Authorization": f"Bearer {TOKEN}", "Content-Type": "application/json"}
CTX   = ssl._create_unverified_context()                # self-signed sandbox wildcard

def req(method, path, body=None, host=API, timeout=15):
  url  = host + path
  data = json.dumps(body).encode() if body is not None else None
  r = urllib.request.Request(url, data=data, headers=HDR, method=method)
  try:
    with urllib.request.urlopen(r, timeout=timeout, context=CTX) as resp:
      return resp.status, json.loads(resp.read() or b"null")
  except urllib.error.HTTPError as e:
    try: body = json.loads(e.read() or b"null")
    except Exception: body = None
    return e.code, body
  except Exception as e:
    return 0, {"error": str(e)}

def create(cpu, ram, disk):
  return req("POST", "/v1/sandboxes",
             {"template":"kortix-computer","cpu":cpu,"ram_mb":ram,"disk_gb":disk})

def get(sid):
  st, body = req("GET", f"/v1/sandboxes/{sid}")
  return body if st == 200 else None

def main():
  ap = argparse.ArgumentParser()
  ap.add_argument("--target", type=int, default=20)
  ap.add_argument("--cpu",    type=int, default=2)
  ap.add_argument("--ram",    type=int, default=4096)
  ap.add_argument("--disk",   type=int, default=20)
  ap.add_argument("--max-poll-s", type=int, default=900)
  ap.add_argument("--out",    default="/tmp/suna-results.json")
  a = ap.parse_args()

  print(f"═══ spawning {a.target} Suna sandboxes ({a.cpu} vCPU · {a.ram} MiB · {a.disk} GiB) ═══")
  t0 = time.time()
  with concurrent.futures.ThreadPoolExecutor(max_workers=min(a.target, 50)) as ex:
    results = list(ex.map(lambda _: create(a.cpu, a.ram, a.disk), range(a.target)))
  t1 = time.time()
  ids = [b["id"] for st, b in results if isinstance(b, dict) and b.get("id")]
  errs = [(st, b) for st, b in results if not (isinstance(b, dict) and b.get("id"))]
  print(f"  POST wall: {int((t1-t0)*1000)}ms · {len(ids)}/{a.target} accepted")
  if errs:
    by_err = {}
    for st, b in errs[:50]:
      key = (b.get("error", "?") if isinstance(b, dict) else "?") + f" [{st}]"
      by_err[key] = by_err.get(key, 0) + 1
    for k, v in by_err.items(): print(f"  reject: {k!r} ×{v}")
  if not ids: sys.exit(1)

  # Poll until all settled. Track first-running-at per sandbox so we can build percentiles.
  first_running = {}
  failed_ids   = set()
  start = time.time()
  last_printed = -1
  with concurrent.futures.ThreadPoolExecutor(max_workers=20) as ex:
    while time.time() - start < a.max_poll_s:
      rows = list(ex.map(get, ids))
      now  = time.time()
      run = []; fail = []; prov = []
      for sid, r in zip(ids, rows):
        s = (r or {}).get("state", "?")
        if s == "running" and sid not in first_running:
          first_running[sid] = now - start
        if s == "running":  run.append(sid)
        elif s in ("failed-start", "error"): fail.append(sid); failed_ids.add(sid)
        else: prov.append(sid)
      total = len(run) + len(fail)
      if total != last_printed or (now - start) - int(now - start) < 0.05:
        elapsed = int(now - start)
        print(f"  +{elapsed:4d}s  running={len(run)}  prov={len(prov)}  failed={len(fail)}")
        last_printed = total
      if total >= len(ids):
        break
      time.sleep(3)
  wall = int(time.time() - t0)
  print(f"\n═══ wall {wall}s · running {len(first_running)}/{len(ids)} · failed {len(failed_ids)} ═══")

  # Percentiles
  if first_running:
    ts = sorted(first_running.values())
    n  = len(ts)
    def p(q): return ts[max(0, min(n-1, int(q*n)))]
    print(f"  POST→running  P50={p(0.5)*1000:.0f}ms  P90={p(0.9)*1000:.0f}ms  P95={p(0.95)*1000:.0f}ms  P99={p(0.99)*1000:.0f}ms  max={ts[-1]*1000:.0f}ms")

  # Health probe on one live sandbox
  live = next(iter(first_running.keys()), None)
  health_status = None; live_url = None
  if live:
    print(f"\n═══ expose :8000 + /kortix/health probe on {live} ═══")
    sc, ex = req("POST", f"/v1/sandboxes/{live}/expose", {"port":8000, "public":True})
    live_url = ex.get("url") if isinstance(ex, dict) else None
    print(f"  url: {live_url}")
    if live_url:
      for i in range(60):
        try:
          with urllib.request.urlopen(live_url.rstrip("/") + "/kortix/health", timeout=5, context=CTX) as r:
            health_status = r.status; break
        except urllib.error.HTTPError as e:
          health_status = e.code
        except Exception:
          health_status = None
        time.sleep(1)
      print(f"  /kortix/health → {health_status}  (after {i+1}s polling)" if health_status == 200 else f"  /kortix/health did NOT reach 200 in 60s (last={health_status})")

  # Cluster snapshot
  print("\n═══ cluster snapshot ═══")
  _, cap = req("GET", "/internal/admin/capacity.json")
  if isinstance(cap, dict) and "cluster" in cap:
    c = cap["cluster"]; rec = cap["recommendation"]
    print(f"  hosts: {c['hosts_total']}/{c['hosts_ready']}  running: {c['running_sbx']}  pool: {c['warm_pool_current']}")
    print(f"  RAM:   {c['ram_pct']}% ({c['ram_allocated_mb']/1024:.1f}/{c['ram_total_mb']/1024:.0f} GiB)")
    print(f"  CPU:   {c['cpu_pct']}% ({c['cpu_allocated']}/{c['cpu_total']})")
    print(f"  rec:   {rec['action']} — {rec['reason']}")
    for h in cap["hosts"]:
      pct = round(100 * h["ramAllocatedMb"] / h["ramTotalMb"]) if h["ramTotalMb"] else 0
      print(f"   · {h['id'][-10:]} {h['publicIp']} {h['ramTotalMb']/1024:.0f}G · {pct}% used")

  out = {
    "target": a.target, "accepted": len(ids), "running": len(first_running),
    "failed": len(failed_ids), "wall_s": wall,
    "post_to_running_ms": {q: int(p(q)*1000) for q in [0.5,0.9,0.95,0.99]} if first_running else {},
    "health_status": health_status, "live_url": live_url,
  }
  open(a.out, "w").write(json.dumps(out, indent=2))
  print(f"\n  results: {a.out}")
  print(json.dumps(out, indent=2))

if __name__ == "__main__":
  main()
