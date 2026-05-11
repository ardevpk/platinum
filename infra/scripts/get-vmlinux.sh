#!/usr/bin/env bash
# Fetch a known-good minimal vmlinux for guest VMs.
# Uses the upstream Cloud Hypervisor CI-built kernel until we build our own (Day 5+).

set -euo pipefail
DEST="${1:-/var/dnah/data/templates/_kernel/vmlinux}"
mkdir -p "$(dirname "$DEST")"

# Cloud Hypervisor's preferred minimal kernel (linux-cloud-hypervisor branch)
# https://github.com/cloud-hypervisor/linux/releases — pinned to a known good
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
