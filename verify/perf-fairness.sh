#!/bin/bash
# perf-fairness.sh — focused per-VM cgroup CPU measurement.
# Spawn 8 sandboxes on the heaviest host; 4 burn, 4 stay idle. Read each VM's
# cgroup cpu.stat usage_usec before and after 30s. Compute CPU% per VM.
set -o pipefail
API=${API:-http://127.0.0.1:13000}
TOK=$(ssh daytonah-cp "sudo grep -oE '^ADMIN_TOKEN=.*' /etc/dnah.env | cut -d= -f2")
H="Authorization: Bearer $TOK"
J="Content-Type: application/json"
SSH_H2=dnah-h2

log() { printf "[fair %s] %s\n" "$(date +%H:%M:%S)" "$*" >&2; }
spawn() {
  curl -fsS -X POST "$API/v1/sandboxes" -H "$H" -H "$J" \
    -d '{"snapshot":"dnah-base","cpu":1,"ram_mb":256,"disk_gb":2}' 2>/dev/null | jq -r '.id // empty'
}
state_of() { curl -fsS -H "$H" "$API/v1/sandboxes/$1" 2>/dev/null | jq -r '.state // "?"'; }
host_id_of() { curl -fsS -H "$H" "$API/v1/sandboxes/$1" 2>/dev/null | jq -r '.hostId // "?"'; }
exec_in() {
  curl -fsS -X POST "$API/v1/sandboxes/$1/exec" -H "$H" -H "$J" \
    -d "{\"cmd\":$2,\"timeout_ms\":${3:-5000}}" 2>/dev/null
}
del() { curl -fsS -X DELETE "$API/v1/sandboxes/$1" -H "$H" -o /dev/null 2>/dev/null; }

H2_ID=host_01KRH0E7EYE0D87VM5GG79556K

OUT=/tmp/perf-fair-$$
mkdir -p "$OUT"
SBX_FILE=$OUT/sbx
: > "$SBX_FILE"
cleanup() { while read -r s; do [ -n "$s" ] && del "$s" & done < "$SBX_FILE"; wait; }
trap cleanup EXIT

# spawn N=10, keep ones on h2 only
TARGET=10
log "Spawning $TARGET probe sandboxes"
for i in $(seq 1 $TARGET); do
  id=$(spawn)
  [ -n "$id" ] && echo "$id" >> "$SBX_FILE"
done
log "got $(wc -l < $SBX_FILE) ids"

deadline=$(( $(date +%s) + 90 ))
while [ $(date +%s) -lt $deadline ]; do
  ok=1
  while read -r s; do
    [ "$(state_of "$s")" = running ] || { ok=0; break; }
  done < "$SBX_FILE"
  [ $ok = 1 ] && break
  sleep 3
done
log "all running"

# Keep only those landed on h2
H2_FILE=$OUT/h2_only; : > "$H2_FILE"
while read -r s; do
  [ "$(host_id_of "$s")" = "$H2_ID" ] && echo "$s" >> "$H2_FILE"
done < "$SBX_FILE"
n_h2=$(wc -l < "$H2_FILE" | tr -d ' ')
log "h2-only count: $n_h2"

# Pick first 4 as burners, next 4 as idles
H2_IDS=( $(cat "$H2_FILE") )
[ ${#H2_IDS[@]} -lt 8 ] && { log "need at least 8 on h2, got ${#H2_IDS[@]}"; exit 1; }
BURNERS=( "${H2_IDS[@]:0:4}" )
IDLES=( "${H2_IDS[@]:4:4}" )
log "burners: ${BURNERS[*]}"
log "idles:   ${IDLES[*]}"

BURN_CMD='["sh","-c","nohup sh -c \"while :; do dd if=/dev/urandom bs=1M count=10 2>/dev/null | sha256sum >/dev/null; done\" >/dev/null 2>&1 & echo started"]'

# Take T0 cgroup snapshot
snap_cgroup() {
  ssh "$SSH_H2" 'for d in /sys/fs/cgroup/dnah.slice/dnah-vms.slice/dnah-vm-*.scope; do
    name=$(basename "$d")
    sbx=$(echo "$name" | sed -E "s/dnah-vm-(sbx_[^-]+)-.*/\1/")
    u=$(awk "/^usage_usec/{print \$2}" "$d/cpu.stat" 2>/dev/null)
    [ -n "$u" ] && printf "%s %s\n" "$sbx" "$u"
  done'
}

log "T0 cgroup snapshot"
snap_cgroup > "$OUT/cgroup_t0.txt"
T0_MS=$(python3 -c 'import time;print(int(time.time()*1000))')

# Kick off burners
log "Turning on 4 burners"
for s in "${BURNERS[@]}"; do exec_in "$s" "$BURN_CMD" 2000 >/dev/null & done
wait

# Wait + sample
sleep 30

log "T1 cgroup snapshot"
snap_cgroup > "$OUT/cgroup_t1.txt"
T1_MS=$(python3 -c 'import time;print(int(time.time()*1000))')
DELTA_S=$(( (T1_MS - T0_MS) / 1000 ))

# Compute per-VM CPU%
log "Computing per-VM CPU% over $DELTA_S s"
python3 - "$OUT/cgroup_t0.txt" "$OUT/cgroup_t1.txt" "$DELTA_S" "${BURNERS[*]}" "${IDLES[*]}" <<'PY' > "$OUT/cpu_per_vm.txt"
import sys
t0_p, t1_p, ds, b_str, i_str = sys.argv[1], sys.argv[2], int(sys.argv[3]), sys.argv[4], sys.argv[5]
burners = set(b_str.split())
idles   = set(i_str.split())
t0 = {}
for line in open(t0_p):
    parts = line.split()
    if len(parts) == 2:
        t0[parts[0]] = int(parts[1])
t1 = {}
for line in open(t1_p):
    parts = line.split()
    if len(parts) == 2:
        t1[parts[0]] = int(parts[1])

print(f"{'kind':<8} {'sbx':<30} {'cpu_pct':>8}  (single-core = 100%)")
def kind(s):
    if s in burners: return "BURN"
    if s in idles:   return "IDLE"
    return "other"
rows = []
for s, before in t0.items():
    after = t1.get(s, before)
    used_us = after - before          # microseconds CPU consumed by VM cgroup
    pct = 100.0 * used_us / 1_000_000 / ds
    rows.append((s, kind(s), pct))
# print burners first, then idles, then others
order = {"BURN":0, "IDLE":1, "other":2}
rows.sort(key=lambda r:(order[r[1]], r[0]))
for s, k, pct in rows:
    print(f"{k:<8} {s:<30} {pct:>7.1f}%")

# Aggregates
b_pcts = [pct for s,k,pct in rows if k=="BURN"]
i_pcts = [pct for s,k,pct in rows if k=="IDLE"]
o_pcts = [pct for s,k,pct in rows if k=="other"]
print()
print(f"summary: n_burn={len(b_pcts)} avg={sum(b_pcts)/max(1,len(b_pcts)):.1f}% sum={sum(b_pcts):.1f}%")
print(f"         n_idle={len(i_pcts)} avg={sum(i_pcts)/max(1,len(i_pcts)):.2f}% sum={sum(i_pcts):.1f}%")
print(f"         n_other={len(o_pcts)} sum={sum(o_pcts):.1f}%")
PY

cat "$OUT/cpu_per_vm.txt"
echo "---"
echo "outputs at $OUT"
