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

log "Downloading virtiofsd ${VIRTIOFSD_VERSION}"
VFSD_ZIP="/tmp/virtiofsd-${VIRTIOFSD_VERSION}.zip"
curl -fL --retry 3 --retry-delay 2 \
  "https://gitlab.com/virtio-fs/virtiofsd/-/releases/${VIRTIOFSD_VERSION}/downloads/virtiofsd-${VIRTIOFSD_VERSION}.zip" \
  -o "${VFSD_ZIP}"
[ -s "${VFSD_ZIP}" ] || { echo "[!] virtiofsd download failed — release ${VIRTIOFSD_VERSION} unreachable?"; exit 2; }
VFSD_DIR=$(mktemp -d)
unzip -o -q "${VFSD_ZIP}" -d "${VFSD_DIR}"
VFSD_BIN=$(find "${VFSD_DIR}" -maxdepth 6 -type f -name 'virtiofsd' -executable | head -1)
[ -n "$VFSD_BIN" ] || { echo "virtiofsd binary not found inside ${VFSD_ZIP}"; exit 1; }
install -m 0755 "$VFSD_BIN" "${INSTALL_DIR}/virtiofsd"
rm -rf "${VFSD_ZIP}" "${VFSD_DIR}"

log "Verifying"
${INSTALL_DIR}/cloud-hypervisor --version
${INSTALL_DIR}/ch-remote --version
${INSTALL_DIR}/virtiofsd --version

ok "Cloud Hypervisor ${CH_VERSION} + virtiofsd ${VIRTIOFSD_VERSION} installed"
