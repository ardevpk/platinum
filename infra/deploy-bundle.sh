#!/usr/bin/env bash
# Build + ship the host install bundle to a control plane.
#
# Run from the repo root, on the operator's laptop:
#
#   infra/deploy-bundle.sh dnah-cp                # default: rebuild + push
#   PT_NO_BUILD=1 infra/deploy-bundle.sh dnah-cp  # reuse existing dist/
#
# What it does:
#   1. Builds host-agent + invm-agent for linux/amd64 via docker (reproducible)
#   2. scp's the binaries + the live source tree to <cp-host>:/opt/platinum/
#   3. Sets PT_SOURCE_VERSION=git:<short-sha> on the CP so /install/source.tar.gz
#      responses (and the VERSION shipped to new hosts) carry a real version
#   4. Zero-downtime blue-green swap of the control plane (infra/cp-swap.sh)
#
# Idempotent. Safe to re-run.

set -euo pipefail

CP_HOST="${1:?usage: $0 <cp-ssh-host>}"
REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT"

log() { printf "\033[36m▶ %s\033[0m\n" "$*"; }
ok()  { printf "\033[32m✓ %s\033[0m\n" "$*"; }

# Resolve a version string. Prefer the dirty-suffix git description so a
# bundle built from uncommitted changes is identifiable as such.
SHA=$(git rev-parse --short=12 HEAD 2>/dev/null || echo "unknown")
DIRTY=""
if [ -n "$(git status --porcelain 2>/dev/null | head -1)" ]; then DIRTY="-dirty"; fi
VERSION="git:${SHA}${DIRTY}"
log "deploying $VERSION → $CP_HOST"

# 1. Build binaries (skip with PT_NO_BUILD=1 if dist/ is already current)
if [ "${PT_NO_BUILD:-0}" != "1" ]; then
  log "building host-agent + invm-agent (linux/amd64, statically linked)"
  mkdir -p dist
  docker run --rm \
    -v "$REPO_ROOT":/src -w /src \
    -e GOCACHE=/tmp/gocache -e GOPATH=/tmp/go \
    -e CGO_ENABLED=0 -e GOOS=linux -e GOARCH=amd64 \
    golang:1.22 bash -c "
      cd hosts/host-agent && go build -ldflags='-s -w -X main.agentVersion=$VERSION' -o /src/dist/host-agent ./cmd/host-agent
      cd /src/hosts/invm-agent && go build -ldflags='-s -w' -o /src/dist/invm-agent ./cmd/invm-agent
      cd /src/hosts/dnah-ka && go build -ldflags='-s -w' -o /src/dist/dnah-ka .
    " 2>&1 | tail -3
  ok "built host-agent ($(stat -f%z dist/host-agent 2>/dev/null || stat -c%s dist/host-agent) bytes)"
  ok "built invm-agent ($(stat -f%z dist/invm-agent 2>/dev/null || stat -c%s dist/invm-agent) bytes)"
  ok "built dnah-ka ($(stat -f%z dist/dnah-ka 2>/dev/null || stat -c%s dist/dnah-ka) bytes)"
fi

# 2. Stage source + binaries on the CP
log "staging tree → $CP_HOST:/tmp/platinum-deploy/"
ssh "$CP_HOST" 'mkdir -p /tmp/platinum-deploy' >/dev/null
rsync -aqz \
  --exclude '.git/' \
  --exclude 'node_modules/' \
  --exclude '*.linux-amd64' \
  --exclude 'host-agent.linux-amd64' \
  "$REPO_ROOT/" "$CP_HOST:/tmp/platinum-deploy/"

# 3. Swap into place via sudo. The rsync-into-/opt/platinum keeps the dest's
# node_modules (we use --filter 'protect') because installing node deps on
# every deploy adds 5+ s and a network round-trip we don't need when
# package.json hasn't changed. If it HAS changed, we run `bun install`
# explicitly below.
log "installing on $CP_HOST"
ssh "$CP_HOST" "sudo -n bash -s" <<EOF
set -e
mkdir -p /opt/platinum/dist
# --filter 'protect node_modules' tells rsync NOT to delete node_modules
# on the destination even though they're not in the source (we excluded
# them in stage 2). Without this, --delete + --exclude=node_modules wipes
# the dest's modules and Bun fails to start with "Cannot find package …".
rsync -aq --delete \
  --filter 'protect node_modules' \
  --filter 'protect dist' \
  /tmp/platinum-deploy/ /opt/platinum/
# Host-agent binaries are only present when built (PT_NO_BUILD unset, or a prior
# local build). A CP-only deploy (e.g. CI checkout with no dist/) ships no
# binaries — keep the CP's existing ones (rsync '--filter protect dist' above
# already preserved them) instead of failing the install. Host binaries are
# rolled to hosts separately via deploy-hosts.sh.
if [ -s /tmp/platinum-deploy/dist/host-agent ]; then
  install -m 0755 /tmp/platinum-deploy/dist/host-agent /opt/platinum/dist/host-agent
else
  echo "  (no host-agent in bundle — keeping existing; CP-only deploy)"
fi
if [ -s /tmp/platinum-deploy/dist/invm-agent ]; then
  install -m 0755 /tmp/platinum-deploy/dist/invm-agent /opt/platinum/dist/invm-agent
fi
# vmlinux: optional in operator's local dist/. When present it bundles into
# /install/source.tar.gz so fresh hosts get the canonical guest kernel
# without depending on a public mirror (azureedge has 404'd). The --filter
# 'protect dist' rsync above means new files in dist/ don't sync — install
# it explicitly here so a re-deploy refreshes it.
if [ -s /tmp/platinum-deploy/dist/vmlinux ]; then
  install -m 0644 /tmp/platinum-deploy/dist/vmlinux /opt/platinum/dist/vmlinux
fi

# Reinstall node deps only if package.json changed (lockfile equality).
if [ ! -d /opt/platinum/apps/api/node_modules ] || \\
   [ /opt/platinum/apps/api/package.json -nt /opt/platinum/apps/api/node_modules ]; then
  cd /opt/platinum/apps/api && /root/.bun/bin/bun install >/dev/null
fi

# Patch /etc/platinum.env: set or update PT_SOURCE_VERSION.
sed -i '/^PT_SOURCE_VERSION=/d' /etc/platinum.env
echo "PT_SOURCE_VERSION=$VERSION" >> /etc/platinum.env

# Zero-downtime blue-green deploy (SO_REUSEPORT). Install/refresh the templated
# unit, cap the DB pool so two colors fit under PG max_connections during the
# overlap, then run the swap (brings up the new color, health-gates it on its
# private port, drains the old — never unbinds :3000). Auto-rollback inside.
install -m 0644 /opt/platinum/infra/systemd/platinum-control-plane@.service \
  /etc/systemd/system/platinum-control-plane@.service
systemctl daemon-reload
grep -q '^PT_DB_POOL_MAX=' /etc/platinum.env || echo 'PT_DB_POOL_MAX=40' >> /etc/platinum.env
bash /opt/platinum/infra/cp-swap.sh
EOF
ok "deployed $VERSION to $CP_HOST"

# 4. Verify the bundle endpoint reports the new version. Best-effort ONLY — the
# swap already succeeded above; a flaky probe here must NOT fail the deploy.
# `|| true` keeps `set -e`/pipefail from aborting when the grep finds nothing
# (CDN timing / transient) — the swap's own health gate is the real gate.
log "verifying"
# Actual probe — assume api.platinum.dev since that's where CP serves
SEEN=$(curl -sS -I "https://api.platinum.dev/install/source.tar.gz?token=invalid" 2>&1 | grep -i x-platinum-version | awk '{print $2}' | tr -d '\r' || true)
if [ -n "$SEEN" ]; then
  ok "x-platinum-version header reports: $SEEN"
else
  echo "  (couldn't probe — auth required, but CP should now be on $VERSION)"
fi
