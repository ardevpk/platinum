#!/usr/bin/env bash
# Build a DaytoNah template from any Docker/OCI image.
# Pulls the image with podman, extracts the rootfs, injects our in-VM agent +
# dnah-init + kernel modules, mkfs.ext4, returns path that can be registered as a template.
#
# Usage: sudo template-from-docker.sh <image:tag> <template_name> [--size-mb 1024]
#  e.g.: sudo template-from-docker.sh python:3.13-slim dnah-python --size-mb 768
#
# Reference: BUILD.md §8.1, research/09 §15.3 (Buildkit pattern).

set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "Run as root"; exit 1; }

IMAGE="${1:?usage: $0 <image:tag> <template_name> [--size-mb N]}"
NAME="${2:?usage: $0 <image:tag> <template_name> [--size-mb N]}"
SIZE_MB=1024
[ "${3:-}" = "--size-mb" ] && SIZE_MB="${4:-1024}"

INVM_AGENT="${INVM_AGENT:-/var/dnah/data/builds/invm-agent}"
TEMPLATE_DIR="/var/dnah/data/templates/${NAME}"
ROOTFS="${TEMPLATE_DIR}/rootfs.ext4"

mkdir -p "$TEMPLATE_DIR"
WORK=$(mktemp -d)
trap "rm -rf $WORK" EXIT
log() { printf "\n\033[36m▶\033[0m %s\n" "$*"; }

log "Pulling image $IMAGE via podman"
podman pull "$IMAGE"

log "Exporting image rootfs"
CTID=$(podman create "$IMAGE")
podman export "$CTID" > "$WORK/rootfs.tar"
podman rm "$CTID" >/dev/null

log "Extracting tar → working dir"
mkdir "$WORK/rfs"
tar -xf "$WORK/rootfs.tar" -C "$WORK/rfs"

log "Detecting distro family"
if [ -f "$WORK/rfs/etc/alpine-release" ]; then
  FAMILY=alpine
elif [ -f "$WORK/rfs/etc/debian_version" ]; then
  FAMILY=debian
elif [ -f "$WORK/rfs/etc/redhat-release" ]; then
  FAMILY=rhel
else
  FAMILY=unknown
fi
log "  → $FAMILY"

# Install minimal runtime tools required by dnah-init (ip, mount, insmod).
# Slim base images often strip these — we bring them in.
log "Ensuring runtime deps (iproute2, kmod, mount) are present"
case "$FAMILY" in
  alpine)
    chroot "$WORK/rfs" /sbin/apk add --no-cache iproute2 kmod util-linux 2>&1 | tail -3 || true
    ;;
  debian)
    # Use chroot + apt-get; need /etc/resolv.conf already in place
    chroot "$WORK/rfs" /bin/sh -c "DEBIAN_FRONTEND=noninteractive apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -q --no-install-recommends iproute2 kmod mount procps" 2>&1 | tail -5 || true
    # Clean apt caches to keep image small
    chroot "$WORK/rfs" /bin/sh -c "rm -rf /var/lib/apt/lists/* /var/cache/apt/* 2>/dev/null" || true
    ;;
  rhel)
    chroot "$WORK/rfs" /bin/sh -c "(microdnf install -y iproute kmod util-linux 2>&1 || dnf install -y iproute kmod util-linux 2>&1) | tail -5" || true
    ;;
esac

# Nameserver + hostname
cat > "$WORK/rfs/etc/resolv.conf" << 'EOF'
nameserver 1.1.1.1
nameserver 8.8.8.8
EOF
echo "dnah-sandbox" > "$WORK/rfs/etc/hostname"

# Embed kernel modules (vsock + virtio chain) so dnah-init can load them
log "Embedding host kernel modules for vsock + virtio chain"
HOST_KVER=$(uname -r)
HOST_MOD_DIR=/lib/modules/$HOST_KVER/kernel
GUEST_MOD_DIR="$WORK/rfs/lib/modules/$HOST_KVER/kernel"
copy_mod() {
  for f in $(find "$HOST_MOD_DIR" -name "$1.ko*" 2>/dev/null); do
    rel="${f#$HOST_MOD_DIR/}"
    install -D -m 0644 "$f" "$GUEST_MOD_DIR/$rel"
  done
}
copy_mod 'vsock.ko'
copy_mod 'vmw_vsock_virtio_transport_common.ko'
copy_mod 'vmw_vsock_virtio_transport.ko'
copy_mod 'virtio.ko' && copy_mod 'virtio_ring.ko' && copy_mod 'virtio_pci.ko'
copy_mod 'virtio_blk.ko' && copy_mod 'virtio_net.ko'
for f in modules.dep modules.dep.bin modules.alias modules.alias.bin \
         modules.symbols modules.symbols.bin modules.builtin modules.devname; do
  install -D -m 0644 "/lib/modules/$HOST_KVER/$f" "$WORK/rfs/lib/modules/$HOST_KVER/$f" 2>/dev/null || true
done

# Inject our PID-1 init (works for any distro — replaces image's CMD/ENTRYPOINT)
log "Installing /sbin/dnah-init + /usr/local/bin/invm-agent"
cat > "$WORK/rfs/sbin/dnah-init" << 'EOF'
#!/bin/sh
# Slim dnah-init — boot path optimization (no vsock, no waits, single cmdline parse).
mount -t proc proc /proc 2>/dev/null
mount -t sysfs sysfs /sys 2>/dev/null
mount -t devtmpfs devtmpfs /dev 2>/dev/null
mkdir -p /tmp /run /var/log
ip link set lo up 2>/dev/null

# Load virtio_net + virtio_blk directly (skip modprobe to avoid modules.dep parse).
KVER=$(uname -r)
for f in /lib/modules/$KVER/kernel/drivers/net/virtio_net.ko* \
         /lib/modules/$KVER/kernel/drivers/block/virtio_blk.ko*; do
  insmod "$f" 2>/dev/null
done

CMDLINE=$(cat /proc/cmdline)
DNAH_IP=""; DNAH_GW=""; DNAH_MASK="24"
for tok in $CMDLINE; do
  case "$tok" in
    dnah_ip=*)   DNAH_IP="${tok#dnah_ip=}";;
    dnah_gw=*)   DNAH_GW="${tok#dnah_gw=}";;
    dnah_mask=*) DNAH_MASK="${tok#dnah_mask=}";;
  esac
done
if [ -n "$DNAH_IP" ]; then
  for _ in 1 2 3 4 5; do
    if [ -e /sys/class/net/eth0 ]; then
      ip link set eth0 up
      ip addr add "${DNAH_IP}/${DNAH_MASK}" dev eth0
      [ -n "$DNAH_GW" ] && ip route add default via "$DNAH_GW"
      break
    fi
    sleep 0.02
  done
fi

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

mkdir -p /dev/pts
mount -t devpts -o gid=5,mode=620,ptmxmode=666 devpts /dev/pts 2>/dev/null
ln -sf /dev/pts/ptmx /dev/ptmx 2>/dev/null

exec /usr/local/bin/invm-agent
EOF
chmod +x "$WORK/rfs/sbin/dnah-init"

# in-VM agent (musl-static Go binary — works on any libc)
[ -f "$INVM_AGENT" ] || { echo "missing $INVM_AGENT — build invm-agent first"; exit 2; }
install -D -m 0755 "$INVM_AGENT" "$WORK/rfs/usr/local/bin/invm-agent"

# Build ext4
log "Building ${SIZE_MB} MB ext4 image"
truncate -s "${SIZE_MB}M" "$ROOTFS"
mkfs.ext4 -d "$WORK/rfs" -F -L "$NAME" -O ^has_journal "$ROOTFS" >/dev/null

ls -la "$ROOTFS"
echo "✓ template ready at $ROOTFS"
echo ""
echo "Register with the control plane via:"
echo "  curl -X POST \$API/v1/templates -H 'Authorization: Bearer \$TOKEN' \\"
echo "    -H 'Content-Type: application/json' \\"
echo "    -d '{\"name\":\"$NAME\",\"version\":\"1.0.0\",\"kernelPath\":\"/var/dnah/data/templates/_kernel/vmlinux\",\"rootfsPath\":\"$ROOTFS\",\"defaultCpu\":1,\"defaultRamMb\":768,\"defaultDiskGb\":2}'"
