#!/usr/bin/env bash
# Roll the latest /opt/platinum/ + dist/{host,invm}-agent onto every host.
# Run from the operator's laptop AFTER `infra/deploy-bundle.sh` has updated
# the CP — this is the second half of a full code roll.
#
# Why this is separate from deploy-bundle.sh:
#   - deploy-bundle.sh syncs to the CP only.
#   - Anything the host runs locally — template-from-docker.sh,
#     /var/dnah/data/builds/invm-agent — needs a separate push.
#   - Without this, fixes like "/tmp tmpfs in dnah-init" sit dormant on CP
#     while every template rebuild bakes the OLD wrapper.
#
# Why rsync from the operator's laptop (not from CP):
#   - The operator's ~/.ssh/config has aliases (`dnah-h1`, `dnah-h2`, …)
#     with the right IdentityFile per host. CP→host SSH isn't wired up.
#   - The CP also doesn't have the latest dirty bits an operator may want
#     to test before merging; rsync from their working tree is the canonical
#     "this is what's on prod" check.
#
# Usage:
#   infra/deploy-hosts.sh                    # every host alias matching dnah-h*
#   infra/deploy-hosts.sh dnah-h1 dnah-h2    # explicit subset
#
# Resolution:
#   - With no args: discovers from `~/.ssh/config` (any Host alias matching
#     ^dnah-h[0-9]+$).
#   - With args: uses them as ssh aliases verbatim.
#
# Idempotent. Re-running on an up-to-date host is a fast rsync no-op.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT"

log() { printf "\033[36m▶ %s\033[0m\n" "$*"; }
ok()  { printf "\033[32m✓ %s\033[0m\n" "$*"; }
warn(){ printf "\033[33m! %s\033[0m\n" "$*"; }

# Auto-discover host aliases from ssh config if no args given.
if [ "$#" -gt 0 ]; then
  HOSTS=("$@")
else
  mapfile -t HOSTS < <(grep -E '^Host dnah-h[0-9]+' ~/.ssh/config 2>/dev/null \
    | awk '{print $2}' | sort -u)
fi
[ "${#HOSTS[@]}" -gt 0 ] || { echo "no dnah-h* hosts in ~/.ssh/config (or no args given)"; exit 1; }
log "rolling ${#HOSTS[@]} host(s): ${HOSTS[*]}"

# Pre-flight: dist binaries must be the linux/amd64 ones that
# deploy-bundle.sh built. If they're missing or wrong-arch, refuse —
# shipping a Darwin binary to a Linux host is the kind of silent failure
# we want loud.
[ -x dist/host-agent ] && [ -x dist/invm-agent ] \
  || { echo "dist/{host,invm}-agent missing — run infra/deploy-bundle.sh first"; exit 2; }
file dist/host-agent | grep -q "ELF.*x86-64" \
  || { echo "dist/host-agent is not linux/amd64 — run infra/deploy-bundle.sh first"; exit 2; }

for H in "${HOSTS[@]}"; do
  echo "▶▶ $H"
  rsync -aqz --delete \
    --exclude '.git/' \
    --exclude 'node_modules/' \
    --exclude 'apps/web/.next/' \
    --exclude '*.log' \
    --exclude 'reports/' \
    --exclude 'verify/' \
    "$REPO_ROOT/" "$H:/tmp/pt-staging/" \
    || { warn "$H rsync FAILED — skipping"; continue; }
  ssh "$H" "
    set -e
    sudo rsync -aq \
      --filter='protect node_modules' \
      --filter='protect dist' \
      /tmp/pt-staging/ /opt/platinum/
    # Install from /tmp/pt-staging/dist, NOT /opt/platinum/dist. The rsync
    # above carries --filter='protect dist' (to avoid wiping host-side dist
    # cruft), which also means /opt/platinum/dist stays at whatever was
    # there last — the freshly-built laptop binaries land in /tmp/pt-staging
    # only. Reading from there is the only way the new binaries actually
    # ship to the host.
    if [ -s /tmp/pt-staging/dist/invm-agent ]; then
      sudo install -m 0755 /tmp/pt-staging/dist/invm-agent /var/dnah/data/builds/invm-agent
    fi
    # The systemd unit ExecStart=/usr/local/bin/host-agent — must refresh
    # in lockstep with the source tree under /opt/platinum, otherwise the
    # running daemon stays on an older build (silent drift) while every
    # template rebuild bakes the new invm-agent into the rootfs.
    if [ -s /tmp/pt-staging/dist/host-agent ]; then
      sudo install -m 0755 /tmp/pt-staging/dist/host-agent /usr/local/bin/host-agent
    fi
    # Loud assertion: the tmpfs fix is actually present in the template
    # build scripts. If count==0 this host will bake the old wrapper.
    tmpfs_a=\$(sudo grep -c 'mount -t tmpfs -o size=50' /opt/platinum/infra/scripts/template-from-docker.sh)
    tmpfs_b=\$(sudo grep -c 'mount -t tmpfs -o size=50' /opt/platinum/infra/scripts/build-guest-rootfs.sh)
    echo \"    tmpfs in template-from-docker.sh: \$tmpfs_a\"
    echo \"    tmpfs in build-guest-rootfs.sh:  \$tmpfs_b\"
    sudo rm -rf /tmp/pt-staging
    sudo systemctl restart platinum-host-agent
    sleep 2
    sudo systemctl is-active platinum-host-agent && echo '    host-agent active'
  " || warn "$H ssh action FAILED"
  echo
done

ok "deploy-hosts.sh complete"
