#!/bin/bash
# perf-overcommit.sh — Live load test proving the "airline ticket" CPU overcommit
# and measuring what happens when too many passengers show up at once.
#
# Run from a workstation with ssh access to:
#   • daytonah-cp  (control plane — for API, opened via ssh -L tunnel)
#   • dnah-h1 + dnah-h2  (sandbox hosts — direct ssh for /proc/stat)
#
# Phases (each ~45s):
#   P0 idle:     20 sandboxes spawned, no workload. Baseline host CPU.
#   P1 burst10:  1 of 10 burners on.  Headroom check.
#   P2 burst50:  5 of 10 burners on.  Mid-load fairness.
#   P3 burst100: 10 of 10 burners on. Worst case.
#   P4 cool:     all off. Recovery.
#
# Sample every 3 s:
#   host:   /proc/stat + /proc/loadavg + /proc/meminfo (via direct ssh to host)
#   cgroup: cpu.stat usage_usec for each tracked VM
#   probe:  5× /exec on a CONTROL VM → p50/p99 ms
#   cap:    /v1/admin/hosts (advertised vs allocated CPU)
#
# Outputs to /tmp/perf-out-$$/{raw.tsv,percpu.tsv,summary.txt}

set -o pipefail
SSH_CP_TARGET=${SSH_CP_TARGET:-daytonah-cp}
SSH_H1=${SSH_H1:-dnah-h1}
SSH_H2=${SSH_H2:-dnah-h2}
API=${API:-http://127.0.0.1:13000}     # forwarded by ssh -L 13000:127.0.0.1:3000 cp

OUT_DIR=${OUT_DIR:-/tmp/perf-out-$$}
mkdir -p "$OUT_DIR"
RAW="$OUT_DIR/raw.tsv"
PERCPU="$OUT_DIR/percpu.tsv"
SUMMARY="$OUT_DIR/summary.txt"
: > "$RAW" "$PERCPU" "$SUMMARY"
echo "OUT_DIR=$OUT_DIR"

N_TOTAL=20
N_BURNERS=10
PHASE_S=${PHASE_S:-45}
SAMPLE_INTERVAL_S=${SAMPLE_INTERVAL_S:-3}

# Token from cp (via tunnel host)
TOK=$(ssh "$SSH_CP_TARGET" "sudo grep -oE '^ADMIN_TOKEN=.*' /etc/dnah.env | cut -d= -f2" 2>/dev/null)
[ -z "$TOK" ] && { echo "no admin token"; exit 2; }
H="Authorization: Bearer $TOK"
J="Content-Type: application/json"

log() { printf "[perf %s] %s\n" "$(date +%H:%M:%S)" "$*" >&2; }
ms_now() { python3 -c 'import time;print(int(time.time()*1000))'; }

# Header line into RAW
echo -e "phase\tts_ms\thost_ip\tcpu_idle_pct\tcpu_user_pct\tcpu_sys_pct\tload1\tmem_used_mb\tprobe_p50_ms\tprobe_p99_ms\tnproc\tcpu_alloc_total\tsbx_count_h" > "$RAW"

curl_api() {
  curl -fsS -H "$H" --max-time 10 "$API$1" 2>/dev/null
}
curl_api_post() {
  curl -fsS -X POST -H "$H" -H "$J" --max-time 15 -d "$2" "$API$1" 2>/dev/null
}
curl_api_delete() {
  curl -fsS -X DELETE -H "$H" --max-time 10 "$API$1" 2>/dev/null
}

# ── helpers ────────────────────────────────────────────────────────────
spawn() {
  curl_api_post "/v1/sandboxes" '{"snapshot":"dnah-base","cpu":1,"ram_mb":256,"disk_gb":2}' | jq -r '.id // empty'
}
state_of() { curl_api "/v1/sandboxes/$1" | jq -r '.state // "?"'; }
host_id_of() { curl_api "/v1/sandboxes/$1" | jq -r '.hostId // "?"'; }
exec_in() {
  curl_api_post "/v1/sandboxes/$1/exec" "{\"cmd\":$2,\"timeout_ms\":${3:-5000}}"
}
del() { curl_api_delete "/v1/sandboxes/$1" >/dev/null; }

SBX_FILE=$OUT_DIR/sbx_ids
: > "$SBX_FILE"
cleanup() {
  log "cleanup"
  while read -r s; do [ -n "$s" ] && del "$s" & done < "$SBX_FILE"
  wait
}
trap cleanup EXIT

ssh_for_host_ip() {
  case "$1" in
    51.115.144.133)   echo "$SSH_CP_TARGET" ;;
    51.159.214.43)    echo "$SSH_H2" ;;
    51.158.253.240)   echo "$SSH_H1" ;;
    *)                echo "ubuntu@$1" ;;
  esac
}

# host_sample — single line: cpu_u cpu_n cpu_s cpu_idle cpu_iowait cpu_irq cpu_softirq cpu_steal load1 mt_kb ma_kb mf_kb nproc
host_sample() {
  ssh -o ConnectTimeout=4 -o ServerAliveInterval=10 "$1" '
    read tag u n s i w q sq st _ </proc/stat
    read l1 _ </proc/loadavg
    mt=$(awk "/^MemTotal:/{print \$2;exit}" /proc/meminfo)
    ma=$(awk "/^MemAvailable:/{print \$2;exit}" /proc/meminfo)
    mf=$(awk "/^MemFree:/{print \$2;exit}" /proc/meminfo)
    nproc=$(nproc)
    echo "$u $n $s $i $w $q $sq $st $l1 $mt $ma $mf $nproc"
  ' 2>/dev/null
}

# percpu cumulative usage_usec for each tracked sandbox on host
percpu_sample() {
  local ssh_target=$1; shift
  local sbxs="$*"
  ssh -o ConnectTimeout=4 "$ssh_target" "for s in $sbxs; do
    d=\$(ls -d /sys/fs/cgroup/system.slice/dnah-vm-\$s-*.scope 2>/dev/null | head -1)
    if [ -n \"\$d\" ]; then
      u=\$(awk '/^usage_usec/{print \$2}' \$d/cpu.stat 2>/dev/null)
      printf '%s %s\n' \"\$s\" \"\${u:-NA}\"
    fi
  done" 2>/dev/null
}

probe_latency() {
  # echo "p50 p99" in ms over 5 quick true-execs
  local sbx=$1
  python3 - "$API" "$TOK" "$sbx" <<'PY' 2>/dev/null
import sys, time, urllib.request, json
api, tok, sbx = sys.argv[1:]
samples = []
for _ in range(5):
    t0 = time.time()
    try:
        req = urllib.request.Request(
            f"{api}/v1/sandboxes/{sbx}/exec",
            method="POST",
            data=json.dumps({"cmd":["true"],"timeout_ms":2000}).encode(),
            headers={"Authorization":f"Bearer {tok}","Content-Type":"application/json"},
        )
        urllib.request.urlopen(req, timeout=3).read()
    except Exception:
        pass
    samples.append(int((time.time()-t0)*1000))
samples.sort()
p50 = samples[len(samples)//2]
p99 = samples[-1]
print(f"{p50} {p99}")
PY
}

# Capacity sample — returns one line: "h2_alloc h1_alloc h2_sbx_count h1_sbx_count"
cap_sample_alloc_total() {
  curl_api "/v1/admin/hosts" | jq -r '[.[].cpu_allocated] | add'
}
cap_sample_sbx_count_for_ip() {
  curl_api "/v1/admin/hosts" | jq -r ".[] | select(.public_ip==\"$1\") | .sandbox_count"
}

# ── Pre-flight ─────────────────────────────────────────────────────────
log "Pre-flight"
HOSTS_JSON=$(curl_api "/v1/admin/hosts")
echo "$HOSTS_JSON" | jq -r '.[] | "host \(.public_ip)  cpu_total=\(.cpu_total)  cpu_alloc=\(.cpu_allocated)  ram_total=\(.ram_total_mb)  ram_alloc=\(.ram_allocated_mb)  sbx=\(.sandbox_count)"' | tee -a "$SUMMARY"
HOST_IPS=$(echo "$HOSTS_JSON" | jq -r '.[].public_ip')

# ── Spawn pack ─────────────────────────────────────────────────────────
log "Spawning $N_TOTAL sandboxes"
for i in $(seq 1 $N_TOTAL); do
  id=$(spawn)
  if [ -n "$id" ]; then echo "$id" >> "$SBX_FILE"; fi
done
GOT=$(wc -l < "$SBX_FILE" | tr -d ' ')
log "got $GOT sandbox IDs"

# Wait running
log "Waiting for sandboxes to reach 'running'"
deadline=$(( $(date +%s) + 90 ))
while [ $(date +%s) -lt $deadline ]; do
  n_running=0
  while read -r s; do
    [ "$(state_of "$s")" = "running" ] && n_running=$((n_running+1))
  done < "$SBX_FILE"
  log "  $n_running/$GOT running"
  [ "$n_running" -ge "$GOT" ] && break
  sleep 3
done

# Group by host (bash 3.2: arrays init via simple assignment, use temp file to avoid unbound)
H2_FILE=$OUT_DIR/h2_sbxs; : > "$H2_FILE"
H1_FILE=$OUT_DIR/h1_sbxs; : > "$H1_FILE"
while read -r s; do
  hid=$(host_id_of "$s")
  hip=$(echo "$HOSTS_JSON" | jq -r ".[] | select(.id==\"$hid\") | .public_ip")
  case "$hip" in
    51.159.214.43)    echo "$s" >> "$H2_FILE" ;;
    51.158.253.240)   echo "$s" >> "$H1_FILE" ;;
  esac
done < "$SBX_FILE"
n_h2=$(wc -l < "$H2_FILE" | tr -d ' ')
n_h1=$(wc -l < "$H1_FILE" | tr -d ' ')
H2_SBXS=( $(cat "$H2_FILE") )
H1_SBXS=( $(cat "$H1_FILE") )
log "distribution: h2=$n_h2  h1=$n_h1"
echo "distribution: h2=$n_h2  h1=$n_h1" >> "$SUMMARY"

# Pick heaviest host
if [ "$n_h2" -ge "$n_h1" ]; then
  HEAVY_IP=51.159.214.43
  HEAVY_SSH=$SSH_H2
  HEAVY_SBXS=( "${H2_SBXS[@]}" )
else
  HEAVY_IP=51.158.253.240
  HEAVY_SSH=$SSH_H1
  HEAVY_SBXS=( "${H1_SBXS[@]}" )
fi
CONTROL=${HEAVY_SBXS[0]}
# burners: next N_BURNERS sandboxes on heavy host (or as many as available)
B_AVAIL=$(( ${#HEAVY_SBXS[@]} - 1 ))
[ "$B_AVAIL" -lt "$N_BURNERS" ] && N_BURNERS=$B_AVAIL
BURNERS=( "${HEAVY_SBXS[@]:1:$N_BURNERS}" )
log "heavy_host=$HEAVY_IP  control=$CONTROL  burners=${#BURNERS[@]}"
echo "heavy_host=$HEAVY_IP" >> "$SUMMARY"
echo "control=$CONTROL" >> "$SUMMARY"
echo "burners=${BURNERS[*]}" >> "$SUMMARY"

# ── Workload commands ──────────────────────────────────────────────────
# Sustained 1-core CPU burn: dd from urandom through sha256sum (real CPU work,
# tiny memory bandwidth) Wrap in `nohup sh -c "..." &` so /exec returns fast.
BURN_CMD='["sh","-c","nohup sh -c \"while :; do dd if=/dev/urandom bs=1M count=10 2>/dev/null | sha256sum >/dev/null; done\" >/dev/null 2>&1 & echo started"]'
STOP_CMD='["sh","-c","pkill -f dd 2>/dev/null; pkill -9 -f sha256sum 2>/dev/null; echo stopped"]'

# Per-host prev counters (parallel arrays, indexed by HOST_IPS position).
# bash 3.2 has no associative arrays — keep this simple.
PREV_DIR=$OUT_DIR/prev
mkdir -p "$PREV_DIR"
prev_get() {
  # $1=ip $2=field   echoes saved value or 0
  local f=$PREV_DIR/${1//./_}.$2
  [ -f "$f" ] && cat "$f" || echo 0
}
prev_set() {
  local f=$PREV_DIR/${1//./_}.$2
  echo "$3" > "$f"
}

sampler_tick() {
  local phase=$1
  local ms=$(ms_now)
  local cap_alloc=$(cap_sample_alloc_total)
  local probe_out=$(probe_latency "$CONTROL")
  local p50=$(echo "$probe_out" | awk '{print $1}')
  local p99=$(echo "$probe_out" | awk '{print $2}')

  for ip in $HOST_IPS; do
    local ssh_t=$(ssh_for_host_ip "$ip")
    local sample=$(host_sample "$ssh_t")
    [ -z "$sample" ] && continue
    set -- $sample
    local u=$1 n=$2 s=$3 ide=$4 w=$5 q=$6 sq=$7 st=$8 l1=$9 mt=${10} ma=${11} mf=${12} nproc=${13}
    local total=$((u + n + s + ide + w + q + sq + st))
    local pt=$(prev_get "$ip" total)
    local pi=$(prev_get "$ip" idle)
    local pu=$(prev_get "$ip" user)
    local ps=$(prev_get "$ip" sys)
    local dt=$((total - pt))
    local cpu_idle=0 cpu_user=0 cpu_sys=0
    if [ "$dt" -gt 0 ]; then
      cpu_idle=$(awk -v i=$((ide-pi)) -v t=$dt 'BEGIN{printf "%.1f",100*i/t}')
      cpu_user=$(awk -v a=$((u-pu))  -v t=$dt 'BEGIN{printf "%.1f",100*a/t}')
      cpu_sys=$(awk -v a=$((s-ps))   -v t=$dt 'BEGIN{printf "%.1f",100*a/t}')
    fi
    prev_set "$ip" total "$total"
    prev_set "$ip" idle  "$ide"
    prev_set "$ip" user  "$u"
    prev_set "$ip" sys   "$s"
    local mem_used_mb=$(( (mt - ma) / 1024 ))
    local sbx_count=$(cap_sample_sbx_count_for_ip "$ip")
    printf "%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n" \
      "$phase" "$ms" "$ip" "$cpu_idle" "$cpu_user" "$cpu_sys" \
      "$l1" "$mem_used_mb" "$p50" "$p99" "$nproc" "$cap_alloc" "$sbx_count" >> "$RAW"
  done
}

# burn_n / stop_all
burn_n() {
  local n=$1
  log "burner count → $n (turning on first $n; stopping rest)"
  for i in $(seq 0 $((n-1))); do
    [ $i -lt ${#BURNERS[@]} ] && exec_in "${BURNERS[$i]}" "$BURN_CMD" 2000 >/dev/null &
  done
  for i in $(seq $n $((${#BURNERS[@]}-1))); do
    exec_in "${BURNERS[$i]}" "$STOP_CMD" 2000 >/dev/null &
  done
  wait
}
stop_all() {
  log "stopping all burners"
  for s in "${BURNERS[@]}"; do exec_in "$s" "$STOP_CMD" 2000 >/dev/null & done
  wait
}

run_phase() {
  local name=$1
  local secs=$2
  log "===== PHASE $name  (${secs}s) ====="
  local end=$(( $(date +%s) + secs ))
  while [ $(date +%s) -lt $end ]; do
    sampler_tick "$name"
    sleep "$SAMPLE_INTERVAL_S"
  done
}

# ── Run ────────────────────────────────────────────────────────────────
log "warming sampler counters"
sampler_tick warmup
sleep 2

burn_n 0  # ensure none running
run_phase P0_idle 30

burn_n 1
run_phase P1_burst10 $PHASE_S

burn_n 5
run_phase P2_burst50 $PHASE_S

burn_n 10
run_phase P3_burst100 $PHASE_S

# Sample per-VM cgroup CPU at peak (the cumulative usage)
log "per-VM cgroup CPU at peak"
percpu_sample "$HEAVY_SSH" "${HEAVY_SBXS[@]}" > "$PERCPU"
log "wrote $(wc -l < "$PERCPU") per-VM rows to $PERCPU"

stop_all
run_phase P4_cool 30

log "DONE. raw=$RAW  percpu=$PERCPU  summary=$SUMMARY"
echo "BURNERS: ${BURNERS[*]}" >> "$SUMMARY"
echo "CONTROL: $CONTROL" >> "$SUMMARY"
echo "HEAVY_HOST_IP: $HEAVY_IP" >> "$SUMMARY"
