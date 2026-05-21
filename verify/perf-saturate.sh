#!/bin/bash
# perf-saturate.sh — push h2 until cpu_used_pct crosses DNAH_HOST_CPU_REFUSE_PCT
# and verify the scheduler refuses new placements.
#
# 1. Spawn 20 dnah-base on h2, each running the Python real-app from
#    perf-realapp.sh.
# 2. Launch 20 parallel hey processes on h2 (c=50 per target = 1000 concurrent).
# 3. While the storm is running, try to cold-spawn one more sandbox every 2 s.
#    Record whether it succeeded or got "no capacity".
# 4. Sample host CPU% every 1 s. Report the timeline.
#
# Expected: host CPU climbs past 85%, scheduler starts refusing, climbs back
# down once load stops, scheduler resumes accepting.

set -o pipefail
API=${API:-http://127.0.0.1:13000}
TOK=$(ssh daytonah-cp "sudo grep -oE '^ADMIN_TOKEN=.*' /etc/dnah.env | cut -d= -f2")
H="Authorization: Bearer $TOK"
J="Content-Type: application/json"
SSH_H2=dnah-h2
H2_ID=host_01KRH0E7EYE0D87VM5GG79556K

N=${N:-20}
HEY_C=${HEY_C:-50}
RUN_S=${RUN_S:-90}

OUT=/tmp/perf-sat-$$
mkdir -p "$OUT"
echo "OUT=$OUT"

log() { printf "[sat %s] %s\n" "$(date +%H:%M:%S)" "$*" >&2; }
api_get()  { curl -fsS --max-time 8 -H "$H" "$API$1" 2>/dev/null; }
api_post() { curl -fsS --max-time 15 -X POST -H "$H" -H "$J" -d "$2" "$API$1" 2>/dev/null; }
api_put_file() { curl -fsS --max-time 30 -X PUT -H "$H" --data-binary @"$2" "$API/v1/sandboxes/$1/files?path=$3" 2>/dev/null; }
spawn() { api_post /v1/sandboxes '{"snapshot":"dnah-base","cpu":1,"ram_mb":256,"disk_gb":2}' | jq -r '.id // empty'; }
spawn_cold() { api_post /v1/sandboxes '{"snapshot":"dnah-base","cpu":1,"ram_mb":256,"disk_gb":3}'; }
state_of() { api_get "/v1/sandboxes/$1" | jq -r '.state // "?"'; }
host_id_of(){ api_get "/v1/sandboxes/$1" | jq -r '.hostId // empty'; }
ip_of()    { api_get "/v1/sandboxes/$1" | jq -r '.internalIp // empty'; }
exec_in()  { api_post "/v1/sandboxes/$1/exec" "{\"cmd\":$2,\"timeout_ms\":${3:-5000}}"; }

SBX_FILE=$OUT/sbx; : > "$SBX_FILE"
cleanup() {
  log "cleanup"
  while read -r s; do [ -n "$s" ] && curl -fsS -X DELETE -H "$H" "$API/v1/sandboxes/$s" -o /dev/null & done < "$SBX_FILE"
  wait
}
trap cleanup EXIT

# Re-use the realapp.sh app
APP=$(cat <<'PY'
#!/usr/bin/env python3
import http.server, socketserver, hashlib, json, os, time
PORT=int(os.environ.get("APP_PORT","8000"))
WORK=int(os.environ.get("APP_WORK_ITERS","2000"))  # heavier — pushes ~50ms/req
PAYLOAD=int(os.environ.get("APP_PAYLOAD_BYTES","51200"))
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self,*a,**k): pass
    def do_GET(self):
        if self.path=="/healthz":
            self.send_response(200); self.send_header("Content-Length","2"); self.end_headers(); self.wfile.write(b"ok"); return
        t0=time.time()
        d=os.urandom(PAYLOAD); h=hashlib.sha256(d).hexdigest()
        for _ in range(WORK): h=hashlib.sha256(h.encode()).hexdigest()
        b=json.dumps({"h":h,"ms":int((time.time()-t0)*1000)}).encode()
        self.send_response(200); self.send_header("Content-Length",str(len(b))); self.end_headers(); self.wfile.write(b)
class S(socketserver.ThreadingMixIn,http.server.HTTPServer): daemon_threads=True
print(f"listen :{PORT}",flush=True); S(("0.0.0.0",PORT),H).serve_forever()
PY
)
echo "$APP" > "$OUT/app.py"

# Spawn N on h2
log "Spawning $N targets on h2"
attempts=0; got=0
TARGETS=()
while [ "$got" -lt "$N" ] && [ "$attempts" -lt 60 ]; do
  id=$(spawn); attempts=$((attempts+1))
  [ -z "$id" ] && continue
  for _ in 1 2 3 4 5 6 7 8; do hid=$(host_id_of "$id"); [ -n "$hid" ] && [ "$hid" != "null" ] && break; sleep 0.5; done
  if [ "$hid" = "$H2_ID" ]; then
    echo "$id" >> "$SBX_FILE"
    TARGETS=( "${TARGETS[@]}" "$id" )
    got=$((got+1))
  else
    curl -fsS -X DELETE -H "$H" "$API/v1/sandboxes/$id" -o /dev/null &
  fi
done
log "  got $got on h2"

# Wait running
deadline=$(( $(date +%s) + 90 ))
while [ $(date +%s) -lt $deadline ]; do
  nr=0
  while read -r s; do [ "$(state_of "$s")" = "running" ] || nr=$((nr+1)); done < "$SBX_FILE"
  [ $nr -eq 0 ] && break
  log "  $nr not running"
  sleep 3
done

# Get IPs
log "Gather IPs"
IPS=()
for t in "${TARGETS[@]}"; do ip=$(ip_of "$t"); [ -n "$ip" ] && IPS=( "${IPS[@]}" "$ip" ); done
log "  $((${#IPS[@]})) IPs"
IPS_CSV=$(IFS=,; echo "${IPS[*]}")

# Upload + start app in each
log "Upload + start app (heavy: WORK=2000 → ~50ms/req)"
for t in "${TARGETS[@]}"; do api_put_file "$t" "$OUT/app.py" "/tmp/app.py" >/dev/null & done; wait
START='["sh","-c","nohup python3 /tmp/app.py >/tmp/app.log 2>&1 & sleep 1; echo started"]'
for t in "${TARGETS[@]}"; do exec_in "$t" "$START" 6000 >/dev/null & done; wait
sleep 3

# Health-check from h2
log "Health-check via h2"
HEALTHY=$(ssh "$SSH_H2" "for ip in $(echo $IPS_CSV | tr ',' ' '); do
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    if curl -fsS --max-time 1 http://\$ip:8000/healthz >/dev/null 2>&1; then echo \"\$ip\"; break; fi
    sleep 0.5
  done
done" 2>/dev/null)
N_HEALTHY=$(echo "$HEALTHY" | wc -l | tr -d ' ')
HEALTHY_CSV=$(echo "$HEALTHY" | tr '\n' ',' | sed 's/,$//')
log "  $N_HEALTHY healthy"

# ─── Run storm ───────────────────────────────────────────────────────
log "Launching $N_HEALTHY parallel hey processes (c=$HEY_C, duration=${RUN_S}s)"
STORM_CMD="for ip in $(echo $HEALTHY_CSV | tr ',' ' '); do ~/go/bin/hey -c $HEY_C -z ${RUN_S}s -t 30 http://\$ip:8000/ >/tmp/hey-\$ip.log 2>&1 & done; wait"
ssh "$SSH_H2" "$STORM_CMD" &
STORM_PID=$!

# ─── While storm runs: sample CPU + try spawns ────────────────────────
log "Sampling host CPU + probing scheduler every 2 s"
echo -e "t_s\tcpu_pct\tspawn_id\tspawn_via\tspawn_err" > "$OUT/timeline.tsv"
T0=$(date +%s)
while kill -0 $STORM_PID 2>/dev/null; do
  TS=$(( $(date +%s) - T0 ))
  CPU=$(api_get /v1/admin/hosts | jq -r ".[] | select(.public_ip==\"51.159.214.43\") | .metadata.cpu_used_pct // -1")
  R=$(spawn_cold)
  ID=$(echo "$R" | jq -r '.id // empty')
  VIA=$(echo "$R" | jq -r '.via // empty')
  ERR=$(echo "$R" | jq -r '.error // empty')
  echo -e "$TS\t$CPU\t$ID\t$VIA\t$ERR" >> "$OUT/timeline.tsv"
  log "t=${TS}s cpu=${CPU}% spawn=$([ -n "$ID" ] && echo ok || echo "REFUSED($ERR)")"
  [ -n "$ID" ] && curl -fsS -X DELETE -H "$H" "$API/v1/sandboxes/$ID" -o /dev/null &
  sleep 2
done
wait

log "Storm done. Final timeline:"
column -t -s $'\t' "$OUT/timeline.tsv"
log "Per-target hey results (sample):"
ssh "$SSH_H2" "for ip in \$(echo $HEALTHY_CSV | tr ',' ' ' | tr ' ' '\n' | head -3); do
  echo === \$ip ===
  grep -E 'Requests/sec|95%|99%|Total:|Status code|Error' /tmp/hey-\$ip.log 2>/dev/null | head -15
done"
log "OUT=$OUT"
