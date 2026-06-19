#!/usr/bin/env bash
# Build a minimal ext4 rootfs for the guest VM.
# Uses Alpine for tininess (~10 MB base). Bakes in our in-VM agent.

set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "Run as root"; exit 1; }

DEST_IMG="${1:-/var/platinum/data/templates/dnah-base/rootfs.ext4}"
INVM_AGENT="${2:-/var/platinum/data/builds/invm-agent}"
SIZE_MB="${SIZE_MB:-256}"

mkdir -p "$(dirname "$DEST_IMG")"
WORK=$(mktemp -d)
trap "rm -rf $WORK" EXIT

log() { printf "\n\033[36m▶ %s\033[0m\n" "$*"; }
log "Bootstrapping minimal Alpine rootfs"

# Pull Alpine minirootfs (10 MB) and extract
ALPINE_VER="3.20.3"
curl -fsSL "https://dl-cdn.alpinelinux.org/alpine/v3.20/releases/x86_64/alpine-minirootfs-${ALPINE_VER}-x86_64.tar.gz" \
  | tar xz -C "$WORK"

# Configure essentials
cat > "$WORK/etc/resolv.conf" << 'EOF'
nameserver 1.1.1.1
nameserver 8.8.8.8
EOF
echo "aec-sandbox" > "$WORK/etc/hostname"
cat > "$WORK/etc/inittab" << 'EOF'
::sysinit:/sbin/openrc sysinit
::sysinit:/sbin/openrc boot
::wait:/sbin/openrc default
ttyS0::respawn:/sbin/getty -L 0 ttyS0 vt100
hvc0::respawn:/sbin/getty -L 0 hvc0 vt100
::ctrlaltdel:/sbin/reboot
::shutdown:/sbin/openrc shutdown
EOF
mkdir -p "$WORK/proc" "$WORK/sys" "$WORK/dev" "$WORK/var/log" "$WORK/run"

# Tiny init: mount essentials (tolerant), load modules, configure network from cmdline,
# exec in-VM agent. PID 1 must NEVER exit (kernel panics) — always exec a shell at the end.
cat > "$WORK/sbin/dnah-init" << 'EOF'
#!/bin/sh
# Slim dnah-init — boot path optimization (no vsock, no waits, single cmdline parse).
mount -t proc proc /proc 2>/dev/null
mount -t sysfs sysfs /sys 2>/dev/null
mount -t devtmpfs devtmpfs /dev 2>/dev/null
mkdir -p /tmp /run /var/log
# /tmp on tmpfs (image-agnostic): keeps the rootfs ext4 from filling when
# long-running guest services leak temp files (bun PTY mmap detritus,
# browser caches, opencode logs, etc). Size capped at 50% of RAM — plenty
# for normal usage, and tmpfs ENOSPC fails the leaking app instead of
# wedging unrelated services via rootfs 100%. nosuid+nodev hardening.
# E2B/Firecracker and most distros default to this; we make it explicit.
mount -t tmpfs -o size=50%,mode=1777,nosuid,nodev tmpfs /tmp 2>/dev/null
ip link set lo up 2>/dev/null

# virtio_net / virtio_pci are CONFIG_*=y built-in on Ubuntu's kernel — no
# need to load. The vsock stack is modules-only on Ubuntu, so we modprobe
# them in dependency order. We use modprobe (from apk add kmod) so .ko.zst
# files load correctly; busybox's insmod doesn't handle zstd compression.
modprobe vsock 2>/dev/null
modprobe vmw_vsock_virtio_transport_common 2>/dev/null
modprobe vmw_vsock_virtio_transport 2>/dev/null
# virtio-fs (mounted below) needs fuse + virtiofs. Both are modular on Ubuntu.
modprobe fuse 2>/dev/null
modprobe virtiofs 2>/dev/null

# Parse cmdline once
CMDLINE=$(cat /proc/cmdline)
PT_IP=""; PT_GW=""; PT_MASK="24"
for tok in $CMDLINE; do
  case "$tok" in
    dnah_ip=*)   PT_IP="${tok#dnah_ip=}";;
    dnah_gw=*)   PT_GW="${tok#dnah_gw=}";;
    dnah_mask=*) PT_MASK="${tok#dnah_mask=}";;
  esac
done

# Configure eth0 (try immediately; if device hasn't appeared yet, brief retry)
if [ -n "$PT_IP" ]; then
  for _ in 1 2 3 4 5; do
    if [ -e /sys/class/net/eth0 ]; then
      ip link set eth0 up
      ip addr add "${PT_IP}/${PT_MASK}" dev eth0
      [ -n "$PT_GW" ] && ip route add default via "$PT_GW"
      break
    fi
    sleep 0.02
  done
fi

# Mount any volumes (only if any present in cmdline)
case "$CMDLINE" in
  *dnah_vol*)
    for tok in $CMDLINE; do
      case "$tok" in
        dnah_vol*=*)
          spec="${tok#dnah_vol[0-9]*=}"; dev="${spec%%:*}"; mnt="${spec#*:}"
          for _ in 1 2 3 4 5 6 7 8 9 10; do [ -e "$dev" ] && break; sleep 0.05; done
          mkdir -p "$mnt"; mount -t ext4 "$dev" "$mnt" 2>/dev/null
          ;;
      esac
    done
    ;;
esac

# /dev/pts for terminal pty support (lazy — only matters when terminal opens)
mkdir -p /dev/pts
mount -t devpts -o gid=5,mode=620,ptmxmode=666 devpts /dev/pts 2>/dev/null
ln -sf /dev/pts/ptmx /dev/ptmx 2>/dev/null

# Mount the virtio-fs share from the host. Tag matches what host-agent passes
# to CH via `--fs tag=dnah-share,...`. If no --fs device is attached (older
# host-agent, or stripped-down spawn), this is a silent no-op.
mkdir -p /mnt/dnah-share
mount -t virtiofs dnah-share /mnt/dnah-share 2>/dev/null || true

# Hand off to invm-agent (it logs to its own file; no tee fork)
exec /usr/local/bin/invm-agent
EOF
chmod +x "$WORK/sbin/dnah-init"

# Bake in the in-VM agent. Abort if it's missing — building a rootfs with the
# sleep-forever stub used to ship silently and every sandbox would hang at PID 1
# with a one-line WARNING the operator never read. Build the agent first:
#   ( cd hosts/invm-agent && CGO_ENABLED=0 go build -ldflags='-s -w' -o /var/platinum/data/builds/invm-agent ./cmd/invm-agent )
if [ ! -f "$INVM_AGENT" ]; then
  echo "[!] FATAL: in-VM agent not found at $INVM_AGENT"
  echo "[!] Build it first:"
  echo "[!]   (cd hosts/invm-agent && CGO_ENABLED=0 go build -ldflags='-s -w' -o $INVM_AGENT ./cmd/invm-agent)"
  echo "[!] Then re-run this script."
  exit 3
fi
# Verify the agent is statically linked. The guest rootfs is Alpine (musl);
# a glibc-dynamic agent fails at exec time with "not found" because
# /lib64/ld-linux-x86-64.so.2 doesn't exist there, and dnah-init panics PID 1
# → kernel panic. This blocked virtio-fs in trial week and is invisible
# without serial console. Refuse to build rather than ship a broken template.
if file "$INVM_AGENT" 2>/dev/null | grep -q "dynamically linked"; then
  echo "[!] FATAL: $INVM_AGENT is dynamically linked — rebuild with CGO_ENABLED=0"
  echo "[!]   (cd hosts/invm-agent && CGO_ENABLED=0 go build -ldflags='-s -w' -o $INVM_AGENT ./cmd/invm-agent)"
  exit 3
fi
install -m 0755 "$INVM_AGENT" "$WORK/usr/local/bin/invm-agent"
log "in-VM agent installed: $(stat -c%s $INVM_AGENT) bytes"

# Embed kernel modules needed by guest (vsock + virtio-vsock).
# Ubuntu kernel ships these as modules; we modprobe them in dnah-init.
log "Embedding kernel modules for vsock + virtio + ext4"
HOST_KVER=$(uname -r)
HOST_MOD_DIR=/lib/modules/$HOST_KVER/kernel
GUEST_MOD_DIR="$WORK/lib/modules/$HOST_KVER/kernel"

# Glob for the specific .ko (.zst|.xz) files we need
copy_mod() {
  local pattern="$1"
  for f in $(find "$HOST_MOD_DIR" -name "$pattern*" 2>/dev/null); do
    rel="${f#$HOST_MOD_DIR/}"
    install -D -m 0644 "$f" "$GUEST_MOD_DIR/$rel"
  done
}
copy_mod 'vsock.ko'
copy_mod 'vmw_vsock_virtio_transport_common.ko'
copy_mod 'vmw_vsock_virtio_transport.ko'
copy_mod 'virtio.ko'
copy_mod 'virtio_ring.ko'
copy_mod 'virtio_pci.ko'
copy_mod 'virtio_blk.ko'
copy_mod 'virtio_net.ko'
# virtio-fs (fuse + virtiofs). Lives under fs/fuse/ in the kernel tree.
copy_mod 'fuse.ko'
copy_mod 'virtiofs.ko'

# Decompress any .ko.zst we just copied. Alpine's busybox insmod (the only
# in-guest loader available in our slim init) cannot read .ko.zst even when
# zstd is installed. Without this step, vsock.ko.zst lands compressed, the
# guest insmod fails, invm-agent never binds AF_VSOCK, and the host-agent
# times out with "in-VM agent didn't respond within 15s". Match the same
# step template-from-docker.sh already does for non-alpine templates — it's
# the difference between "8 GiB kortix rootfs works on every host" and
# "dnah-base only works on hosts with the SAME host kernel as the builder
# (because the modules.dep.bin then happens to match)".
log "Decompressing kernel modules (.ko.zst → .ko)"
if command -v unzstd >/dev/null 2>&1; then
  find "$GUEST_MOD_DIR" -name '*.ko.zst' -print0 | while IFS= read -r -d '' zst; do
    out="${zst%.zst}"
    unzstd -q -o "$out" "$zst" 2>/dev/null && rm -f "$zst"
  done
elif command -v zstd >/dev/null 2>&1; then
  find "$GUEST_MOD_DIR" -name '*.ko.zst' -print0 | while IFS= read -r -d '' zst; do
    out="${zst%.zst}"
    zstd -d -q -o "$out" "$zst" 2>/dev/null && rm -f "$zst"
  done
else
  echo "[!] FATAL: no zstd/unzstd on build host — the rootfs would ship .ko.zst" \
       "which the guest can't load. install zstd: apt-get install -y zstd"
  exit 4
fi

# Copy modules.* metadata files so depmod/modprobe work
for f in modules.dep modules.dep.bin modules.alias modules.alias.bin \
         modules.symbols modules.symbols.bin modules.builtin \
         modules.builtin.alias.bin modules.devname modules.builtin.modinfo; do
  install -D -m 0644 "/lib/modules/$HOST_KVER/$f" "$WORK/lib/modules/$HOST_KVER/$f" 2>/dev/null || true
done

# Add useful packages — kmod, python3 for http.server, curl, bash for terminal
log "Installing apk packages"
chroot "$WORK" /sbin/apk add --no-cache kmod python3 curl bash 2>/dev/null || {
  log "apk install partial; will use fallbacks"
}

# Build the ext4 image
log "Building ext4 image (${SIZE_MB} MB)"
truncate -s "${SIZE_MB}M" "$DEST_IMG"
mkfs.ext4 -d "$WORK" -F -L aec-rootfs -O ^has_journal "$DEST_IMG" >/dev/null

ls -la "$DEST_IMG"
echo "✓ rootfs ready at $DEST_IMG"
