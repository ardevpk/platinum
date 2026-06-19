#!/usr/bin/env bash
# Sweep orphaned VMs on this host: cloud-hypervisor processes whose sandbox row
# is deleted (or never existed). Safe to run any time.
#
# Two kinds of orphans:
#   1. CH process running, but DB row has deleted_at IS NOT NULL → kill CH, drop TAP, rm vmdir
#   2. CH process running, but no DB row at all → same
#
# Run on the host as root.
set -uo pipefail
PSQL=${PSQL:-PGPASSWORD=devpass_change_me psql -h 127.0.0.1 -U platinum_admin -d platinum}
DATA_ROOT=${DATA_ROOT:-/var/platinum/data}

[ "$(id -u)" -eq 0 ] || { echo "must be root"; exit 1; }

echo "═══ orphan sweep ═══"
LIVE=$(eval "$PSQL" -tAc "\"SELECT id FROM sandboxes WHERE deleted_at IS NULL;\"" | sort -u)
echo "live sandbox rows: $(echo "$LIVE" | wc -l | tr -d ' ')"

reaped=0
for vmdir in "$DATA_ROOT"/vms/sbx_*; do
  [ -d "$vmdir" ] || continue
  sbx=$(basename "$vmdir")
  if ! echo "$LIVE" | grep -qx "$sbx"; then
    # find any CH process tied to this vmdir
    PID=$(pgrep -af "vms/${sbx}/" 2>/dev/null | grep cloud-hyper | awk '{print $1}' | head -1)
    if [ -n "$PID" ]; then
      echo "  killing $sbx (pid=$PID)"
      kill -9 "$PID" 2>/dev/null || true
    fi
    # Pull TAP name from api.sock config if available
    TAP=$(ch-remote --api-socket "$vmdir/api.sock" info 2>/dev/null | python3 -c 'import json,sys; d=json.load(sys.stdin); n=d.get("config",{}).get("net",[]); print(n[0]["tap"] if n else "")' 2>/dev/null || echo "")
    [ -n "$TAP" ] && ip link del dev "$TAP" 2>/dev/null
    rm -rf "$vmdir"
    reaped=$((reaped + 1))
  fi
done
echo "reaped $reaped orphan vm directories"

# Also kill any CH whose --api-socket path no longer exists (shouldn't happen if above ran)
for pid in $(pgrep -f cloud-hypervisor); do
  sock=$(ps -p "$pid" -o args= 2>/dev/null | grep -oE '\-\-api-socket\s+\S+' | awk '{print $2}')
  [ -z "$sock" ] && continue
  [ -e "$sock" ] && continue
  echo "  killing stray pid=$pid (api-socket missing)"
  kill -9 "$pid" 2>/dev/null || true
done
echo "done"
