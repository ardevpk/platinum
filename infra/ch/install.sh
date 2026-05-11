#!/usr/bin/env bash
# Install Cloud Hypervisor v51.1 + ch-remote on the host.
# Reference: research/11 §19.1.

set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "Run as root"; exit 1; }

CH_VERSION="${CH_VERSION:-v51.1}"
ARCH=$(uname -m)
INSTALL_DIR=/usr/local/bin

log() { printf "\n\033[36m▶ %s\033[0m\n" "$*"; }
ok()  { printf "\033[32m✓ %s\033[0m\n" "$*"; }

log "Downloading Cloud Hypervisor ${CH_VERSION} for ${ARCH}"
cd /tmp
wget -q "https://github.com/cloud-hypervisor/cloud-hypervisor/releases/download/${CH_VERSION}/cloud-hypervisor-static" -O cloud-hypervisor
wget -q "https://github.com/cloud-hypervisor/cloud-hypervisor/releases/download/${CH_VERSION}/ch-remote-static" -O ch-remote
chmod +x cloud-hypervisor ch-remote
mv cloud-hypervisor ch-remote ${INSTALL_DIR}/

log "Granting CAP_NET_ADMIN to cloud-hypervisor for TAP creation"
setcap cap_net_admin+ep ${INSTALL_DIR}/cloud-hypervisor

log "Verifying"
${INSTALL_DIR}/cloud-hypervisor --version
${INSTALL_DIR}/ch-remote --version

ok "Cloud Hypervisor ${CH_VERSION} installed"
