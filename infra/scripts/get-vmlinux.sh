#!/usr/bin/env bash
# Fetch a vmlinux for AEC guest VMs. Two modes:
#
#   ./get-vmlinux.sh [DEST]
#       Fetches the cloud-hypervisor upstream minimal kernel (Ubuntu jammy
#       cloud image vmlinux). Default DEST = /var/dnah/data/templates/_kernel/vmlinux.
#       This is the historical default — small + fast boot but minimal
#       config, no module loader, can't host out-of-tree drivers (e.g. nvidia.ko).
#
#   ./get-vmlinux.sh <ubuntu-kver> <DEST>
#       e.g.  ./get-vmlinux.sh 6.8.0-117-generic \
#               /var/dnah/data/templates/_kernel/vmlinux-stock-117
#       Downloads Ubuntu's linux-image-unsigned-<kver> .deb, extracts the
#       compressed vmlinuz, runs scripts/extract-vmlinux to decompress to
#       an ELF vmlinux that Cloud Hypervisor can boot directly. This kernel
#       has CONFIG_MODULES=y so nvidia-535 et al can modprobe inside the guest.
#       Used by `infra/scripts/template-cuda.sh` for the aec-cuda template.

set -euo pipefail

# Two-arg mode: extract a specific Ubuntu kernel package.
if [ "${1:-}" != "" ] && [ "${2:-}" != "" ]; then
  KVER="$1"
  DEST="$2"
  mkdir -p "$(dirname "$DEST")"
  WORK=$(mktemp -d)
  trap "rm -rf $WORK" EXIT
  echo "▶ Downloading linux-image-unsigned-$KVER .deb"
  ( cd "$WORK" && apt-get download "linux-image-unsigned-$KVER" 2>&1 | tail -3 )
  echo "▶ Extracting vmlinuz from .deb"
  dpkg-deb -x "$WORK"/linux-image-unsigned-*.deb "$WORK/extracted/"
  VMLINUZ="$WORK/extracted/boot/vmlinuz-$KVER"
  [ -f "$VMLINUZ" ] || { echo "ERROR: vmlinuz not found in .deb"; exit 1; }
  echo "▶ Decompressing vmlinuz → vmlinux (ELF)"
  EXTRACT=$(find /usr/src -name extract-vmlinux -type f 2>/dev/null | head -1)
  if [ -z "$EXTRACT" ]; then
    echo "▶ Installing linux-tools-common for extract-vmlinux"
    apt-get install -y -q linux-tools-common >/dev/null 2>&1 || true
    EXTRACT=$(find /usr/src -name extract-vmlinux -type f 2>/dev/null | head -1)
  fi
  [ -n "$EXTRACT" ] || { echo "ERROR: extract-vmlinux script not found — install linux-source-* package"; exit 1; }
  "$EXTRACT" "$VMLINUZ" > "$DEST"
  ls -la "$DEST"
  file "$DEST" 2>/dev/null || true
  echo "✓ stock vmlinux ($KVER) ready at $DEST"
  exit 0
fi

# Single-arg / default mode: legacy CH-minimal kernel.
DEST="${1:-/var/dnah/data/templates/_kernel/vmlinux}"
mkdir -p "$(dirname "$DEST")"

KERNEL_URL="${KERNEL_URL:-https://ch-images.azureedge.net/jammy-server-cloudimg-amd64-vmlinux}"

if [ ! -f "$DEST" ]; then
  echo "▶ Downloading minimal vmlinux → $DEST"
  curl -fsSL -o "$DEST" "$KERNEL_URL" || {
    echo "Download failed, falling back to host kernel build"
    cp /boot/vmlinuz-$(uname -r) "$DEST"
  }
fi

ls -la "$DEST"
file "$DEST" 2>/dev/null || true
echo "✓ vmlinux ready at $DEST"
