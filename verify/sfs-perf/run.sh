#!/usr/bin/env bash
# One command for the shared-volume benchmark: verify/sfs-perf/run.sh <label> [--runs N] [--only a,b] [--local-ref]
# Results land in verify/sfs-perf/results/<label>-<utc>/. See RIG.md.
set -euo pipefail
exec python3 "$(cd "$(dirname "$0")" && pwd)/run.py" "$@"
