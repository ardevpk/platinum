#!/usr/bin/env python3
import concurrent.futures, json, os, ssl, sys, time, urllib.request
ctx = ssl._create_unverified_context()
TOKEN=os.environ.get('PT_TOKEN') or sys.exit('set PT_TOKEN (never hardcode a live API token here)')
HDR={'Authorization':f'Bearer {TOKEN}','Content-Type':'application/json'}
API='https://api.platinum.dev'
def req(method, path, body=None, timeout=90):
  data=json.dumps(body).encode() if body is not None else None
  r=urllib.request.Request(API+path,data=data,headers=HDR,method=method)
  try:
    with urllib.request.urlopen(r,timeout=timeout,context=ctx) as resp:
      return resp.status, json.loads(resp.read() or b'null')
  except urllib.error.HTTPError as e:
    try: b=json.loads(e.read() or b'null')
    except: b=None
    return e.code, b
  except Exception as e:
    return 0, {'error': str(e)}

PARENT = sys.argv[1]
N = int(sys.argv[2]) if len(sys.argv) > 2 else 6
print(f"forking parent={PARENT} ×{N} parallel …")
def fork(_):
  t0=time.time()
  st,b = req('POST', f'/v1/sandboxes/{PARENT}/fork', {})
  return time.time()-t0, st, b

with concurrent.futures.ThreadPoolExecutor(max_workers=N) as ex:
  results = list(ex.map(fork, range(N)))

ok = [(t,b) for t,st,b in results if isinstance(b,dict) and b.get('id')]
err = [(t,st,b) for t,st,b in results if not (isinstance(b,dict) and b.get('id'))]
print(f"fork ack: {len(ok)}/{N}  | latencies(ms):", sorted(int(t*1000) for t,_ in ok))
for t,st,b in err: print(f"  err {st}: {b}")
fork_ids = [b['id'] for _,b in ok]
print("ids:", fork_ids)

print("polling 60s for state=running …")
running_at = {}
remaining = set(fork_ids)
poll_start = time.time()
while remaining and time.time()-poll_start < 60:
  with concurrent.futures.ThreadPoolExecutor(max_workers=N) as ex:
    rows = list(ex.map(lambda sid: (sid, req('GET', f'/v1/sandboxes/{sid}')), remaining))
  now = time.time()
  for sid, (st,b) in rows:
    s = (b or {}).get('state','?')
    if s == 'running':
      running_at[sid] = now-poll_start
      remaining.discard(sid)
    elif s in ('failed-start','error'):
      remaining.discard(sid)
  time.sleep(0.2)
print(f"reached running: {len(running_at)}/{len(fork_ids)}")
for sid, t in sorted(running_at.items(), key=lambda x: x[1]):
  print(f"  +{t*1000:.0f}ms {sid[-12:]}")
print(f"NOT running: {[sid[-12:] for sid in remaining]}")
# Final state of all
for sid in fork_ids:
  _, b = req('GET', f'/v1/sandboxes/{sid}')
  s = (b or {}).get('state','?'); ip = (b or {}).get('internalIp','?'); err = (b or {}).get('errorMessage','')
  print(f"  {sid[-12:]} state={s} ip={ip} err={err}")
