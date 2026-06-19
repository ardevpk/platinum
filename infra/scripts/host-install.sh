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
# Split-box (separate CP box — the production layout): also pass
#   PT_VSOCK_RPC=1 \
#   PT_VSOCK_RPC_TOKEN=<same value as the CP's PT_VSOCK_PROXY_TOKEN> \
#   PT_CP_IP=<control-plane public IP>          # nft-allowlists :18048 to it
# and this script auto-generates the vsock-rpc TLS cert (ECDSA P-256, CA:TRUE —
# the one footgun that silently excludes a host from scheduling), turns on the
# :18048 proxy, firewalls it to the CP, and prints the cert + the exact command
# to register it in the CP's PT_VSOCK_PROXY_CA bundle. See docs/prod-bringup-runbook.md.
#
# Idempotent: re-runs cleanly on an already-installed host (apt-get is a no-op,
# host-agent build replaces the binary, systemd unit is rewritten, host-agent
# re-registers under the same host_id from /var/lib/platinum/host-id).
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
# Split-box deploys (the prod layout, CP on its own box) turn on the :18048
# vsock-rpc proxy. Default OFF so single-box installs are unchanged.
PT_VSOCK_RPC="${PT_VSOCK_RPC:-0}"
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

log "1/7 apt deps (go, virtiofsd, nft, qemu, podman, zstd, build deps)"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
# podman + zstd are LOAD-BEARING for the self-test, not optional: template builds
# shell out to podman (pull/extract OCI images) and zstd decompresses the guest
# kernel's .ko.zst modules before mkfs — without zstd the rootfs ships compressed
# .ko's, pt-init's insmod of vsock silently fails, and every first spawn dies
# "in-VM agent didn't respond". A host missing either stays in 'verifying'.
# netavark + aardvark-dns: podman's network stack. They're only RECOMMENDS of
# podman, so --no-install-recommends skips them — then `podman run` (used to build
# the CH fork) fails "could not find netavark" and the build can't fetch crates.
# List them explicitly so the CH build works on a truly fresh host.
apt-get install -y -q --no-install-recommends \
  golang-1.22 virtiofsd nftables qemu-utils podman netavark aardvark-dns zstd \
  e2fsprogs xfsprogs xfsdump bridge-utils iproute2 jq \
  build-essential ca-certificates curl unzip 2>&1 | tail -3
[ -x /usr/lib/go-1.22/bin/go ] && ln -sf /usr/lib/go-1.22/bin/go /usr/local/bin/go
ln -sf /usr/libexec/virtiofsd /usr/local/bin/virtiofsd 2>/dev/null || true
go version
virtiofsd --version | head -1

log "2/7 Cloud Hypervisor — Platinum FORK (kortix-ai/cloud-hypervisor @ v52.0-uffd-resnap-fix)"
# We run OUR fork, NOT upstream: it carries the net.rs RX-stall fix (load-bearing
# for snapshot-restore — without it ~35% of restored-VM connections hang) plus the
# tsc/prefault migration fixes, on top of v52.0 (v52 fixes the v51.1 vsock-boot
# regression). infra/ch/install.sh builds it reproducibly via build-patched-ch.sh
# (podman → cargo; clones the fork branch; ~5-10 min) and falls back to an upstream
# v52.0 DOWNLOAD (boots vsock, lacks the RX patch) only if the build can't run.
# Idempotent via a provenance marker: install.sh stamps /var/platinum/data/builds/.ch-fork
# after installing OUR fork. We rebuild only if that marker is missing or CH isn't v52
# — so a host can never silently keep an un-forked CH (the fork reports plain v52.0.0,
# indistinguishable from upstream by --version, which is exactly why we use a marker).
if [ ! -f /var/platinum/data/builds/.ch-fork ] || ! /usr/local/bin/cloud-hypervisor --version 2>&1 | grep -q v52; then
  bash "$REPO_DIR/infra/ch/install.sh"
fi
cloud-hypervisor --version

log "3/7 IP forward + bridge/NAT (matches infra/03-network.sh, no .service unit)"
sysctl -wq net.ipv4.ip_forward=1
echo 'net.ipv4.ip_forward=1' > /etc/sysctl.d/99-aec-forward.conf
BRIDGE=pt-br0
SUBNET=10.42.0.0/16
HOST_IP=10.42.0.1
EXT_IF=$(ip -o route get 1.1.1.1 | awk '{for(i=1;i<=NF;i++) if($i=="dev") print $(i+1)}')
if ! ip link show "$BRIDGE" >/dev/null 2>&1; then
  ip link add name "$BRIDGE" type bridge
  ip addr add "$HOST_IP/16" dev "$BRIDGE"
  ip link set "$BRIDGE" up
fi
nft list table inet platinum_filter >/dev/null 2>&1 || nft add table inet platinum_filter
nft list chain inet platinum_filter forward >/dev/null 2>&1 || nft add chain inet platinum_filter forward '{ type filter hook forward priority 0; policy accept; }'
nft list table inet platinum_nat >/dev/null 2>&1 && nft delete table inet platinum_nat
nft add table inet platinum_nat
nft add chain inet platinum_nat postrouting '{ type nat hook postrouting priority 100 ; }'
nft add rule inet platinum_nat postrouting ip saddr "$SUBNET" oifname "$EXT_IF" masquerade

log "4/7 build invm-agent + host-agent"
mkdir -p /var/platinum/data/builds /etc/platinum /var/lib/platinum
export HOME=/root GOPATH=/root/go GOMODCACHE=/root/go/pkg/mod GOCACHE=/root/.cache/go-build
mkdir -p "$GOPATH" "$GOMODCACHE" "$GOCACHE"
cd "$REPO_DIR"
(cd hosts/invm-agent && CGO_ENABLED=0 go build -o /var/platinum/data/builds/invm-agent ./cmd/invm-agent)
(cd hosts/host-agent && CGO_ENABLED=0 go build -o /usr/local/bin/host-agent ./cmd/host-agent)

# Guest kernel. The host-agent self-test refuses to go 'ready' without it, so
# fetch it HERE (was missing → every fresh host stuck in 'verifying'). Default =
# the host's own /boot/vmlinuz bzImage (deterministic, CH-bootable, modules match
# — see get-vmlinux.sh). A multi-host fleet should instead pin ONE kver via
# KERNEL_URL / the two-arg mode so snapshots are portable across hosts.
bash "$REPO_DIR/infra/scripts/get-vmlinux.sh" /var/platinum/data/templates/_kernel/vmlinux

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

# ── Split-box only: vsock-rpc TLS cert (CA:TRUE) + :18048 proxy ───────────────
# The cert MUST be self-signed with basicConstraints=critical,CA:TRUE — the CP
# pins each host cert as its own trust anchor, and a CA:FALSE cert is rejected
# (x509 self-signed-certificate), SILENTLY excluding the host from scheduling.
# That bug (waw-3) cost ~3 weeks; generating the cert here removes the chance of
# a hand-rolled openssl forgetting the flag. ECDSA P-256 — Bun's TLS client
# rejects ed25519. SAN binds the cert to this host's public IP.
VSOCK_CERT=/etc/platinum/tls/host-vsock.crt
VSOCK_KEY=/etc/platinum/tls/host-vsock.key
if [ "$PT_VSOCK_RPC" = "1" ]; then
  : "${PT_VSOCK_RPC_TOKEN:?split-box (PT_VSOCK_RPC=1) needs PT_VSOCK_RPC_TOKEN — must equal the CP PT_VSOCK_PROXY_TOKEN}"
  : "${PT_CP_IP:?split-box needs PT_CP_IP — the control-plane IP allowed to reach :18048}"
  log "4.5/7 vsock-rpc TLS cert (CA:TRUE) + :18048 proxy firewalled to $PT_CP_IP"
  mkdir -p /etc/platinum/tls
  if [ ! -s "$VSOCK_CERT" ] || [ ! -s "$VSOCK_KEY" ]; then
    PUBIP="${PUBLIC_IP:-$(curl -fsS --retry 3 https://api.ipify.org || echo)}"
    [ -n "$PUBIP" ] || { echo "could not determine public IP for the cert SAN — set PUBLIC_IP"; exit 1; }
    # The SAN MUST list every IP the CP might dial :18048 on — the CP verifies the
    # cert against the connection IP. When PT_INTERNAL_IP is set (private network),
    # include it too, or CP→host RPC over the private path fails
    # ERR_TLS_CERT_ALTNAME_INVALID and the host is excluded from scheduling.
    SAN="IP:$PUBIP,IP:127.0.0.1${PT_INTERNAL_IP:+,IP:$PT_INTERNAL_IP}"
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes \
      -keyout "$VSOCK_KEY" -out "$VSOCK_CERT" \
      -subj '/CN=platinum-host-vsock-proxy' \
      -addext 'basicConstraints=critical,CA:TRUE' \
      -addext "subjectAltName=$SAN" \
      -days 825
    chmod 600 "$VSOCK_KEY"; chmod 644 "$VSOCK_CERT"
    log "generated $VSOCK_CERT (CA:TRUE, SAN $SAN)"
  else
    log "vsock cert already present at $VSOCK_CERT — keeping it"
  fi
  # Lock :18048 to the CP IP only (L4 firewall — layer 1 of the proxy's
  # defence-in-depth). platinum_filter already exists (step 3). Put the rules in
  # a dedicated chain we flush each run → fully idempotent even if PT_CP_IP changed.
  nft list chain inet platinum_filter input >/dev/null 2>&1 \
    || nft add chain inet platinum_filter input '{ type filter hook input priority 0; policy accept; }'
  nft list chain inet platinum_filter vsock_rpc >/dev/null 2>&1 \
    && nft flush chain inet platinum_filter vsock_rpc \
    || nft add chain inet platinum_filter vsock_rpc
  # Insert the :18048 jump BEFORE any default-deny in the input chain. If the
  # chain already has a `ct state new drop` / `policy drop` (the generic installer
  # builds a default-deny input firewall that allows only 22/80/443/3000/8080),
  # APPENDING the jump leaves it unreachable for new conns — the CP's probe SYN is
  # dropped first → proxy_reachable=false → the host is silently excluded from
  # scheduling ("no capacity"). Insert before the drop; append only if none exists.
  if ! nft list chain inet platinum_filter input | grep -q 'jump vsock_rpc'; then
    drop_h=$(nft -a list chain inet platinum_filter input | grep -E 'ct state new.*drop|policy drop' | grep -oE 'handle [0-9]+' | awk '{print $2}' | head -1)
    if [ -n "$drop_h" ]; then
      nft insert rule inet platinum_filter input handle "$drop_h" tcp dport 18048 jump vsock_rpc
    else
      nft add rule inet platinum_filter input tcp dport 18048 jump vsock_rpc
    fi
  fi
  nft add rule inet platinum_filter vsock_rpc ip saddr "$PT_CP_IP" accept
  nft add rule inet platinum_filter vsock_rpc drop
  # Persist the LIVE ruleset (base firewall + the :18048 vsock allow) so it survives
  # a reboot. 01-bootstrap wrote a STATIC /etc/nftables.conf (base only); these vsock
  # rules are added at runtime, so without re-dumping here they're lost on reboot and
  # the host silently drops out of scheduling (proxy_reachable=false). nftables.service
  # restores /etc/nftables.conf on boot.
  { printf '#!/usr/sbin/nft -f\nflush ruleset\n'; nft list ruleset; } > /etc/nftables.conf
  chmod 600 /etc/nftables.conf
  nft -c -f /etc/nftables.conf >/dev/null 2>&1 && log "persisted nft (incl :18048) to /etc/nftables.conf" || log "WARN: /etc/nftables.conf failed validation — check before reboot"
fi

log "5/7 /etc/platinum/host.env (provider tags survive reboots → host-agent re-registers w/ same provenance)"
# The host→CP bearer. The bootstrap token (PT_BOOTSTRAP_TOKEN) is SINGLE-USE: it
# is consumed by /register, so it must not become the permanent ADMIN_TOKEN — a
# host left on a consumed bootstrap token 401s on the next /commands/poll. For
# prod always pass PT_ADMIN_TOKEN explicitly (the long-lived shared admin token);
# the bootstrap-only fallback below exists only for the self-register flow, which
# requires the sed-swap further down to replace it post-register.
ADMIN_TOKEN="${PT_ADMIN_TOKEN:-$PT_BOOTSTRAP_TOKEN}"
if [ -z "${PT_ADMIN_TOKEN:-}" ]; then
  echo "  ✓ SECURE mode: registering with the single-use bootstrap token → the CP mints a"
  echo "    per-host pt_live_ key (scope host:*, bound to this host id), the agent adopts it,"
  echo "    and this host holds NO shared cluster admin token. The :18048 surface uses the"
  echo "    dedicated PT_VSOCK_RPC_TOKEN, also not the admin token."
else
  echo "  ! PT_ADMIN_TOKEN passed — this host will hold the SHARED cluster admin token (legacy"
  echo "    fleets). Per-host keys (omit PT_ADMIN_TOKEN) are preferred: one leaked shared token"
  echo "    = whole-fleet takeover."
fi
cat > /etc/platinum/host.env <<HOSTENV
CONTROL_PLANE_URL=$PT_API_URL
ADMIN_TOKEN=$ADMIN_TOKEN
REGION=$REGION
ZONE=$ZONE
PROVIDER=$PROVIDER
PROVIDER_INSTANCE_ID=$PROVIDER_INSTANCE_ID
PROVIDER_REGION=$PROVIDER_REGION
PROVIDER_ID=$PROVIDER_ID
HOSTENV
# Private-network IP (optional). Reported on register; the CP prefers it for the
# :18048 control-plane RPC (lower latency, no public egress, isolated). Empty = the
# CP uses the public IP. For a private-net host, also point CONTROL_PLANE_URL at the
# CP's private IP so the poll/heartbeat rides the PN too.
if [ -n "${PT_INTERNAL_IP:-}" ]; then
  echo "PT_INTERNAL_IP=$PT_INTERNAL_IP" >> /etc/platinum/host.env
fi
# Split-box: wire the proxy on. PT_VSOCK_RPC_TOKEN is a DEDICATED secret (matches
# the CP's PT_VSOCK_PROXY_TOKEN) so the :18048 exec surface doesn't ride on the
# shared ADMIN_TOKEN — the host-agent prefers it over ADMIN_TOKEN for the proxy.
if [ "$PT_VSOCK_RPC" = "1" ]; then
  cat >> /etc/platinum/host.env <<HOSTENV
PT_VSOCK_RPC_LISTEN=:18048
PT_VSOCK_RPC_TLS_CERT=$VSOCK_CERT
PT_VSOCK_RPC_TLS_KEY=$VSOCK_KEY
PT_VSOCK_RPC_TOKEN=$PT_VSOCK_RPC_TOKEN
HOSTENV
fi
chmod 0600 /etc/platinum/host.env

log "6/7 systemd unit + start"
install -m 0644 infra/systemd/platinum-host-agent.service /etc/systemd/system/
mkdir -p /etc/systemd/system/platinum-host-agent.service.d
cat > /etc/systemd/system/platinum-host-agent.service.d/override.conf <<'OVR'
[Service]
Environment=
EnvironmentFile=/etc/platinum/host.env
OVR
systemctl daemon-reload
systemctl enable platinum-host-agent
# restart, NOT `enable --now`: --now only START-if-stopped, so an idempotent re-run
# (new binary built in step 4, rewritten host.env) would leave the OLD agent running
# with stale code/env. restart always applies the fresh build. KillMode=process keeps
# any live VMs alive across it (recoverRunningVMs re-adopts them).
systemctl restart platinum-host-agent

# If the agent started with the bootstrap token but ADMIN_TOKEN was supplied
# separately, swap it after first /register so the agent uses the long-lived
# token from then on. (When the caller passes ADMIN_TOKEN already, this is
# a no-op — the file already had the right value.)
if [ -n "${PT_ADMIN_TOKEN:-}" ] && [ "$PT_ADMIN_TOKEN" != "$PT_BOOTSTRAP_TOKEN" ]; then
  sleep 3
  sed -i "s|^ADMIN_TOKEN=.*|ADMIN_TOKEN=$PT_ADMIN_TOKEN|" /etc/platinum/host.env
  systemctl restart platinum-host-agent
fi

log "7/7 settle + tail agent logs"
# Settle window: step 2 just ran a 96-core cargo build of cloud-hypervisor, so the
# box is still hot (KSM scanning the build's pages, page-cache churn). The FIRST
# cold-boot sandbox can race that and its guest virtio-vsock probe runs slow. Give
# the host ~20 s to calm so the very first spawn isn't the one that eats the load.
# (Belt-and-suspenders with the host-agent's 30 s guest-ready timeout.)
sleep 20
journalctl -u platinum-host-agent --since '40 seconds ago' --no-pager | tail -20

log "done. provider=$PROVIDER instance=$PROVIDER_INSTANCE_ID region=$PROVIDER_REGION"
ls /sys/bus/pci/drivers/vfio-pci/ 2>&1 | grep '^0000:' || echo '(no vfio-pci devices — gpu_total=0)'

# Split-box: the host serves :18048 but the CP won't trust it until its cert is
# in the CP's PT_VSOCK_PROXY_CA bundle. Print the cert + the exact command so the
# operator can't forget the second half (the other source of silent exclusion).
if [ "$PT_VSOCK_RPC" = "1" ]; then
  echo
  echo "════════════════════════════════════════════════════════════════════════"
  echo " ACTION REQUIRED on the control-plane box — register this host's vsock cert"
  echo "════════════════════════════════════════════════════════════════════════"
  echo " Until you do this, the CP's :18048 reachability probe REJECTS this host"
  echo " (x509 self-signed) and the scheduler silently excludes it."
  echo
  echo " 1. Append this PEM to the CP's PT_VSOCK_PROXY_CA bundle:"
  echo "    ----------------------------------------------------------------"
  cat "$VSOCK_CERT"
  echo "    ----------------------------------------------------------------"
  echo " 2. On the CP, with the bundle path from /etc/platinum.env PT_VSOCK_PROXY_CA:"
  echo "      cat >> \$PT_VSOCK_PROXY_CA   # paste the PEM above, then Ctrl-D"
  echo "      sudo systemctl restart platinum-control-plane@<active-color>"
  echo "    (the CA bundle is read once at boot — the CP must restart to pick it up)"
  echo " 3. Confirm: within ~30s the host should flip to proxy_reachable in"
  echo "      GET /v1/admin/hosts  (and stop being excluded from scheduling)."
  echo "════════════════════════════════════════════════════════════════════════"
fi
