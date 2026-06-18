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

# Pin source. The historical default is Azure's CH-image mirror, which has 404'd
# on cold installs. Override the URL with KERNEL_URL, and pin the exact build with
# PT_VMLINUX_SHA256 — a changed/corrupt mirror must never silently ship a
# mismatched kernel, since a wrong guest kernel bricks every VM (its in-guest
# modules won't load).
KERNEL_URL="${KERNEL_URL:-https://ch-images.azureedge.net/jammy-server-cloudimg-amd64-vmlinux}"

if [ ! -f "$DEST" ]; then
  TMP="$DEST.tmp.$$"
  trap 'rm -f "$TMP"' EXIT
  echo "▶ Downloading minimal vmlinux → $DEST"
  # Atomic: download to a temp, validate, then mv — a partial/404 download must
  # never leave a truncated 'vmlinux' in place. curl -f already fails on HTTP>=400;
  # the size gate also catches a 200 that returned an HTML error/redirect page.
  if curl -fsSL --retry 3 --retry-delay 2 --retry-connrefused -o "$TMP" "$KERNEL_URL" \
       && [ "$(stat -c%s "$TMP" 2>/dev/null || stat -f%z "$TMP" 2>/dev/null || echo 0)" -gt 1000000 ]; then
    : # got a plausibly-real kernel (multi-MB, not an error page)
  else
    echo "! download failed/too small — extracting an ELF vmlinux from the host kernel instead"
    # The old fallback `cp /boot/vmlinuz` shipped a COMPRESSED bzImage as
    # 'vmlinux'; CH's ELF/PVH boot path needs a decompressed ELF. Use the
    # kernel's own extract-vmlinux (same path the two-arg stock mode uses).
    EXTRACT=$(find /usr/src /usr/share -name extract-vmlinux -type f 2>/dev/null | head -1)
    if [ -z "$EXTRACT" ]; then
      apt-get install -y -q linux-tools-common >/dev/null 2>&1 || true
      EXTRACT=$(find /usr/src /usr/share -name extract-vmlinux -type f 2>/dev/null | head -1)
    fi
    [ -n "$EXTRACT" ] || { echo "ERROR: mirror down and no extract-vmlinux available — install linux-tools-common"; exit 1; }
    "$EXTRACT" "/boot/vmlinuz-$(uname -r)" > "$TMP" || { echo "ERROR: extract-vmlinux failed"; exit 1; }
  fi
  # Optional pin: hard-fail on mismatch — never ship a kernel we didn't expect.
  if [ -n "${PT_VMLINUX_SHA256:-}" ]; then
    got=$(sha256sum "$TMP" | awk '{print $1}')
    [ "$got" = "$PT_VMLINUX_SHA256" ] || { echo "ERROR: vmlinux sha256 $got != pinned $PT_VMLINUX_SHA256"; exit 1; }
    echo "✓ sha256 matches pin"
  fi
  mv "$TMP" "$DEST"
  trap - EXIT
fi

ls -la "$DEST"
file "$DEST" 2>/dev/null || true
echo "✓ vmlinux ready at $DEST"
