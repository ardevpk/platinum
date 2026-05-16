#!/usr/bin/env bash
# DaytoNah host networking: bridge + NAT for sandbox VMs.
# Each sandbox gets a TAP attached to dnah-br0 (10.42.0.1/16, ~65k usable IPs).
# Outbound NAT via masquerade. IP forwarding already on (sysctl).
# Idempotent — safe to re-run.

set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "Run as root"; exit 1; }

BRIDGE=dnah-br0
SUBNET=10.42.0.0/16
HOST_IP=10.42.0.1
NETMASK=255.255.0.0

EXT_IF=$(ip -o route get 1.1.1.1 | awk '{for(i=1;i<=NF;i++) if($i=="dev") print $(i+1)}')
echo "external interface: $EXT_IF"

log() { printf "\033[36m▶\033[0m %s\n" "$*"; }
ok() { printf "\033[32m✓\033[0m %s\n" "$*"; }

log "1/4 ensure bridge $BRIDGE exists"
if ! ip link show "$BRIDGE" >/dev/null 2>&1; then
  ip link add name "$BRIDGE" type bridge
  ip link set "$BRIDGE" up
  ok "created $BRIDGE"
else
  ok "$BRIDGE already exists"
fi
# Strip any stale addresses (e.g. /24 from an older revision of this script) — VMs
# boot with dnah_mask=16, so anything else makes them unreachable until reconciled.
for stale in $(ip -o -4 addr show dev "$BRIDGE" | awk '{print $4}' | grep -v "^${HOST_IP}/16$" || true); do
  ip addr del "$stale" dev "$BRIDGE" 2>/dev/null || true
done
ip addr show dev "$BRIDGE" | grep -q "$HOST_IP/16" || ip addr add "$HOST_IP/16" dev "$BRIDGE"
ip link set "$BRIDGE" up

log "2/4 enable IPv4 forwarding"
sysctl -wq net.ipv4.ip_forward=1
sysctl -wq net.ipv4.conf.all.forwarding=1

log "3/4 nftables NAT rules (replace daytonah_nat table idempotently)"
nft list table inet daytonah_nat >/dev/null 2>&1 && nft delete table inet daytonah_nat
nft add table inet daytonah_nat
nft add chain inet daytonah_nat postrouting '{ type nat hook postrouting priority 100 ; }'
nft add chain inet daytonah_nat prerouting  '{ type nat hook prerouting priority -100 ; }'
# Masquerade outbound from sandboxes
nft add rule inet daytonah_nat postrouting ip saddr "$SUBNET" oifname "$EXT_IF" masquerade
ok "nftables NAT installed"

log "4/4 forward+filter chain (allow established + sandbox→outbound; block sandbox→sandbox cross-talk later)"
# Add forward chain into existing daytonah_filter table (if missing)
if ! nft list chain inet daytonah_filter forward 2>/dev/null | grep -q '10.42.0.0/16'; then
  nft 'flush chain inet daytonah_filter forward' 2>/dev/null || true
  nft add rule inet daytonah_filter forward ct state '{established, related}' accept
  nft add rule inet daytonah_filter forward iifname "$BRIDGE" oifname "$EXT_IF" accept
  nft add rule inet daytonah_filter forward iifname "$EXT_IF" oifname "$BRIDGE" ct state '{established, related}' accept
  # Block sandbox→sandbox by default — cross-VM L2 isolation on dnah-br0.
  # (allow same TAP traffic by accepting iifname == oifname, drop other bridge↔bridge)
  nft add rule inet daytonah_filter forward iifname "$BRIDGE" oifname "$BRIDGE" drop
fi
ok "forward chain set"

# Persist via systemd unit so it survives reboot
cat > /etc/systemd/system/daytonah-network.service << EOF
[Unit]
Description=DaytoNah host networking (bridge + NAT)
After=network-online.target nftables.service
Wants=network-online.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/local/bin/dnah-network-up
ExecStop=/usr/local/bin/dnah-network-down

[Install]
WantedBy=multi-user.target
EOF

# dnah-network-up is a self-contained script — DON'T call back into
# 03-network.sh from here because /opt/daytonah might not exist on boot
# (think: rsync deploy mid-update) and the call chain becomes brittle.
# Inline the bridge + NAT setup so the unit works as long as ip + nft are
# in the path. Idempotent (matches 03-network.sh semantics).
cat > /usr/local/bin/dnah-network-up << EOF
#!/bin/sh
set -e
BRIDGE=$BRIDGE
SUBNET=$SUBNET
HOST_IP=$HOST_IP
EXT_IF=\$(ip -o route get 1.1.1.1 | awk '{for(i=1;i<=NF;i++) if(\$i=="dev") print \$(i+1)}')
ip link show "\$BRIDGE" >/dev/null 2>&1 || { ip link add name "\$BRIDGE" type bridge; ip link set "\$BRIDGE" up; }
ip addr show dev "\$BRIDGE" | grep -q "\$HOST_IP/16" || ip addr add "\$HOST_IP/16" dev "\$BRIDGE"
ip link set "\$BRIDGE" up
sysctl -wq net.ipv4.ip_forward=1
sysctl -wq net.ipv4.conf.all.forwarding=1
nft list table inet daytonah_nat >/dev/null 2>&1 && nft delete table inet daytonah_nat
nft add table inet daytonah_nat
nft add chain inet daytonah_nat postrouting '{ type nat hook postrouting priority 100 ; }'
nft add rule  inet daytonah_nat postrouting ip saddr "\$SUBNET" oifname "\$EXT_IF" masquerade
EOF
chmod +x /usr/local/bin/dnah-network-up

cat > /usr/local/bin/dnah-network-down << EOF
#!/bin/sh
ip link delete $BRIDGE 2>/dev/null || true
nft delete table inet daytonah_nat 2>/dev/null || true
EOF
chmod +x /usr/local/bin/dnah-network-down

systemctl daemon-reload
systemctl enable daytonah-network.service >/dev/null 2>&1

ok "Done. Bridge: $BRIDGE ($HOST_IP/16), NAT via $EXT_IF, persistent across reboots."
echo ""
ip a show "$BRIDGE"
echo ""
nft list table inet daytonah_nat
