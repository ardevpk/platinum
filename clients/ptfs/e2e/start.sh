#!/usr/bin/env bash
# Start the local ptfs e2e stack (server.ts) in the background.
#   DB=postgres://localhost:5432/<migrated db> clients/ptfs/e2e/start.sh <state dir>
# Writes <state dir>/{server.json,server.log,server.pid,token,rotoken} (tokens 0600).
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
state=${1:?state dir}
mkdir -p "$state"
umask 077
[ -s "$state/token" ] || openssl rand -hex 16 > "$state/token"
[ -s "$state/rotoken" ] || openssl rand -hex 16 > "$state/rotoken"
rm -f "$state/server.log" "$state/server.json"
cd "$here/../../../apps/api"
PTFS_E2E_TOKEN=$(cat "$state/token") PTFS_E2E_RO_TOKEN=$(cat "$state/rotoken") DATABASE_URL=${DB:?set DB} \
  nohup bun "$here/server.ts" > "$state/server.log" 2>&1 &
echo $! > "$state/server.pid"
for _ in $(seq 1 120); do
  if grep '^{"url".*}$' "$state/server.log" > "$state/server.json" 2>/dev/null && [ -s "$state/server.json" ]; then cat "$state/server.json"; exit 0; fi
  kill -0 "$(cat "$state/server.pid")" 2>/dev/null || { cat "$state/server.log"; exit 1; }
  sleep 0.5
done
echo "the stack did not start" >&2; exit 1
