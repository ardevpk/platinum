#!/bin/bash
# perf-realapp.sh — load test with a realistic Python web service.
#
# 30 sandboxes each run a small Python HTTP handler that allocates 50 KiB and
# does 200 SHA-256 rounds per request (~5 ms CPU on 1 core), then returns
# JSON. A multi-threaded load driver runs ON the host (cross-sandbox network
# is blocked by tenant-isolation nftables) and hits the sandboxes by their
# bridge IP. Sweeps active fraction; measures host CPU + per-VM cgroup CPU%
# + end-to-end p50/p95/p99 latency.
#
# Outputs in /tmp/perf-realapp-$$/.
#
# Run from a workstation with ssh access to daytonah-cp + dnah-h2.

set -o pipefail
API=${API:-http://127.0.0.1:13000}
TOK=$(ssh daytonah-cp "sudo grep -oE '^ADMIN_TOKEN=.*' /etc/dnah.env | cut -d= -f2")
[ -z "$TOK" ] && { echo "no token"; exit 2; }
H="Authorization: Bearer $TOK"
J="Content-Type: application/json"
SSH_H2=dnah-h2
H2_ID=host_01KRH0E7EYE0D87VM5GG79556K

N_TARGETS=${N_TARGETS:-30}
VUS=${VUS:-5}
PHASE_S=${PHASE_S:-60}

OUT=/tmp/perf-realapp-$$
mkdir -p "$OUT"
echo "OUT=$OUT"

log() { printf "[real %s] %s\n" "$(date +%H:%M:%S)" "$*" >&2; }
api_get()  { curl -fsS --max-time 10 -H "$H" "$API$1" 2>/dev/null; }
api_post() { curl -fsS --max-time 30 -X POST -H "$H" -H "$J" -d "$2" "$API$1" 2>/dev/null; }
api_put_file() { curl -fsS --max-time 30 -X PUT -H "$H" --data-binary @"$2" "$API/v1/sandboxes/$1/files?path=$3" 2>/dev/null; }
api_del()  { curl -fsS --max-time 10 -X DELETE -H "$H" "$API$1" 2>/dev/null; }
spawn() { api_post /v1/sandboxes '{"snapshot":"dnah-base","cpu":1,"ram_mb":256,"disk_gb":2}' | jq -r '.id // empty'; }
state_of() { api_get "/v1/sandboxes/$1" | jq -r '.state // "?"'; }
ip_of()    { api_get "/v1/sandboxes/$1" | jq -r '.internalIp // empty'; }
host_id_of(){ api_get "/v1/sandboxes/$1" | jq -r '.hostId // empty'; }
exec_in()  { api_post "/v1/sandboxes/$1/exec" "{\"cmd\":$2,\"timeout_ms\":${3:-5000}}"; }

SBX_FILE=$OUT/all_sbx; : > "$SBX_FILE"
cleanup() {
  log "cleanup"
  while read -r s; do [ -n "$s" ] && api_del "/v1/sandboxes/$s" >/dev/null & done < "$SBX_FILE"
  wait
}
trap cleanup EXIT

# ────────────────────────────────────────────────────────────────────
# Files: app.py (runs in each target), driver.py (runs on host)
# ────────────────────────────────────────────────────────────────────
cat > "$OUT/app.py" <<'PY'
#!/usr/bin/env python3
# Realistic micro-API: each GET does ~50 KiB alloc + 200 SHA-256 rounds → JSON.
import http.server, socketserver, hashlib, json, os, time, sys
PORT = int(os.environ.get("APP_PORT", "8000"))
WORK = int(os.environ.get("APP_WORK_ITERS", "200"))
PAYLOAD = int(os.environ.get("APP_PAYLOAD_BYTES", str(50 * 1024)))

class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a, **k): pass
    def do_GET(self):
        if self.path == "/healthz":
            self.send_response(200); self.send_header("Content-Length","2"); self.end_headers(); self.wfile.write(b"ok"); return
        t0 = time.time()
        data = os.urandom(PAYLOAD)
        h = hashlib.sha256(data).hexdigest()
        for _ in range(WORK):
            h = hashlib.sha256(h.encode()).hexdigest()
        body = json.dumps({"hash": h, "ms": int((time.time() - t0) * 1000)}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

class S(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True

print(f"listen :{PORT} work={WORK} payload={PAYLOAD}", flush=True)
S(("0.0.0.0", PORT), H).serve_forever()
PY

cat > "$OUT/driver.py" <<'PY'
#!/usr/bin/env python3
# Closed-loop HTTP driver using `hey` (one subprocess per active target) so we
# don't trip the python GIL. Aggregates per-target results into a single JSON.
import sys, time, json, random, subprocess, re, os, concurrent.futures
TARGETS = [t for t in sys.argv[1].split(",") if t]
ACTIVE_FRAC = float(sys.argv[2])
VUS = int(sys.argv[3])
DURATION = int(sys.argv[4])

random.seed(42)
n_active = max(1, int(round(len(TARGETS) * ACTIVE_FRAC)))
active = random.sample(TARGETS, n_active)
print(f"active={n_active}/{len(TARGETS)} vus_per_active={VUS} duration={DURATION}", file=sys.stderr)

HEY = os.path.expanduser("~/go/bin/hey")

def run_hey(target):
    # -c=concurrent VUs, -z=duration, -t=10s per-request timeout
    cmd = [HEY, "-c", str(VUS), "-z", f"{DURATION}s", "-t", "10", "-disable-keepalive=false",
           f"http://{target}:8000/"]
    p = subprocess.run(cmd, capture_output=True, text=True, timeout=DURATION + 30)
    return p.stdout + p.stderr

with concurrent.futures.ThreadPoolExecutor(max_workers=len(active)) as ex:
    outs = list(ex.map(run_hey, active))

# Parse each hey output: requests, RPS, percentiles (in seconds).
re_total  = re.compile(r"Total:\s+([\d.]+)\s+secs")
re_reqs   = re.compile(r"Total\s+requests:\s+(\d+)")
re_rps    = re.compile(r"Requests/sec:\s+([\d.]+)")
re_p50    = re.compile(r"50% in\s+([\d.]+)\s+secs")
re_p95    = re.compile(r"95% in\s+([\d.]+)\s+secs")
re_p99    = re.compile(r"99% in\s+([\d.]+)\s+secs")
re_avg    = re.compile(r"Average:\s+([\d.]+)\s+secs")
re_slow   = re.compile(r"Slowest:\s+([\d.]+)\s+secs")
re_errs   = re.compile(r"Error distribution:\s+\[(\d+)\]")
agg = {"requests_total":0,"requests_ok":0,"errors":0,"rps_sum":0.0,
       "p50_max":0.0,"p95_max":0.0,"p99_max":0.0,"max_ms":0.0,"per_target":[]}
for tgt, out in zip(active, outs):
    def get1(p): m = p.search(out); return float(m.group(1)) if m else 0.0
    def geti(p): m = p.search(out); return int(m.group(1)) if m else 0
    reqs = geti(re_reqs); rps = get1(re_rps)
    p50 = get1(re_p50)*1000; p95 = get1(re_p95)*1000; p99 = get1(re_p99)*1000
    slow = get1(re_slow)*1000
    # Hey reports status code histograms; failures appear under 'Status code distribution'
    # any 2xx counts as ok. Count non-2xx + network errors.
    ok = 0
    for line in out.splitlines():
        m = re.match(r"\s*\[(\d+)\]\s+(\d+)\s+responses", line)
        if m and 200 <= int(m.group(1)) < 300:
            ok += int(m.group(2))
    errs = reqs - ok
    agg["requests_total"] += reqs
    agg["requests_ok"] += ok
    agg["errors"] += errs
    agg["rps_sum"] += rps
    agg["p50_max"] = max(agg["p50_max"], p50)
    agg["p95_max"] = max(agg["p95_max"], p95)
    agg["p99_max"] = max(agg["p99_max"], p99)
    agg["max_ms"] = max(agg["max_ms"], slow)
    agg["per_target"].append({"target": tgt, "reqs": reqs, "rps": rps, "p50_ms": p50, "p95_ms": p95, "p99_ms": p99})

print(json.dumps({
    "active_targets": n_active,
    "vus_total": n_active * VUS,
    "duration_s": DURATION,
    "requests_total": agg["requests_total"],
    "requests_ok": agg["requests_ok"],
    "errors": agg["errors"],
    "rps_actual": round(agg["rps_sum"], 2),
    "p50_ms": round(agg["p50_max"], 1),
    "p95_ms": round(agg["p95_max"], 1),
    "p99_ms": round(agg["p99_max"], 1),
    "max_ms": round(agg["max_ms"], 1),
}))
PY

# Sampler script — runs on host, prints one TSV row per call.
cat > "$OUT/host_sample.sh" <<'BASH'
#!/bin/bash
read tag u n s i w q sq st _ </proc/stat
sleep 1
read tag2 u2 n2 s2 i2 w2 q2 sq2 st2 _ </proc/stat
read l1 _ </proc/loadavg
mt=$(awk '/^MemTotal:/{print $2;exit}' /proc/meminfo)
ma=$(awk '/^MemAvailable:/{print $2;exit}' /proc/meminfo)
dt=$(( (u2+n2+s2+i2+w2+q2+sq2+st2) - (u+n+s+i+w+q+sq+st) ))
di=$((i2-i)); du=$(( (u2-u) + (n2-n) )); ds=$((s2-s))
if [ $dt -gt 0 ]; then
  ip=$(awk -v i=$di -v t=$dt 'BEGIN{printf "%.1f", 100*i/t}')
  up=$(awk -v u=$du -v t=$dt 'BEGIN{printf "%.1f", 100*u/t}')
  sp=$(awk -v s=$ds -v t=$dt 'BEGIN{printf "%.1f", 100*s/t}')
  echo "$ip $up $sp $l1 $(( (mt-ma)/1024 ))"
fi
BASH
chmod +x "$OUT/host_sample.sh"

# Upload driver + sampler to host. We use /tmp on h2.
log "Uploading driver.py + host_sample.sh to $SSH_H2"
scp -q "$OUT/driver.py" "$SSH_H2:/tmp/perf-driver.py"
scp -q "$OUT/host_sample.sh" "$SSH_H2:/tmp/perf-host-sample.sh"

# ────────────────────────────────────────────────────────────────────
# Spawn N + 0 targets on h2
# ────────────────────────────────────────────────────────────────────
log "Spawning $N_TARGETS targets on h2"
attempts=0; got=0
TARGETS=()
while [ "$got" -lt "$N_TARGETS" ] && [ "$attempts" -lt 80 ]; do
  id=$(spawn)
  attempts=$((attempts+1))
  [ -z "$id" ] && continue
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    hid=$(host_id_of "$id")
    [ -n "$hid" ] && [ "$hid" != "null" ] && break
    sleep 0.5
  done
  if [ "$hid" = "$H2_ID" ]; then
    echo "$id" >> "$SBX_FILE"
    TARGETS=( "${TARGETS[@]}" "$id" )
    got=$((got+1))
    log "  got $got/$N_TARGETS on h2"
  else
    api_del "/v1/sandboxes/$id" >/dev/null &
  fi
done
[ "$got" -lt "$N_TARGETS" ] && { log "couldn't land enough on h2"; exit 1; }

log "Waiting for sandboxes to reach 'running'"
deadline=$(( $(date +%s) + 120 ))
while [ $(date +%s) -lt $deadline ]; do
  nr=0
  while read -r s; do
    [ "$(state_of "$s")" = "running" ] || nr=$((nr+1))
  done < "$SBX_FILE"
  [ $nr -eq 0 ] && break
  log "  $nr not running yet"
  sleep 3
done

# Gather IPs
log "Gathering internal IPs"
TARGET_IPS=()
for t in "${TARGETS[@]}"; do
  ip=$(ip_of "$t")
  [ -n "$ip" ] && TARGET_IPS=( "${TARGET_IPS[@]}" "$ip" )
done
log "  got ${#TARGET_IPS[@]} IPs"
TARGETS_CSV=$(IFS=,; echo "${TARGET_IPS[*]}")

# Upload + start app
log "Uploading app.py to targets + starting"
for t in "${TARGETS[@]}"; do
  api_put_file "$t" "$OUT/app.py" "/tmp/app.py" >/dev/null &
done
wait
START_CMD='["sh","-c","nohup python3 /tmp/app.py >/tmp/app.log 2>&1 & sleep 1; echo started"]'
for t in "${TARGETS[@]}"; do
  exec_in "$t" "$START_CMD" 8000 >/dev/null &
done
wait
sleep 3   # let apps bind

# Health check from host — keep only IPs that respond
log "Health-checking targets from host"
HEALTHY_IPS=$(ssh "$SSH_H2" "for ip in $(echo $TARGETS_CSV | tr ',' ' '); do
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
    if curl -fsS --max-time 1 http://\$ip:8000/healthz >/dev/null 2>&1; then echo \"\$ip\"; break; fi
    sleep 0.5
  done
done" 2>/dev/null)
TARGETS_CSV=$(echo "$HEALTHY_IPS" | tr '\n' ',' | sed 's/,$//')
N_HEALTHY=$(echo "$HEALTHY_IPS" | wc -l | tr -d ' ')
log "  $N_HEALTHY healthy of $N_TARGETS"
[ "$N_HEALTHY" -lt "$((N_TARGETS / 2))" ] && { log "too few healthy; abort"; exit 1; }

# ────────────────────────────────────────────────────────────────────
# Sampler (background ssh) + phase orchestration
# ────────────────────────────────────────────────────────────────────
HOST_CSV="$OUT/host_cpu.tsv"
echo -e "phase\tts_ms\tcpu_idle_pct\tcpu_user_pct\tcpu_sys_pct\tload1\tmem_used_mb" > "$HOST_CSV"

start_host_sampler() {
  local phase=$1
  ( while [ -f "$OUT/sampler.run" ]; do
      sample=$(ssh "$SSH_H2" "bash /tmp/perf-host-sample.sh" 2>/dev/null)
      if [ -n "$sample" ]; then
        set -- $sample
        ts=$(python3 -c 'import time;print(int(time.time()*1000))')
        printf "%s\t%s\t%s\t%s\t%s\t%s\t%s\n" "$phase" "$ts" "$1" "$2" "$3" "$4" "$5" >> "$HOST_CSV"
      fi
      sleep 1
    done ) &
  echo $! > "$OUT/sampler.pid"
}
stop_host_sampler() {
  rm -f "$OUT/sampler.run"
  [ -f "$OUT/sampler.pid" ] && { p=$(cat "$OUT/sampler.pid"); kill "$p" 2>/dev/null; wait "$p" 2>/dev/null; rm -f "$OUT/sampler.pid"; }
}

PHASES_OUT="$OUT/phases.tsv"
echo -e "phase\tactive_frac\tactive_targets\tvus_total\trequests_total\trequests_ok\terrors\trps\tp50_ms\tp95_ms\tp99_ms\tmax_ms" > "$PHASES_OUT"

run_phase() {
  local name=$1
  local active_frac=$2
  log "===== $name (active_frac=$active_frac vus=$VUS dur=${PHASE_S}s) ====="
  touch "$OUT/sampler.run"
  start_host_sampler "$name"
  # Driver runs ON host with target IPs CSV
  local resp=$(ssh "$SSH_H2" "python3 /tmp/perf-driver.py '$TARGETS_CSV' '$active_frac' '$VUS' '$PHASE_S'" 2>/dev/null)
  stop_host_sampler
  log "  driver: $resp"
  echo "$resp" > "$OUT/resp_${name}.json"
  echo "$resp" | python3 -c "
import sys, json
try:
    o = json.loads(sys.stdin.read())
    row = '\t'.join(str(x) for x in ['$name', '$active_frac', o['active_targets'], o['vus_total'],
      o['requests_total'], o['requests_ok'], o['errors'], o['rps_actual'],
      o['p50_ms'], o['p95_ms'], o['p99_ms'], o['max_ms']])
    print(row)
except Exception as e:
    print(f'$name\t$active_frac\tERR\t{e}', file=sys.stderr)
" >> "$PHASES_OUT"
}

log "BASELINE host sample (10s, no load)"
touch "$OUT/sampler.run"
start_host_sampler "P0_idle"
sleep 12
stop_host_sampler

run_phase P1_10pct  0.10
run_phase P2_33pct  0.33
run_phase P3_66pct  0.66
run_phase P4_100pct 1.00

# Per-VM cgroup snapshot during a final 20 s burst at 100%
log "Per-VM cgroup CPU during 20 s probe of 100%"
TARGETS_SPACE=$(echo "${TARGETS[*]}")
ssh "$SSH_H2" 'for d in /sys/fs/cgroup/dnah.slice/dnah-vms.slice/dnah-vm-sbx_*.scope; do
  n=$(basename $d); sbx=$(echo $n | sed -E "s/dnah-vm-(sbx_[^-]+)-.*/\1/")
  u=$(awk "/^usage_usec/{print \$2}" $d/cpu.stat 2>/dev/null)
  [ -n "$u" ] && printf "%s %s\n" "$sbx" "$u"
done' > "$OUT/cgroup_t0.txt"
T0_MS=$(python3 -c 'import time;print(int(time.time()*1000))')
ssh "$SSH_H2" "python3 /tmp/perf-driver.py '$TARGETS_CSV' '1.00' '$VUS' '20'" >/dev/null
ssh "$SSH_H2" 'for d in /sys/fs/cgroup/dnah.slice/dnah-vms.slice/dnah-vm-sbx_*.scope; do
  n=$(basename $d); sbx=$(echo $n | sed -E "s/dnah-vm-(sbx_[^-]+)-.*/\1/")
  u=$(awk "/^usage_usec/{print \$2}" $d/cpu.stat 2>/dev/null)
  [ -n "$u" ] && printf "%s %s\n" "$sbx" "$u"
done' > "$OUT/cgroup_t1.txt"
T1_MS=$(python3 -c 'import time;print(int(time.time()*1000))')
DELTA=$(( (T1_MS - T0_MS) / 1000 ))

python3 - "$OUT/cgroup_t0.txt" "$OUT/cgroup_t1.txt" "$DELTA" "$TARGETS_SPACE" > "$OUT/per_vm.txt" <<'PY'
import sys
t0p, t1p, ds, sbx_list = sys.argv[1], sys.argv[2], int(sys.argv[3]), set(sys.argv[4].split())
def load(p):
    d = {}
    for line in open(p):
        ps = line.split()
        if len(ps)==2: d[ps[0]] = int(ps[1])
    return d
t0 = load(t0p); t1 = load(t1p)
print(f"{'kind':<9} {'sbx':<30} {'cpu%':>7}")
rows = []
for sbx, before in t0.items():
    after = t1.get(sbx, before)
    pct = 100.0 * (after - before) / 1_000_000 / ds
    kind = "TARGET" if sbx in sbx_list else "other"
    rows.append((kind, sbx, pct))
rows.sort(key=lambda r:(r[0] != "TARGET", -r[2]))
for k,s,p in rows[:60]:
    print(f"{k:<9} {s:<30} {p:7.1f}%")
target_pcts = [p for k,s,p in rows if k == "TARGET"]
other_pcts = [p for k,s,p in rows if k == "other"]
if target_pcts:
    print()
    print(f"TARGETS: n={len(target_pcts)} sum={sum(target_pcts):.1f}% mean={sum(target_pcts)/len(target_pcts):.1f}% min={min(target_pcts):.1f}% max={max(target_pcts):.1f}%")
    print(f"OTHERS:  n={len(other_pcts)} sum={sum(other_pcts):.1f}%")
PY

cat "$OUT/per_vm.txt"
log "Phase summary:"
column -t -s $'\t' "$PHASES_OUT"
log "host_cpu rows: $(wc -l < $HOST_CSV)"
echo "OUT=$OUT"
