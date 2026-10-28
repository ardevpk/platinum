#!/usr/bin/env bash
# lane-env.sh — runs ON the bench CP (bench-candidate.sh pipes it over ssh).
#
# Prints the load lane's performance-relevant environment, one sorted line per fact, so two
# runs can be compared honestly: a baseline is only a baseline for the lane it was measured on.
# The reference's copy lives in /etc/giga/pr-benchmark-lane-env.ref (set-reference.sh), and
# benchmark mode refuses to label when the lane now differs from it.
#
# Facts, not code versions: the candidate's own commit is what is being measured, so agent and
# CP versions are left out. Secrets are never read: host.env is filtered to a fixed key list.
# The installed package set is hashed: on 2026-10-28 unattended-upgrades replaced systemd on both
# hosts mid-cohort and its re-exec failed a VM launch, so lane hosts run with the apt timers off.
set -euo pipefail
LANE_CP=78.232.61.154
SSHO=(-o BatchMode=yes -o ConnectTimeout=20 -o ServerAliveInterval=15)
lanecp() { ssh -i /root/.ssh/lane_cp_ed25519 "${SSHO[@]}" root@$LANE_CP "$@"; }
host() { local ip=$1; shift; ssh -i /root/.ssh/lane_hosts_ed25519 "${SSHO[@]}" ubuntu@"$ip" "$@"; }
q() { lanecp 'bash /root/lane-roll-q.sh' <<<"$1"; }

read -r -d '' HOST_PROBE <<'HOST' || true
echo "kernel=$(uname -r)"
echo "nproc=$(nproc)"
echo "governor=$(cat /sys/devices/system/cpu/cpu0/cpufreq/scaling_governor 2>/dev/null || echo none)"
echo "cmdline=$(tr ' ' '\n' </proc/cmdline | grep -vE '^(BOOT_IMAGE|root)=' | sort | tr '\n' ' ')"
for s in /sys/block/nvme*n1/queue/scheduler; do
  d=${s#/sys/block/}; echo "sched ${d%%/*}=$(grep -o '\[[^]]*\]' "$s")"
done
echo "cake=$(tc qdisc show 2>/dev/null | grep -o 'cake [0-9a-f:]* .*bandwidth [0-9a-zA-Z]*' | sed 's/ parent [^ ]*//' | sort | tr '\n' ';')"
sudo grep -E '^(PT_PUBLIC_EGRESS_MBIT|PT_GUEST_KVER|PT_GUEST_KMOD|PT_CAS_COMPRESS|PT_TEMPLATE_COMPACTION|PT_TEMPLATE_PREGROW|PT_TEMPLATE_JOURNAL_ONCE)=' /etc/platinum/host.env | sort | sed 's/^/env /'
echo "apt_timers=$(systemctl is-enabled apt-daily.timer 2>&1)/$(systemctl is-enabled apt-daily-upgrade.timer 2>&1)"
echo "systemd=$(dpkg-query -W -f='${Version}' systemd)"
echo "packages=$(dpkg-query -W -f='${Package} ${Version}\n' | sort | sha256sum | cut -c1-16)"
HOST

{
  lanecp 'echo "cp nproc=$(nproc) mem_gib=$(awk "/MemTotal/ {printf \"%d\", \$2/1048576}" /proc/meminfo)"'
  q "select public_ip, state, guest_kernel, cpu_total, ram_total_mb, coalesce(pool, '') from hosts order by public_ip;" \
    | sed 's/^/db host /'
  q "select name, guest_kernel, coalesce(region, '') from templates
      where name in ('pt-base', 'kortix-twin') and state = 'ready' order by name, guest_kernel;" | sed 's/^/db template /'
  q "select key, value::text from app_config
      where key like 'placement.%' or key like 'overcommit.%' or key like 'limits.%' order by key;" | sed 's/^/db app_config /'
  for ip in $(q "select public_ip from hosts where public_ip is not null order by 1;"); do
    out=$(printf '%s\n' "$HOST_PROBE" | host "$ip" 'bash -s' 2>/dev/null) || out="unreachable"
    printf '%s\n' "$out" | sed "s/^/host $ip /"
  done
} | LC_ALL=C sort
