#!/usr/bin/env bash
# Build a minimal ext4 rootfs for the guest VM.
# Uses Alpine for tininess (~10 MB base). Bakes in our in-VM agent.

set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "Run as root"; exit 1; }

DEST_IMG="${1:-/var/dnah/data/templates/dnah-base/rootfs.ext4}"
INVM_AGENT="${2:-/var/dnah/data/builds/invm-agent}"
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
echo "dnah-sandbox" > "$WORK/etc/hostname"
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
mountpoint -q /proc || mount -t proc  proc  /proc 2>/dev/null
mountpoint -q /sys  || mount -t sysfs sysfs /sys 2>/dev/null
mountpoint -q /dev  || mount -t devtmpfs devtmpfs /dev 2>/dev/null
mkdir -p /dev/pts
mountpoint -q /dev/pts || mount -t devpts -o gid=5,mode=620,ptmxmode=666 devpts /dev/pts 2>/dev/null
# /dev/ptmx symlink so openpty() finds it
ln -sf /dev/pts/ptmx /dev/ptmx 2>/dev/null
mkdir -p /tmp /run /var/log
ip link set lo up 2>/dev/null

# Load kernel modules (vsock + virtio_net chain).
KVER=$(uname -r)
MOD_DIR=/lib/modules/$KVER/kernel
load_mod() {
  modprobe "$1" 2>/dev/null && return 0
  for f in $(find $MOD_DIR -name "$1.ko*" 2>/dev/null); do
    insmod "$f" 2>/dev/null
  done
}
load_mod vsock
load_mod vmw_vsock_virtio_transport_common
load_mod vmw_vsock_virtio_transport
load_mod virtio_net  # ensure NIC driver loaded

# Network config — host-agent passes `dnah_ip=10.42.0.X dnah_gw=10.42.0.1 dnah_mask=24`
# in /proc/cmdline. Parse and configure eth0.
for tok in $(cat /proc/cmdline); do
  case "$tok" in
    dnah_ip=*)   DNAH_IP="${tok#dnah_ip=}";;
    dnah_gw=*)   DNAH_GW="${tok#dnah_gw=}";;
    dnah_mask=*) DNAH_MASK="${tok#dnah_mask=}";;
  esac
done
if [ -n "$DNAH_IP" ]; then
  # Wait for eth0 to appear (virtio-net probe is async)
  for _ in 1 2 3 4 5; do
    [ -e /sys/class/net/eth0 ] && break
    sleep 0.1
  done
  ip link set eth0 up 2>/dev/null
  ip addr add "${DNAH_IP}/${DNAH_MASK:-24}" dev eth0 2>/dev/null
  if [ -n "$DNAH_GW" ]; then
    ip route add default via "$DNAH_GW" 2>/dev/null
  fi
  echo "[dnah-init] eth0 configured: $DNAH_IP/${DNAH_MASK:-24} via ${DNAH_GW:-none}"
fi

# Mount any volumes — host-agent passes dnah_vol0=/dev/vdb:/mnt/data etc.
for tok in $(cat /proc/cmdline); do
  case "$tok" in
    dnah_vol*=*)
      spec="${tok#dnah_vol[0-9]*=}"
      dev="${spec%%:*}"
      mnt="${spec#*:}"
      # Wait up to 5s for the device to appear (virtio probe is async)
      for i in 1 2 3 4 5 6 7 8 9 10; do
        [ -e "$dev" ] && break
        sleep 0.5
      done
      [ -e "$dev" ] || { echo "[dnah-init] vol device $dev didn't appear"; continue; }
      mkdir -p "$mnt"
      if mount -t ext4 "$dev" "$mnt" 2>/dev/null; then
        echo "[dnah-init] mounted $dev → $mnt"
      else
        echo "[dnah-init] mount $dev → $mnt failed: $(mount -t ext4 $dev $mnt 2>&1)"
      fi
      ;;
  esac
done

echo "[dnah-init] PID 1 ready, launching invm-agent"
/usr/local/bin/invm-agent 2>&1 | tee -a /var/log/invm-agent.log
echo "[dnah-init] invm-agent exited; dropping to shell to prevent panic"
exec /bin/sh
EOF
chmod +x "$WORK/sbin/dnah-init"

# Bake in the in-VM agent if present
if [ -f "$INVM_AGENT" ]; then
  install -m 0755 "$INVM_AGENT" "$WORK/usr/local/bin/invm-agent"
  log "in-VM agent installed: $(stat -c%s $INVM_AGENT) bytes"
else
  echo "WARNING: in-VM agent not found at $INVM_AGENT — guest will hang at PID 1"
  cat > "$WORK/usr/local/bin/invm-agent" << 'EOF'
#!/bin/sh
echo "[invm-agent stub] no real agent baked in. sleeping forever."
exec sleep infinity
EOF
  chmod +x "$WORK/usr/local/bin/invm-agent"
fi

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
mkfs.ext4 -d "$WORK" -F -L dnah-rootfs -O ^has_journal "$DEST_IMG" >/dev/null

ls -la "$DEST_IMG"
echo "✓ rootfs ready at $DEST_IMG"
