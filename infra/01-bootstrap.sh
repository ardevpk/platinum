#!/usr/bin/env bash
# Platinum — host bootstrap. Idempotent, safe to re-run.
# Targets Ubuntu 24.04 LTS on AMD EPYC bare metal.

set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "Run as root (sudo)"; exit 1; }

log()  { printf "\n\033[36m▶ %s\033[0m\n" "$*"; }
ok()   { printf "\033[32m✓ %s\033[0m\n" "$*"; }
warn() { printf "\033[33m⚠ %s\033[0m\n" "$*"; }

log "1/10 apt update + install base packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
# Role split: sandbox hosts don't need Postgres (only the control plane
# does). Skip the DB packages + setup when PT_HOST_ROLE=sandbox. Default
# stays "all" so existing operators don't get a behaviour change.
HOST_ROLE="${PT_HOST_ROLE:-all}"
case "$HOST_ROLE" in
  sandbox|cp|all) ;;
  *) echo "PT_HOST_ROLE must be one of sandbox|cp|all (got: $HOST_ROLE)"; exit 1 ;;
esac
PG_PKGS="postgresql-16 postgresql-contrib"
if [ "$HOST_ROLE" = "sandbox" ]; then
  PG_PKGS=""
  log "PT_HOST_ROLE=sandbox — skipping Postgres install + setup"
fi

# Core packages (load-bearing — install must succeed).
# zstd is non-obvious but mandatory: template-from-docker.sh uses it to
# decompress the host's `.ko.zst` kernel modules into plain `.ko` before
# baking them into the guest rootfs. Without it the guest ships compressed
# modules, dnah-init's `insmod` of vsock.ko fails silently, invm-agent
# never binds AF_VSOCK, and the host-agent times out with "in-VM agent
# didn't respond within 15s" on every first spawn. kmod gives us
# modprobe + depmod for the same path; e2fsprogs ships debugfs which
# host-agent uses to inject /etc/dnah-env into the overlay rootfs.
apt-get install -y -q \
  qemu-utils xfsprogs nftables wireguard \
  build-essential pkg-config git curl wget jq htop tmux unzip ca-certificates \
  prometheus-node-exporter chrony \
  python3 python3-pip python3-venv \
  cgroup-tools \
  clang llvm libbpf-dev linux-tools-common \
  podman buildah skopeo debootstrap \
  golang-go rustc cargo \
  zstd kmod e2fsprogs \
  $PG_PKGS \
  bridge-utils iproute2 iputils-ping
ok "core packages installed (role=$HOST_ROLE)"

# Kernel-version-specific packages (linux-headers / linux-tools). On stock
# Ubuntu metal these resolve cleanly; on custom or non-Ubuntu kernels
# (e.g. OrbStack, third-party rescue images) they aren't in apt and the
# install fails. They're only used by eBPF debugging tools and perf —
# treat as best-effort.
KREL=$(uname -r)
if apt-get install -y -q "linux-headers-$KREL" "linux-tools-$KREL" 2>/dev/null; then
  ok "kernel headers + tools for $KREL installed"
else
  warn "linux-headers/linux-tools for $KREL not in apt — skipping (perf/bpf debug tools won't be available)"
fi

log "2/10 KSPP-recommended sysctls"
cat > /etc/sysctl.d/99-platinum-kspp.conf << 'EOF'
# Kernel Self-Protection Project recommended settings
kernel.kptr_restrict = 2
kernel.dmesg_restrict = 1
kernel.printk = 3 3 3 3
kernel.unprivileged_bpf_disabled = 1
net.core.bpf_jit_harden = 2
kernel.kexec_load_disabled = 1
kernel.sysrq = 0
kernel.unprivileged_userns_clone = 1
kernel.perf_event_paranoid = 3
kernel.yama.ptrace_scope = 2
vm.unprivileged_userfaultfd = 1
vm.mmap_min_addr = 65536
fs.protected_fifos = 2
fs.protected_regular = 2
fs.protected_symlinks = 1
fs.protected_hardlinks = 1
fs.suid_dumpable = 0
net.ipv4.conf.all.send_redirects = 0
net.ipv4.conf.default.send_redirects = 0
net.ipv4.conf.all.accept_redirects = 0
net.ipv4.conf.default.accept_redirects = 0
net.ipv4.conf.all.accept_source_route = 0
net.ipv4.conf.default.accept_source_route = 0
net.ipv4.conf.all.rp_filter = 1
net.ipv4.conf.default.rp_filter = 1
net.ipv6.conf.all.accept_redirects = 0
net.ipv6.conf.default.accept_redirects = 0
net.ipv4.tcp_syncookies = 1
net.ipv4.icmp_echo_ignore_broadcasts = 1
net.ipv4.icmp_ignore_bogus_error_responses = 1
net.ipv4.ip_forward = 1
net.ipv6.conf.all.forwarding = 1
fs.inotify.max_user_watches = 524288
fs.inotify.max_user_instances = 8192
EOF
sysctl --system >/dev/null 2>&1 || true
ok "sysctls applied"

log "3/10 hugepages reserve (8 GB worth of 2 MB pages)"
echo "vm.nr_hugepages = 4096" > /etc/sysctl.d/99-platinum-hugepages.conf
# The /etc/sysctl.d entry is what matters at boot. The live `sysctl -p` only
# applies the new value to the running kernel — that fails in unprivileged
# / containerised environments because /proc/sys/vm/nr_hugepages isn't
# exposed. On real bare metal the file always exists and this succeeds.
if [ -e /proc/sys/vm/nr_hugepages ]; then
  sysctl -p /etc/sysctl.d/99-platinum-hugepages.conf >/dev/null
  ok "hugepages reserved (will fully apply on reboot)"
else
  warn "/proc/sys/vm/nr_hugepages absent (containerised env?) — sysctl.d entry written for next boot"
fi

log "4/10 GRUB cmdline (SMT off, IOMMU on, lockdown, mitigations)"
mkdir -p /etc/default/grub.d
cat > /etc/default/grub.d/platinum.cfg << 'EOF'
GRUB_CMDLINE_LINUX_DEFAULT="$GRUB_CMDLINE_LINUX_DEFAULT \
  nosmt \
  amd_iommu=on iommu=pt \
  lockdown=integrity \
  systemd.unified_cgroup_hierarchy=1 \
  spec_store_bypass_disable=on \
  spectre_v2=on pti=on \
  l1tf=full,force \
  mds=full,nosmt \
  tsx=off \
  tsx_async_abort=full,nosmt \
  retbleed=auto,nosmt \
  audit=1"
EOF
update-grub >/dev/null 2>&1
ok "GRUB updated (will apply on reboot)"

log "5/10 ulimits"
cat > /etc/security/limits.d/99-daytonah.conf << 'EOF'
daytonah  soft  nofile  1048576
daytonah  hard  nofile  1048576
daytonah  soft  nproc   1048576
daytonah  hard  nproc   1048576
*         soft  memlock unlimited
*         hard  memlock unlimited
EOF
ok "ulimits set"

log "6/10 daytonah system user"
id daytonah >/dev/null 2>&1 || useradd --system --shell /bin/bash --home /var/platinum --create-home daytonah
usermod -a -G kvm daytonah || true
ok "user 'daytonah' present (in kvm group)"

log "7/10 Data dir at /var/platinum/data (XFS-loop with reflink=1 inside the RAID1 root)"
# Scaleway defaults use both NVMes in software RAID1 — we can't claim a raw disk.
# Workaround: create a sparse XFS file with reflink=1 and loop-mount it.
# Lose: tiny perf vs raw block. Keep: reflink semantics for fast template clones.
DATA_IMG="/var/platinum/data.xfs"
# 1 TiB default — a busy host churns 25-50 GB/day in failed-start rootfs copies
# plus per-sandbox snapshots before the reaper catches up. 300 GB filled in
# under a day under stress and bricked every spawn with ENOSPC.
DATA_SIZE_GB="${DATA_DISK_SIZE_GB:-1024}"
if ! mountpoint -q /var/platinum/data; then
  if [ ! -f "$DATA_IMG" ]; then
    mkdir -p /var/platinum
    truncate -s "${DATA_SIZE_GB}G" "$DATA_IMG"
    mkfs.xfs -m reflink=1 -f "$DATA_IMG" >/dev/null
    ok "Created ${DATA_SIZE_GB} GB XFS image with reflink=1"
  fi
  mkdir -p /var/platinum/data
  grep -q "$DATA_IMG /var/platinum/data " /etc/fstab || \
    echo "$DATA_IMG /var/platinum/data xfs loop,defaults,noatime,nodiratime 0 0" >> /etc/fstab
  mount /var/platinum/data || mount -o loop "$DATA_IMG" /var/platinum/data
  ok "/var/platinum/data mounted (XFS reflink=1)"
fi

# Auto-grow an existing image up to DATA_SIZE_GB. Lets us bump the default and
# have re-runs upgrade existing hosts without manual ops. XFS supports online
# grow; we extend the backing file → refresh the loop device → xfs_growfs.
if mountpoint -q /var/platinum/data; then
  cur_bytes=$(stat -c %s "$DATA_IMG" 2>/dev/null || echo 0)
  want_bytes=$(( DATA_SIZE_GB * 1024 * 1024 * 1024 ))
  if [ "$cur_bytes" -lt "$want_bytes" ]; then
    log "Growing $DATA_IMG: $((cur_bytes / 1024 / 1024 / 1024))G → ${DATA_SIZE_GB}G (online)"
    truncate -s "${DATA_SIZE_GB}G" "$DATA_IMG"
    loop_dev=$(losetup -j "$DATA_IMG" | head -1 | cut -d: -f1)
    if [ -n "$loop_dev" ]; then
      losetup -c "$loop_dev"
      xfs_growfs /var/platinum/data >/dev/null
      ok "XFS grown to ${DATA_SIZE_GB}G on $loop_dev"
    else
      warn "could not find loop device for $DATA_IMG — re-mount may be needed"
    fi
  fi
fi
mkdir -p /var/platinum/data/{cas-chunks,vms,templates,snapshots,volumes,logs,wireguard,builds}
chown -R daytonah:daytonah /var/platinum

log "8/10 disable services we don't need"
systemctl mask snapd.service snapd.socket snapd.seeded.service 2>/dev/null || true
systemctl enable --now chrony >/dev/null 2>&1 || true
ok "snapd masked; chrony enabled"

log "9/10 nftables base (placeholder — CubeVS BPF takes over later)"
cat > /etc/nftables.conf << 'EOF'
#!/usr/sbin/nft -f
table inet platinum_filter {
    chain input {
        type filter hook input priority 0;
        ct state {established, related} accept
        iifname "lo" accept
        ip protocol icmp accept
        ip6 nexthdr icmpv6 accept
        tcp dport {22, 80, 443, 3000, 8080} accept
        ct state new drop
    }
    chain forward {
        type filter hook forward priority 0;
        # CubeVS takes over per-VM forwarding — leave default policy permissive for now
        accept
    }
    chain output {
        type filter hook output priority 0; policy accept;
    }
}
EOF
systemctl enable --now nftables >/dev/null 2>&1
nft -f /etc/nftables.conf
ok "nftables base rules loaded"

if [ "$HOST_ROLE" = "sandbox" ]; then
  log "10/11 Postgres skipped (PT_HOST_ROLE=sandbox)"
else
  log "10/11 local Postgres for dev (managed Postgres can replace later)"
  # Generate a fresh DB password if /etc/platinum/postgres-password doesn't exist.
  # Lives outside /opt/platinum so re-running bootstrap doesn't rotate it.
  install -d -m 0750 -o root -g root /etc/platinum
  PG_PW_FILE=/etc/platinum/postgres-password
  if [ ! -f "$PG_PW_FILE" ]; then
    install -m 0600 -o root -g root /dev/null "$PG_PW_FILE"
    openssl rand -hex 32 > "$PG_PW_FILE"
    ok "Postgres password generated → $PG_PW_FILE"
  fi
  PG_PW=$(cat "$PG_PW_FILE")
  if ! sudo -u postgres psql -lqt | cut -d\| -f1 | grep -qw daytonah; then
    sudo -u postgres psql -c "CREATE USER daytonah_admin WITH PASSWORD '$PG_PW';"
    sudo -u postgres psql -c "CREATE DATABASE daytonah OWNER daytonah_admin;"
    sudo -u postgres psql -c "GRANT ALL PRIVILEGES ON DATABASE daytonah TO daytonah_admin;"
    ok "Postgres DB 'daytonah' created (user daytonah_admin)"
  else
    # Reset the password to the file in case it was rotated externally.
    sudo -u postgres psql -c "ALTER USER daytonah_admin WITH PASSWORD '$PG_PW';" >/dev/null
  fi
  PG_HBA=$(ls /etc/postgresql/*/main/pg_hba.conf 2>/dev/null | head -1)
  if [ -n "$PG_HBA" ] && ! grep -q "daytonah" "$PG_HBA"; then
    echo "host    daytonah  daytonah_admin  127.0.0.1/32  scram-sha-256" >> "$PG_HBA"
    systemctl reload postgresql || true
  fi
  ok "Postgres reachable on 127.0.0.1:5432"
fi

if [ "$HOST_ROLE" = "sandbox" ]; then
  log "11/11 Bun skipped (PT_HOST_ROLE=sandbox — bun only used by CP + edge-proxy)"
else
  log "11/11 install Bun (control plane + edge proxy runtime)"
  if ! command -v bun >/dev/null 2>&1; then
    curl -fsSL https://bun.sh/install | bash >/dev/null 2>&1 || {
      echo "[!] Bun install failed — install manually: https://bun.sh/install"; exit 4;
    }
    install -m 0755 ~/.bun/bin/bun /usr/local/bin/bun
    ok "Bun installed → /usr/local/bin/bun ($(/usr/local/bin/bun --version))"
  else
    ln -sf "$(command -v bun)" /usr/local/bin/bun 2>/dev/null || true
    ok "Bun already present ($(bun --version))"
  fi
fi

cat <<EOF

═══════════════════════════════════════════════════════════════════════════════
 ✅ Bootstrap complete. Reboot, then continue with the post-boot steps:

      sudo reboot

   After reboot (as root, in the repo directory):

      sudo bash infra/02-verify.sh        # confirms SMT off, lockdown, /dev/kvm
      sudo bash infra/03-network.sh       # bridge + nft NAT + systemd unit
      sudo bash infra/ch/install.sh       # cloud-hypervisor + virtiofsd

   Then write /etc/platinum/control-plane.env (template in
   infra/systemd/platinum-control-plane.service) using:

      DATABASE_URL=postgres://daytonah_admin:${PG_PW:-<see-/etc/platinum/postgres-password>}@127.0.0.1:5432/daytonah

   …then enable the services:

      sudo cp infra/systemd/*.service /etc/systemd/system/
      sudo systemctl daemon-reload
      sudo systemctl enable --now platinum-network platinum-control-plane \\
                                  platinum-host-agent platinum-edge-proxy
═══════════════════════════════════════════════════════════════════════════════
EOF
