#!/usr/bin/env bash

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DEPLOY="$ROOT/infra/deploy-hosts.sh"

line_of() {
  grep -nF "$1" "$DEPLOY" | head -1 | cut -d: -f1
}

ensure_line="$(line_of 'sudo /opt/platinum/infra/scripts/ensure-host-netfilter.sh')"
first_restart_line="$(grep -nF 'sudo systemctl restart platinum-host-agent' "$DEPLOY" | sed -n '1p' | cut -d: -f1)"
promote_line="$(line_of 'sudo /opt/platinum/infra/scripts/promote-host-secret-carrier.sh')"
second_restart_line="$(grep -nF 'sudo systemctl restart platinum-host-agent' "$DEPLOY" | sed -n '2p' | cut -d: -f1)"

[ "$ensure_line" -lt "$first_restart_line" ]
[ "$first_restart_line" -lt "$promote_line" ]
[ "$promote_line" -lt "$second_restart_line" ]
[ "$(grep -cF 'sudo systemctl restart platinum-host-agent' "$DEPLOY")" -eq 2 ]
grep -Fq 'anti-spoof armed (mode=enforce)' "$DEPLOY"
grep -Fq 'secret-carrier restart collapsed VM count' "$DEPLOY"

printf 'deploy-hosts-secret-carrier: pass\n'
