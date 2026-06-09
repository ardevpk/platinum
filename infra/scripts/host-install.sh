#!/usr/bin/env bash
# Provider-agnostic sandbox-host installer. Run on a fresh Ubuntu 24.04 box
# after the per-provider provision script has rsync'd /opt/platinum.
#
# Usage (typical, called automatically from infra/scripts/providers/<kind>.sh):
#   PT_BOOTSTRAP_TOKEN=htok_... \
#   PT_API_URL=https://api.platinum.dev \
#   PT_ADMIN_TOKEN=...  \
#   PROVIDER=aws  PROVIDER_INSTANCE_ID=i-...  PROVIDER_REGION=us-east-2 \
#   bash infra/scripts/host-install.sh
#
# Idempotent: re-runs cleanly on an already-installed host (apt-get is a no-op,
# host-agent build replaces the binary, systemd unit is rewritten, host-agent
# re-registers under the same host_id from /var/lib/daytonah/host-id).
#
# Skips postgres install on purpose — sandbox hosts only need KVM + go +
# virtiofsd + cloud-hypervisor + the agent. CP is elsewhere.
#
# GPU bind: if /dev/vfio/* already has numbered group nodes (i.e. operator
# pre-bound GPUs to vfio-pci before running this), host-agent will detect
# gpu_total automatically. We do NOT touch vfio config here — provider scripts
# handle GPU prep before calling us, since the right vfio recipe varies by
# hypervisor exposure (bare-metal vs virtualized noiommu fallback).
set -euo pipefail
: "${PT_BOOTSTRAP_TOKEN:?set PT_BOOTSTRAP_TOKEN}"
: "${PT_API_URL:=https://api.platinum.dev}"
PROVIDER="${PROVIDER:-manual}"
PROVIDER_INSTANCE_ID="${PROVIDER_INSTANCE_ID:-}"
PROVIDER_REGION="${PROVIDER_REGION:-}"
PROVIDER_ID="${PROVIDER_ID:-}"
REGION="${PROVIDER_REGION:-fr-par}"
ZONE="${PT_ZONE:-${REGION}-1}"

log() { printf '\033[36m▶\033[0m %s\n' "$*"; }
need_root() { [ "$(id -u)" -eq 0 ] || { echo "run as root (sudo)"; exit 1; }; }
need_root

REPO_DIR="${PT_REPO:-/opt/platinum}"
[ -d "$REPO_DIR/hosts/host-agent" ] || { echo "repo not at $REPO_DIR — rsync it first"; exit 1; }

log "1/7 apt deps (go, virtiofsd, nft, qemu, build deps)"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -q --no-install-recommends \
  golang-1.22 virtiofsd nftables qemu-utils \
  e2fsprogs xfsprogs xfsdump bridge-utils iproute2 jq \
  build-essential ca-certificates curl unzip 2>&1 | tail -3
[ -x /usr/lib/go-1.22/bin/go ] && ln -sf /usr/lib/go-1.22/bin/go /usr/local/bin/go
ln -sf /usr/libexec/virtiofsd /usr/local/bin/virtiofsd 2>/dev/null || true
go version
virtiofsd --version | head -1

log "2/7 Cloud Hypervisor v51.1 from upstream"
if ! command -v cloud-hypervisor >/dev/null 2>&1 || ! /usr/local/bin/cloud-hypervisor --version 2>&1 | grep -q v51.1; then
  cd /tmp
  curl -fsSL --retry 3 "https://github.com/cloud-hypervisor/cloud-hypervisor/releases/download/v51.1/cloud-hypervisor-static" -o cloud-hypervisor
  curl -fsSL --retry 3 "https://github.com/cloud-hypervisor/cloud-hypervisor/releases/download/v51.1/ch-remote-static" -o ch-remote
  chmod +x cloud-hypervisor ch-remote
  install -m 0755 cloud-hypervisor /usr/local/bin/cloud-hypervisor
  install -m 0755 ch-remote /usr/local/bin/ch-remote
fi
cloud-hypervisor --version

log "3/7 IP forward + bridge/NAT (matches infra/03-network.sh, no .service unit)"
sysctl -wq net.ipv4.ip_forward=1
echo 'net.ipv4.ip_forward=1' > /etc/sysctl.d/99-aec-forward.conf
BRIDGE=dnah-br0
SUBNET=10.42.0.0/16
HOST_IP=10.42.0.1
EXT_IF=$(ip -o route get 1.1.1.1 | awk '{for(i=1;i<=NF;i++) if($i=="dev") print $(i+1)}')
if ! ip link show "$BRIDGE" >/dev/null 2>&1; then
  ip link add name "$BRIDGE" type bridge
  ip addr add "$HOST_IP/16" dev "$BRIDGE"
  ip link set "$BRIDGE" up
fi
nft list table inet daytonah_filter >/dev/null 2>&1 || nft add table inet daytonah_filter
nft list chain inet daytonah_filter forward >/dev/null 2>&1 || nft add chain inet daytonah_filter forward '{ type filter hook forward priority 0; policy accept; }'
nft list table inet daytonah_nat >/dev/null 2>&1 && nft delete table inet daytonah_nat
nft add table inet daytonah_nat
nft add chain inet daytonah_nat postrouting '{ type nat hook postrouting priority 100 ; }'
nft add rule inet daytonah_nat postrouting ip saddr "$SUBNET" oifname "$EXT_IF" masquerade

log "4/7 build invm-agent + host-agent"
mkdir -p /var/dnah/data/builds /etc/dnah /var/lib/daytonah
export HOME=/root GOPATH=/root/go GOMODCACHE=/root/go/pkg/mod GOCACHE=/root/.cache/go-build
mkdir -p "$GOPATH" "$GOMODCACHE" "$GOCACHE"
cd "$REPO_DIR"
(cd hosts/invm-agent && CGO_ENABLED=0 go build -o /var/dnah/data/builds/invm-agent ./cmd/invm-agent)
(cd hosts/host-agent && CGO_ENABLED=0 go build -o /usr/local/bin/host-agent ./cmd/host-agent)

# Pin api.platinum.dev to the control plane's direct IP. The public DNS goes
# through Cloudflare; routing the host-agent's command-poll / heartbeat /
# complete traffic (40 req/s sustained) through a CDN POP caused constant
# "awaiting headers" timeouts AND lost poll responses — the CP marked
# commands picked while the host never received them, so spawns hung until
# the 3-min visibility timeout (hit live 2026-06-09). Direct connection
# terminates TLS at the CP's caddy with the same LE cert; CF stays in front
# for the public internet only.
if [ -n "${PT_CP_DIRECT_IP:-}" ]; then
  CP_HOST=$(echo "$PT_API_URL" | sed -E 's|https?://([^/:]+).*|\1|')
  sed -i "/ $CP_HOST\$/d" /etc/hosts
  echo "$PT_CP_DIRECT_IP $CP_HOST" >> /etc/hosts
  log "pinned $CP_HOST -> $PT_CP_DIRECT_IP (bypassing CDN for host<->CP traffic)"
fi

log "5/7 /etc/dnah/host.env (provider tags survive reboots → host-agent re-registers w/ same provenance)"
ADMIN_TOKEN="${PT_ADMIN_TOKEN:-$PT_BOOTSTRAP_TOKEN}"
cat > /etc/dnah/host.env <<HOSTENV
CONTROL_PLANE_URL=$PT_API_URL
ADMIN_TOKEN=$ADMIN_TOKEN
REGION=$REGION
ZONE=$ZONE
PROVIDER=$PROVIDER
PROVIDER_INSTANCE_ID=$PROVIDER_INSTANCE_ID
PROVIDER_REGION=$PROVIDER_REGION
PROVIDER_ID=$PROVIDER_ID
HOSTENV
chmod 0600 /etc/dnah/host.env

log "6/7 systemd unit + start"
install -m 0644 infra/systemd/platinum-host-agent.service /etc/systemd/system/
mkdir -p /etc/systemd/system/platinum-host-agent.service.d
cat > /etc/systemd/system/platinum-host-agent.service.d/override.conf <<'OVR'
[Service]
Environment=
EnvironmentFile=/etc/dnah/host.env
OVR
systemctl daemon-reload
systemctl enable --now platinum-host-agent

# If the agent started with the bootstrap token but ADMIN_TOKEN was supplied
# separately, swap it after first /register so the agent uses the long-lived
# token from then on. (When the caller passes ADMIN_TOKEN already, this is
# a no-op — the file already had the right value.)
if [ -n "${PT_ADMIN_TOKEN:-}" ] && [ "$PT_ADMIN_TOKEN" != "$PT_BOOTSTRAP_TOKEN" ]; then
  sleep 3
  sed -i "s|^ADMIN_TOKEN=.*|ADMIN_TOKEN=$PT_ADMIN_TOKEN|" /etc/dnah/host.env
  systemctl restart platinum-host-agent
fi

log "7/7 tail agent logs (15s)"
sleep 4
journalctl -u platinum-host-agent --since '20 seconds ago' --no-pager | tail -20

log "done. provider=$PROVIDER instance=$PROVIDER_INSTANCE_ID region=$PROVIDER_REGION"
ls /sys/bus/pci/drivers/vfio-pci/ 2>&1 | grep '^0000:' || echo '(no vfio-pci devices — gpu_total=0)'
