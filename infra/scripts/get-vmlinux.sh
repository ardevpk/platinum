#!/usr/bin/env bash
# Fetch a vmlinux for AEC guest VMs. Two modes:
#
#   ./get-vmlinux.sh [DEST]
#       Fetches the cloud-hypervisor upstream minimal kernel (Ubuntu jammy
#       cloud image vmlinux). Default DEST = /var/platinum/data/templates/_kernel/vmlinux.
#       This is the historical default — small + fast boot but minimal
#       config, no module loader, can't host out-of-tree drivers (e.g. nvidia.ko).
#
#   ./get-vmlinux.sh <ubuntu-kver> <DEST>
#       e.g.  ./get-vmlinux.sh 6.8.0-117-generic \
#               /var/platinum/data/templates/_kernel/vmlinux-stock-117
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

# Single-arg / default mode: the host's OWN kernel as the guest kernel.
DEST="${1:-/var/platinum/data/templates/_kernel/vmlinux}"
mkdir -p "$(dirname "$DEST")"

if [ -f "$DEST" ] && [ "$(stat -c%s "$DEST" 2>/dev/null || echo 0)" -gt 1000000 ]; then
  ls -la "$DEST"; echo "✓ vmlinux already present at $DEST"; exit 0
fi

# DEFAULT = the host's own kernel bzImage (/boot/vmlinuz-$(uname -r)). Why this and
# NOT a downloaded "CH-minimal" kernel:
#   * Deterministic + reproducible — no external mirror. The old default (Azure's
#     ch-images mirror) is DEAD (404s on every cold install), and an unproven
#     extract-to-ELF was a wrong guess: CH boots a bzImage directly.
#   * Modules MATCH. Template builds copy guest modules from /lib/modules/$(uname -r);
#     using that exact kernel means vsock/virtio always insmod (a mismatched kernel
#     bricks every VM — the in-guest modules won't load).
#   * It's literally what the prod/dev hosts run (stock Ubuntu kernel bzImage).
# Override with KERNEL_URL=<url> to fetch a specific kernel. NOTE: a multi-host
# fleet must pin ONE kernel version across all hosts (snapshot portability) — use
# the two-arg mode `get-vmlinux.sh <kver> <dest>` (Ubuntu archive) on every host.
KVER="$(uname -r)"
SRC="/boot/vmlinuz-$KVER"
TMP="$DEST.tmp.$$"; trap 'rm -f "$TMP"' EXIT
if [ -n "${KERNEL_URL:-}" ]; then
  echo "▶ Downloading vmlinux from KERNEL_URL → $DEST"
  curl -fsSL --retry 3 --retry-delay 2 --retry-connrefused -o "$TMP" "$KERNEL_URL" \
    || { echo "ERROR: KERNEL_URL download failed"; exit 1; }
  [ "$(stat -c%s "$TMP" 2>/dev/null || echo 0)" -gt 1000000 ] \
    || { echo "ERROR: downloaded kernel implausibly small (<1MB) — bad URL?"; exit 1; }
elif [ -r "$SRC" ]; then
  echo "▶ Using host kernel $SRC (bzImage; CH-bootable; modules match $KVER)"
  cp "$SRC" "$TMP"
else
  echo "ERROR: $SRC not readable and no KERNEL_URL set — cannot source a guest kernel"; exit 1
fi
# Optional pin: hard-fail on mismatch — never ship a kernel we didn't expect.
if [ -n "${PT_VMLINUX_SHA256:-}" ]; then
  got=$(sha256sum "$TMP" | awk '{print $1}')
  [ "$got" = "$PT_VMLINUX_SHA256" ] || { echo "ERROR: vmlinux sha256 $got != pinned $PT_VMLINUX_SHA256"; exit 1; }
  echo "✓ sha256 matches pin"
fi
mv "$TMP" "$DEST"; trap - EXIT

ls -la "$DEST"
file "$DEST" 2>/dev/null || true
echo "✓ vmlinux ready at $DEST"
