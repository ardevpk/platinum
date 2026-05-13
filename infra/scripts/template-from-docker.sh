#!/usr/bin/env bash
# Build a DaytoNah template from any Docker/OCI image.
# Pulls the image with podman, extracts the rootfs, injects our in-VM agent +
# dnah-init + kernel modules, mkfs.ext4, returns path that can be registered as a template.
#
# Usage:
#   sudo template-from-docker.sh <image:tag> <template_name> \
#         [--size-mb 1024] [--entrypoint auto|none|"cmd args..."]
#
#   --entrypoint auto       (default) inspect the image's CMD/ENTRYPOINT and
#                           launch it as a child of invm-agent. Daemonised
#                           images (postgres, redis, mysql, ...) keep working.
#   --entrypoint none       don't run the image's CMD. Pure code-runner mode
#                           (current behaviour pre-this-flag).
#   --entrypoint "<cmd>"    explicit override. The string is wrapped in
#                           `sh -c '<cmd>'` and runs as PID-2.
#
# Examples:
#   sudo template-from-docker.sh python:3.13-slim    dnah-python --size-mb 768
#   sudo template-from-docker.sh postgres:16-alpine  dnah-pg     --size-mb 1024
#   sudo template-from-docker.sh redis:7-alpine      dnah-redis  --size-mb 384 --entrypoint auto
#
# Reference: BUILD.md §8.1, research/09 §15.3 (Buildkit pattern).

set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "Run as root"; exit 1; }

IMAGE="${1:?usage: $0 <image:tag> <template_name> [--size-mb N] [--entrypoint auto|none|cmd]}"
NAME="${2:?usage: $0 <image:tag> <template_name> [--size-mb N] [--entrypoint auto|none|cmd]}"
shift 2
SIZE_MB=1024
ENTRYPOINT_MODE="auto"
SKIP_PULL=0
while [ $# -gt 0 ]; do
  case "$1" in
    --size-mb)     SIZE_MB="$2"; shift 2;;
    --entrypoint)  ENTRYPOINT_MODE="$2"; shift 2;;
    --skip-pull)   SKIP_PULL=1;   shift;;
    *)             echo "unknown flag: $1"; exit 1;;
  esac
done

INVM_AGENT="${INVM_AGENT:-/var/dnah/data/builds/invm-agent}"
TEMPLATE_DIR="/var/dnah/data/templates/${NAME}"
ROOTFS="${TEMPLATE_DIR}/rootfs.ext4"

mkdir -p "$TEMPLATE_DIR"
WORK=$(mktemp -d)
trap "rm -rf $WORK" EXIT
log() { printf "\n\033[36m▶\033[0m %s\n" "$*"; }

if [ "$SKIP_PULL" -eq 0 ]; then
  log "Pulling image $IMAGE via podman"
  podman pull "$IMAGE"
else
  log "Using local image $IMAGE (--skip-pull set)"
fi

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
# Belt-and-braces fallback — copy host's `ip` as /sbin/dnah-ip so dnah-init
# can fall back when the chroot apt-install above silently fails (happens on
# bleeding-edge bases like linuxserver/webtop where /etc/apt/sources.list is
# missing or DNS resolution from inside the chroot fails).
if [ -x /sbin/ip ]; then
  install -D -m 0755 /sbin/ip "$WORK/rfs/sbin/dnah-ip" 2>/dev/null || true
elif [ -x /usr/sbin/ip ]; then
  install -D -m 0755 /usr/sbin/ip "$WORK/rfs/sbin/dnah-ip" 2>/dev/null || true
fi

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
  # $1 = module name (e.g. "vsock") — pattern matches "vsock.ko", "vsock.ko.zst", etc.
  for f in $(find "$HOST_MOD_DIR" -name "$1.ko*" 2>/dev/null); do
    rel="${f#$HOST_MOD_DIR/}"
    install -D -m 0644 "$f" "$GUEST_MOD_DIR/$rel"
  done
}
copy_mod 'vsock'
copy_mod 'vmw_vsock_virtio_transport_common'
copy_mod 'vmw_vsock_virtio_transport'
copy_mod 'virtio' && copy_mod 'virtio_ring' && copy_mod 'virtio_pci'
copy_mod 'virtio_blk' && copy_mod 'virtio_net'
for f in modules.dep modules.dep.bin modules.alias modules.alias.bin \
         modules.symbols modules.symbols.bin modules.builtin modules.devname; do
  install -D -m 0644 "/lib/modules/$HOST_KVER/$f" "$WORK/rfs/lib/modules/$HOST_KVER/$f" 2>/dev/null || true
done

# invm-agent's init_module(2) loader expects plain .ko, not .ko.zst. Pre-decompress
# the few modules it loads so we don't need zstd-aware tooling in the guest.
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
  echo "WARN: no zstd/unzstd on build host — modules will stay .ko.zst and invm-agent won't be able to load them"
fi

# Inject our PID-1 init (works for any distro — replaces image's CMD/ENTRYPOINT)
log "Installing /sbin/dnah-init + /usr/local/bin/invm-agent"
cat > "$WORK/rfs/sbin/dnah-init" << 'EOF'
#!/bin/sh
# Slim dnah-init — boot path optimization. Loads virtio + vsock module chain
# so invm-agent can listen on AF_VSOCK. Falls back to /sbin/dnah-ip (a copy of
# the host's iproute2) when the image strips `ip` (e.g. webtop base).
mount -t proc proc /proc 2>/dev/null
mount -t sysfs sysfs /sys 2>/dev/null
mount -t devtmpfs devtmpfs /dev 2>/dev/null
mkdir -p /tmp /run /var/log

# Pick an `ip` binary: prefer image-provided, fall back to host-injected.
if command -v ip >/dev/null 2>&1; then
  IP=ip
elif [ -x /sbin/dnah-ip ]; then
  IP=/sbin/dnah-ip
else
  IP=""
fi
[ -n "$IP" ] && $IP link set lo up 2>/dev/null

# Load virtio + vsock chain directly (skip modprobe to avoid modules.dep parse).
# Order matters: virtio core → transport → device drivers.
KVER=$(uname -r)
for mod in \
  /lib/modules/$KVER/kernel/drivers/virtio/virtio.ko* \
  /lib/modules/$KVER/kernel/drivers/virtio/virtio_ring.ko* \
  /lib/modules/$KVER/kernel/drivers/virtio/virtio_pci.ko* \
  /lib/modules/$KVER/kernel/net/vmw_vsock/vsock.ko* \
  /lib/modules/$KVER/kernel/net/vmw_vsock/vmw_vsock_virtio_transport_common.ko* \
  /lib/modules/$KVER/kernel/net/vmw_vsock/vmw_vsock_virtio_transport.ko* \
  /lib/modules/$KVER/kernel/drivers/net/virtio_net.ko* \
  /lib/modules/$KVER/kernel/drivers/block/virtio_blk.ko*; do
  [ -e "$mod" ] && insmod "$mod" 2>/dev/null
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
if [ -n "$DNAH_IP" ] && [ -n "$IP" ]; then
  for _ in 1 2 3 4 5; do
    if [ -e /sys/class/net/eth0 ]; then
      $IP link set eth0 up
      $IP addr add "${DNAH_IP}/${DNAH_MASK}" dev eth0
      [ -n "$DNAH_GW" ] && $IP route add default via "$DNAH_GW"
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

# Sandbox env vars passed via dnah_env=<base64-of-K=V&K2=V2> in cmdline.
# Decode into /etc/environment so child processes (and /bin/sh -l) see them.
for tok in $CMDLINE; do
  case "$tok" in
    dnah_env=*)
      enc="${tok#dnah_env=}"
      # base64 -d on busybox accepts -d; coreutils uses --decode. Try both.
      decoded=$(echo "$enc" | base64 -d 2>/dev/null || echo "$enc" | base64 --decode 2>/dev/null)
      if [ -n "$decoded" ]; then
        : > /etc/environment
        IFS='&'
        for pair in $decoded; do echo "$pair" >> /etc/environment; done
        unset IFS
      fi
      ;;
  esac
done

# Image's intended CMD/ENTRYPOINT, if the template builder baked it.
# Runs in the background as a child of invm-agent. dnah-init stays PID 1
# (so vm reapt the zombies); invm-agent takes over after this fires.
if [ -x /sbin/dnah-app ]; then
  (/sbin/dnah-app >/var/log/dnah-app.log 2>&1 &)
fi

exec /usr/local/bin/invm-agent
EOF
chmod +x "$WORK/rfs/sbin/dnah-init"

# in-VM agent (musl-static Go binary — works on any libc)
[ -f "$INVM_AGENT" ] || { echo "missing $INVM_AGENT — build invm-agent first"; exit 2; }
install -D -m 0755 "$INVM_AGENT" "$WORK/rfs/usr/local/bin/invm-agent"

# Resolve the image's intended ENTRYPOINT + CMD (Docker-style), then bake a
# /sbin/dnah-app script that re-runs it. invm-agent starts this in the background
# at boot so the image's daemon (postgres, redis, python app, ...) is up by the
# time a user opens a shell. Set DNAH_APP_CMD env in the guest to override.
case "$ENTRYPOINT_MODE" in
  none)
    log "Entrypoint: NONE (pure code-runner mode)"
    ;;
  auto)
    log "Inspecting image ENTRYPOINT + CMD"
    INSPECT_JSON=$(podman image inspect "$IMAGE")
    EP=$(echo "$INSPECT_JSON" | python3 -c 'import json,sys; d=json.load(sys.stdin)[0]; c=d.get("Config",{}); ep=c.get("Entrypoint") or []; cmd=c.get("Cmd") or []; print(" ".join(ep+cmd) if (ep+cmd) else "")')
    WORKDIR=$(echo "$INSPECT_JSON" | python3 -c 'import json,sys; d=json.load(sys.stdin)[0]; print((d.get("Config",{}) or {}).get("WorkingDir","") or "/")')
    if [ -n "$EP" ]; then
      log "Entrypoint: $EP   (workdir: $WORKDIR)"
      # dnah-app is launched as a CHILD of invm-agent (PID 1 in the VM's
      # actual PID namespace). s6-overlay, runit, openrc, and a handful of
      # other init systems use `getpid() == 1` as a sanity check and bail
      # otherwise (s6-overlay-suexec: "fatal: can only run as pid 1"). Wrap
      # the entrypoint in `unshare --pid --fork --mount-proc` so it gets
      # its own PID namespace where it IS PID 1. invm-agent stays PID 1
      # in the host VM namespace and keeps owning vsock.
      cat > "$WORK/rfs/sbin/dnah-app" << EOF
#!/bin/sh
# Auto-generated from the OCI image's ENTRYPOINT + CMD.
# Re-exec under unshare so init-style entrypoints (s6, runit, ...) see PID 1.
if [ -z "\$DNAH_APP_UNSHARED" ] && command -v unshare >/dev/null 2>&1; then
  export DNAH_APP_UNSHARED=1
  exec unshare --pid --fork --mount-proc "\$0" "\$@"
fi
cd "$WORKDIR" 2>/dev/null || true
exec \${DNAH_APP_CMD:-$EP}
EOF
      chmod +x "$WORK/rfs/sbin/dnah-app"
    else
      log "Entrypoint: image has no CMD/ENTRYPOINT — skipping"
    fi
    ;;
  *)
    log "Entrypoint: explicit — '$ENTRYPOINT_MODE'"
    cat > "$WORK/rfs/sbin/dnah-app" << EOF
#!/bin/sh
# Re-exec under unshare so the entrypoint sees PID 1 in its namespace.
if [ -z "\$DNAH_APP_UNSHARED" ] && command -v unshare >/dev/null 2>&1; then
  export DNAH_APP_UNSHARED=1
  exec unshare --pid --fork --mount-proc "\$0" "\$@"
fi
exec sh -c "$ENTRYPOINT_MODE"
EOF
    chmod +x "$WORK/rfs/sbin/dnah-app"
    ;;
esac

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
