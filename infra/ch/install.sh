#!/usr/bin/env bash
# Install Cloud Hypervisor v51.1 + ch-remote + virtiofsd on the host.
# virtiofsd is the user-space daemon that backs CH's --fs virtio-fs device:
# it exports a host directory and CH attaches it as a virtio-fs share. The
# guest mounts it at /mnt/dnah-share (see dnah-init + invm-agent).

set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "Run as root"; exit 1; }

CH_VERSION="${CH_VERSION:-v51.1}"
VIRTIOFSD_VERSION="${VIRTIOFSD_VERSION:-v1.13.0}"
ARCH=$(uname -m)
INSTALL_DIR=/usr/local/bin

log() { printf "\n\033[36m▶ %s\033[0m\n" "$*"; }
ok()  { printf "\033[32m✓ %s\033[0m\n" "$*"; }

log "Downloading Cloud Hypervisor ${CH_VERSION} for ${ARCH}"
cd /tmp
# Drop `-q` so a 404 / DNS failure shows up in the operator's terminal
# instead of leaving them with a silently-missing binary. --fail makes
# 404/5xx exit non-zero; -L follows redirects.
curl -fL --retry 3 --retry-delay 2 \
  "https://github.com/cloud-hypervisor/cloud-hypervisor/releases/download/${CH_VERSION}/cloud-hypervisor-static" \
  -o cloud-hypervisor
curl -fL --retry 3 --retry-delay 2 \
  "https://github.com/cloud-hypervisor/cloud-hypervisor/releases/download/${CH_VERSION}/ch-remote-static" \
  -o ch-remote
[ -s cloud-hypervisor ] && [ -s ch-remote ] || { echo "[!] download failed — release ${CH_VERSION} unreachable?"; exit 2; }
chmod +x cloud-hypervisor ch-remote
mv cloud-hypervisor ch-remote ${INSTALL_DIR}/

log "Granting CAP_NET_ADMIN to cloud-hypervisor for TAP creation"
setcap cap_net_admin+ep ${INSTALL_DIR}/cloud-hypervisor

log "Installing virtiofsd via apt"
# Used to download from gitlab.com/virtio-fs/virtiofsd/releases but that
# URL pattern broke (404) at some point. virtiofsd is now packaged in
# Ubuntu 24.04+ (path: /usr/libexec/virtiofsd) so let apt handle it —
# distro-managed binary survives security updates without us re-running
# the installer. host-agent self-test checks both /usr/libexec and
# /usr/lib for the binary so the new path works without any other change.
DEBIAN_FRONTEND=noninteractive apt-get install -y -q virtiofsd
# Symlink into /usr/local/bin so older code paths that exec'd
# /usr/local/bin/virtiofsd directly keep working.
VFSD_REAL=$(command -v virtiofsd || find /usr/libexec /usr/lib -maxdepth 2 -name virtiofsd -executable 2>/dev/null | head -1)
[ -n "$VFSD_REAL" ] || { echo "[!] virtiofsd not on PATH after apt install"; exit 2; }
ln -sf "$VFSD_REAL" "${INSTALL_DIR}/virtiofsd"

log "Verifying"
${INSTALL_DIR}/cloud-hypervisor --version
${INSTALL_DIR}/ch-remote --version
"$VFSD_REAL" --version

ok "Cloud Hypervisor ${CH_VERSION} + virtiofsd ${VIRTIOFSD_VERSION} installed"
