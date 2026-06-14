#!/usr/bin/env bash
# Build a Cloud Hypervisor v52.0 binary with the Platinum RX-stall patch
# (patches/0001-net-rx-tap-always-listen.patch).
#
# WHY THIS EXISTS — the bug:
#   A microVM restored from a memory snapshot with demand-paged memory
#   (--restore ...,prefault=off / memory_restore_mode=ondemand UFFD) hits an
#   intermittent virtio-net RX stall: ~35% of inbound connections hang ~6s and
#   the host TAP backs up. Cold-boot VMs never stall. Root cause (verified by
#   tcpdump-at-tap + reading CH source): NetEpollHandler::run registers the host
#   TAP fd on epoll ONLY IF used_idx < avail_idx — a read of the guest avail ring.
#   Under demand-paged restore that page is cold → faults/returns stale 0 → gate
#   false → TAP never on epoll → inbound RX stalls. PR #8004's resume-kick (in
#   v52) races UFFD page residency, so it doesn't cover this. prefault=on makes it
#   WORSE (widens the UFFD race). No upstream issue/PR exists for our case.
#
# THE FIX: always register the TAP RX listener at worker start (drop the cold-
# memory gate). process_rx() unregisters when there are no RX descriptors, so
# always-arming is self-correcting (this is what Firecracker does). Verified on
# prod: restored-VM proxy stalls 35% → ~0.
#
# Output: ./cloud-hypervisor (patched, glibc, x86_64). Run as: bash build-patched-ch.sh
set -euo pipefail
CH_VERSION="${CH_VERSION:-v52.0}"
HERE="$(cd "$(dirname "$0")" && pwd)"
PATCH_DIR="$HERE/patches"
WORK="${WORK:-/var/tmp/ch-patched-build}"
# Container runtime: podman OR docker (CI hosts have docker; dev laptops podman).
RUNTIME="${RUNTIME:-}"
RUST_IMAGE="${RUST_IMAGE:-docker.io/library/rust:latest}"

log() { printf "\n\033[36m▶ %s\033[0m\n" "$*"; }
# RUNTIME=native builds with the host's own cargo (no container) — use on an
# x86_64 Linux box with rust installed (e.g. a drained host). On an arm laptop
# the container path would cross-compile under qemu (very slow), so native on a
# real x86_64 box is the fast path. Auto-pick: native if cargo present & no
# container runtime, else podman/docker.
if [ -z "$RUNTIME" ]; then
  if command -v podman >/dev/null; then RUNTIME=podman
  elif command -v docker >/dev/null; then RUNTIME=docker
  elif command -v cargo >/dev/null; then RUNTIME=native
  else echo "[!] need podman, docker, or a native cargo to build CH"; exit 2; fi
fi
ls "$PATCH_DIR"/*.patch >/dev/null 2>&1 || { echo "[!] no patches in $PATCH_DIR"; exit 2; }

log "Cloning Cloud Hypervisor ${CH_VERSION}"
rm -rf "$WORK"; git clone --depth 1 --branch "$CH_VERSION" \
  https://github.com/cloud-hypervisor/cloud-hypervisor.git "$WORK"

# Apply the FULL patch series in lexical order (0001, 0002, …). Every .patch in
# patches/ is part of the Platinum CH build — adding one here is all it takes to
# ship it. Fail loudly if any patch doesn't apply cleanly (don't ship a binary
# that silently dropped a fix).
log "Applying patch series from $PATCH_DIR"
for p in "$PATCH_DIR"/*.patch; do
  echo "  • $(basename "$p")"
  git -C "$WORK" apply --verbose "$p" || { echo "[!] FAILED to apply $(basename "$p")"; exit 2; }
done

# Build env quirk: the host/container cargo rejects workspace `resolver = "3"`
# ("valid options are 1 or 2"). resolver 2 vs 3 only changes feature unification —
# zero effect on the net.rs fix — so downgrade it to build. (Drop this once the
# build toolchain accepts resolver 3.)
sed -i 's/^resolver = "3"/resolver = "2"/' "$WORK/Cargo.toml"

log "Building (${RUNTIME}; glibc; ~5-10 min)"
cp "$PATCH_DIR"/*.patch "$WORK/" 2>/dev/null || true  # provenance markers
if [ "$RUNTIME" = native ]; then
  # nice'd so a build on a (drained but live) host doesn't starve any VMs.
  ( cd "$WORK" && nice -n 19 cargo build --release --bin cloud-hypervisor )
else
  "$RUNTIME" run --rm -v "$WORK:/src" -w /src "$RUST_IMAGE" \
    cargo build --release --bin cloud-hypervisor
fi

BIN="$WORK/target/release/cloud-hypervisor"
[ -x "$BIN" ] || { echo "[!] build produced no binary"; exit 2; }
cp "$BIN" "$HERE/cloud-hypervisor"
"$HERE/cloud-hypervisor" --version
log "Patched CH at $HERE/cloud-hypervisor (sha256 $(sha256sum "$HERE/cloud-hypervisor" | cut -d' ' -f1))"
