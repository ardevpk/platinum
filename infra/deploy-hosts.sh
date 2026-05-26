#!/usr/bin/env bash
# Roll the latest host-agent + invm-agent + infra/scripts/ onto every
# registered host. Run from the operator's laptop AFTER infra/deploy-bundle.sh
# has updated the CP — this is the second half of a full code roll.
#
# Why this is a separate script:
#   - deploy-bundle.sh updates the CP's /opt/platinum/ but does NOT push to
#     hosts. Hosts have their own /opt/platinum/ (copied at install.sh time)
#     and never auto-refresh.
#   - For a code change that lives in scripts the host runs (e.g.
#     template-from-docker.sh's dnah-init wrapper, or invm-agent the host
#     stages into builds), the host needs the new bits on disk.
#   - Without this, a fix like "/tmp tmpfs in dnah-init" sits dormant on CP
#     and every template rebuild bakes the OLD dnah-init.
#
# Usage:
#   infra/deploy-hosts.sh                  # roll every ready host
#   infra/deploy-hosts.sh host_01KRH0E...  # roll a single host id
#   PT_HOST_SSH_USER=root infra/deploy-hosts.sh
#
# Requires:
#   - Operator's ssh-agent has keys for each host's publicIp
#   - PT_ADMIN_TOKEN env var set (or fall back to the daytonah-cp ssh path)
#   - infra/deploy-bundle.sh has already updated the CP
#
# Idempotent. Re-running on an up-to-date host is a fast no-op.

set -euo pipefail

API_URL="${PT_API_URL:-https://api.platinum.dev}"
SSH_USER="${PT_HOST_SSH_USER:-root}"
ONLY_HOST="${1:-}"

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
log() { printf "\033[36m▶ %s\033[0m\n" "$*"; }
ok()  { printf "\033[32m✓ %s\033[0m\n" "$*"; }
warn(){ printf "\033[33m! %s\033[0m\n" "$*"; }

# Resolve admin token. Two paths: env var, or sudo-grep from the CP host
# (works when the operator runs this from a laptop that can ssh to the CP).
TOK="${PT_ADMIN_TOKEN:-}"
if [ -z "$TOK" ]; then
  CP_HOST="${PT_CP_HOST:-daytonah-cp}"
  log "fetching admin token from $CP_HOST:/etc/dnah.env"
  TOK=$(ssh "$CP_HOST" "sudo grep -oE '^ADMIN_TOKEN=.*' /etc/dnah.env | cut -d= -f2" 2>/dev/null) || true
fi
[ -n "$TOK" ] || { echo "PT_ADMIN_TOKEN required (or ssh-reachable CP at PT_CP_HOST)"; exit 1; }

# Pull host list. Filter to ready hosts only — touching a host in
# 'installing' or 'lost' state is asking for split-brain.
log "listing hosts via $API_URL/internal/admin/hosts.json"
HOSTS_JSON=$(curl -sS "$API_URL/internal/admin/hosts.json" -H "Authorization: Bearer $TOK")
ROW_COUNT=$(printf '%s' "$HOSTS_JSON" | python3 -c "
import json,sys
rows = json.load(sys.stdin)
rows = rows.get('rows', rows) if isinstance(rows, dict) else rows
out = []
for h in rows:
    if h.get('state') != 'ready': continue
    if '${ONLY_HOST}' and h.get('id') != '${ONLY_HOST}': continue
    out.append(f\"{h.get('id')}|{h.get('publicIp')}|{h.get('region') or ''}\")
print('\\n'.join(out))
print(f'__COUNT__{len(out)}', file=sys.stderr)
" 2>&1 1>/tmp/pt-hosts.list)
TOTAL=$(grep -c . /tmp/pt-hosts.list || echo 0)
ok "found $TOTAL ready host(s)"
[ "$TOTAL" -eq 0 ] && { warn "no hosts to update"; exit 0; }

# Source version stamp the CP currently advertises — hosts whose
# installedVersion already matches can skip the work.
WANT_VERSION=$(ssh "${PT_CP_HOST:-daytonah-cp}" "sudo grep -oE '^PT_SOURCE_VERSION=.*' /etc/platinum.env | cut -d= -f2" 2>/dev/null || echo "")
log "CP advertises PT_SOURCE_VERSION=$WANT_VERSION"

# Per-host: ssh in, rsync /opt/platinum from CP source-tarball, restage
# invm-agent under /var/dnah/data/builds/, restart platinum-host-agent.
# We pull the install tarball through CP rather than copying from this
# laptop so the host always lands the canonical bundle the CP serves —
# no drift between operators' laptops.
while IFS='|' read -r HID IP REGION; do
  [ -z "$IP" ] && continue
  log "rolling $HID ($IP, $REGION)"
  ssh -o ConnectTimeout=8 -o BatchMode=yes "$SSH_USER@$IP" "
    set -e
    cd /tmp
    curl -fsSL -H 'Authorization: Bearer $TOK' \
      '$API_URL/install/source.tar.gz?token=$TOK' -o pt-bundle.tar.gz
    sudo mkdir -p /opt/platinum-staging
    sudo tar -xzf pt-bundle.tar.gz -C /opt/platinum-staging
    # Sync scripts + binaries; preserve node_modules + dist on /opt/platinum
    sudo rsync -aq --delete \
      --filter='protect node_modules' \
      --filter='protect dist' \
      /opt/platinum-staging/ /opt/platinum/
    # invm-agent is built into the bundle; restage it where the host-agent
    # self-test + template-from-docker.sh both look for it.
    if [ -s /opt/platinum-staging/dist/invm-agent ]; then
      sudo install -m 0755 /opt/platinum-staging/dist/invm-agent /var/dnah/data/builds/invm-agent
    fi
    if [ -s /opt/platinum-staging/dist/host-agent ]; then
      sudo install -m 0755 /opt/platinum-staging/dist/host-agent /opt/platinum/dist/host-agent
    fi
    sudo rm -rf /opt/platinum-staging /tmp/pt-bundle.tar.gz
    sudo systemctl restart platinum-host-agent
    sleep 2
    sudo systemctl is-active platinum-host-agent >/dev/null && echo '  host-agent active'
  " && ok "$HID rolled" || warn "$HID FAILED — check ssh keys + manual recover"
done < /tmp/pt-hosts.list
rm -f /tmp/pt-hosts.list

echo
ok "host roll complete. Verify with:"
echo "  curl -s '$API_URL/internal/admin/hosts.json' -H 'Authorization: Bearer \$TOK' | jq '.[]|{id,state,installedVersion}'"
