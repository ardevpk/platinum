#!/usr/bin/env bash
# THE APT PROXY ON THIS HOST (apt-cacher-ng).
#
# A pull-through cache of the public Ubuntu and Debian archives for the runner
# VMs on this host, listening on the sandbox bridge (10.42.0.1:3142), so the
# packages every job installs come from the host's disk instead of crossing
# the uplink again. Opt-in: only hosts that run runner VMs need it, and
# install-runner-cache.sh runs this with PT_APT_PROXY=1.
#
#   install-apt-proxy.sh                 install or update, then (re)start it
#   install-apt-proxy.sh --firewall      the host input rule only (the unit's ExecStartPre)
#   install-apt-proxy.sh --print-config  the apt-cacher-ng settings this installs
#
# Runner VMs use it when runners.caches.aptProxy is http://10.42.0.1:3142 on the
# control plane (runners/caches.ts, run-job.sh ci_apt_proxy): each apt run asks
# for it, and goes directly whenever it does not answer.
#
# What it serves: ForceManaged, so only the archives apt-cacher-ng knows
# (archive.ubuntu.com and its mirrors, security.ubuntu.com, deb.debian.org and
# its mirrors), never an arbitrary URL; no CONNECT tunnels (PassThroughPattern
# matches nothing), so https:// sources go directly from the VM. Every file is
# fetched by the proxy itself and apt checks each one against the archive's
# signed index, so a guest cannot put content in the cache for another.
#
# Disk: the cache lives in /var/platinum/data/apt-cacher-ng; apt-cacher-ng's
# daily expiry (cron.daily) removes files the archives no longer list.
#
# Guests reach the port only through two input chains, and both are opened:
#   - pt_guest_in (host-agent): PT_GUEST_HOST_TCP_PORTS in host.env gets 3142.
#     The agent reads it at start: restart it once after the first install.
#   - the host's own input chain (01-bootstrap.sh), where it exists: one tagged
#     rule for the bridge subnet, re-asserted on every start of the unit.
set -euo pipefail

MODE="${1:-install}"
NFT="${PT_NFT_BIN:-nft}"
HOST_ENV="${PT_HOST_ENV:-/etc/platinum/host.env}"
CONF_DIR="${PT_APT_PROXY_CONF_DIR:-/etc/apt-cacher-ng}"
UNIT_DIR="${PT_SYSTEMD_DIR:-/etc/systemd/system}"
SYSTEMCTL="${PT_SYSTEMCTL_BIN:-systemctl}"
PORT="${PT_APT_PROXY_PORT:-3142}"
DATA_DIR="/var/platinum/data/apt-cacher-ng"
BRIDGE="pt-br0"
BRIDGE_IP="10.42.0.1"
SUBNET="10.42.0.0/16"
TAG="pt-apt-proxy"
log() { echo "install-apt-proxy: $*"; }

if ! [[ "$PORT" =~ ^[0-9]{2,5}$ ]] || (( PORT < 1024 || PORT > 65535 )); then
  echo "install-apt-proxy: PT_APT_PROXY_PORT must be 1024-65535, got '$PORT'" >&2; exit 2
fi

config() {
  cat <<CONF
# Platinum (infra/scripts/install-apt-proxy.sh): the runner VMs' apt proxy.
CacheDir: $DATA_DIR
BindAddress: $BRIDGE_IP
Port: $PORT
# Only the archives apt-cacher-ng knows, never an arbitrary URL, and no CONNECT.
ForceManaged: 1
PassThroughPattern: ^\$
# security.ubuntu.com is in none of the stock Ubuntu mirror lists.
Remap-ubusec: security.ubuntu.com/ubuntu ; security.ubuntu.com/ubuntu
# Files the archives stopped listing go after 4 days.
ExThreshold: 4
CONF
}

# The host's input chain: accept new connections from the guest subnet on the
# bridge to the proxy port, ahead of the chain's closing drop. No chain:
# inbound is not filtered by it here, nothing to open.
firewall() {
  local listing
  if ! listing="$("$NFT" -a list chain inet platinum_filter input 2>/dev/null)"; then
    log "no inet platinum_filter input chain: nothing to open"; return 0
  fi
  if grep -F "comment \"$TAG\"" <<<"$listing" | grep -Fq "tcp dport $PORT "; then
    log "input already accepts tcp $PORT from $SUBNET on $BRIDGE"; return 0
  fi
  # A stale rule (another port) goes first.
  while read -r handle; do
    [ -n "$handle" ] && "$NFT" delete rule inet platinum_filter input handle "$handle"
  done < <(grep -F "comment \"$TAG\"" <<<"$listing" | sed -n 's/.*# handle \([0-9][0-9]*\).*/\1/p')
  "$NFT" insert rule inet platinum_filter input iifname "$BRIDGE" ip saddr "$SUBNET" tcp dport "$PORT" ct state new accept comment "\"$TAG\""
  log "input now accepts tcp $PORT from $SUBNET on $BRIDGE"
}

# pt_guest_in: the port joins PT_GUEST_HOST_TCP_PORTS, whatever else is there.
guest_ports() {
  [ -f "$HOST_ENV" ] || { log "no $HOST_ENV: not a Platinum host?"; return 1; }
  local cur
  cur="$(sed -n 's/^PT_GUEST_HOST_TCP_PORTS=//p' "$HOST_ENV" | tail -1)"
  if tr ',' '\n' <<<"$cur" | tr -d ' ' | grep -qx "$PORT"; then
    log "host.env already offers tcp $PORT to guests"; return 0
  fi
  local next="${cur:+$cur,}$PORT"
  if grep -q '^PT_GUEST_HOST_TCP_PORTS=' "$HOST_ENV"; then
    sed -i "s/^PT_GUEST_HOST_TCP_PORTS=.*/PT_GUEST_HOST_TCP_PORTS=$next/" "$HOST_ENV"
  else
    echo "PT_GUEST_HOST_TCP_PORTS=$next" >> "$HOST_ENV"
  fi
  log "host.env PT_GUEST_HOST_TCP_PORTS=$next: restart platinum-host-agent once for its guest input chain to offer it"
}

package() {
  if dpkg -s apt-cacher-ng >/dev/null 2>&1; then log "apt-cacher-ng already installed"; return 0; fi
  # No tunnel for https:// (CONNECT), whatever the package would ask.
  echo "apt-cacher-ng apt-cacher-ng/tunnelenable boolean false" | debconf-set-selections
  DEBIAN_FRONTEND=noninteractive apt-get install -y -q apt-cacher-ng
}

files() {
  install -d -m 0755 "$CONF_DIR"
  config > "$CONF_DIR/zz-platinum.conf.new" && chmod 0644 "$CONF_DIR/zz-platinum.conf.new" && mv -f "$CONF_DIR/zz-platinum.conf.new" "$CONF_DIR/zz-platinum.conf"
  install -d -o apt-cacher-ng -g apt-cacher-ng -m 0750 "$DATA_DIR"
  # /var/platinum is the platinum group's only; the bridge comes up with platinum-network.
  install -d -m 0755 "$UNIT_DIR/apt-cacher-ng.service.d"
  cat > "$UNIT_DIR/apt-cacher-ng.service.d/platinum.conf" <<UNIT
[Unit]
After=platinum-network.service
[Service]
SupplementaryGroups=platinum
ExecStartPre=+/bin/bash /opt/platinum/infra/scripts/install-apt-proxy.sh --firewall
Restart=on-failure
RestartSec=5
UNIT
  "$SYSTEMCTL" daemon-reload
}

case "$MODE" in
  --firewall) firewall ;;
  --print-config) config ;;
  install)
    package; files; guest_ports
    "$SYSTEMCTL" enable apt-cacher-ng
    "$SYSTEMCTL" restart apt-cacher-ng
    log "installed; health: curl -s -o /dev/null -w '%{http_code}' http://$BRIDGE_IP:$PORT/acng-report.html ; control plane: runners.caches.aptProxy = http://$BRIDGE_IP:$PORT" ;;
  *) echo "usage: install-apt-proxy.sh [--firewall|--print-config]" >&2; exit 2 ;;
esac
