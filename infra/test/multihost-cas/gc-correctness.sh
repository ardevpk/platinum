#!/usr/bin/env bash
# Multi-host data-layer test track — (3) GC CORRECTNESS (non-destructive).
#
# Run ON the CP (pt-cp). Calls the cas-sweep DRY-RUN and asserts the prod S3-CAS
# GC is healthy + safe: it would reclaim only a tiny fraction, never the live set,
# and deletes NOTHING. Proves the live-set computation + fail-closed guard are
# sound without ever removing a chunk.
#   ran=true · dryRun=true · freed=0 · liveManifests>0 · liveChunks>0 ·
#   orphan-fraction < MAX_ORPHAN_PCT (default 25%)
# Exit 0 = pass, 1 = fail.
set -euo pipefail
export MAX_ORPHAN_PCT="${MAX_ORPHAN_PCT:-25}"
B="${PT_CP_URL:-http://127.0.0.1:3000}"
TOK="$( (sudo grep -oP 'ADMIN_TOKEN=\K.*' /etc/platinum.env 2>/dev/null || grep -oP 'ADMIN_TOKEN=\K.*' /etc/platinum.env) | tr -d '"' )"
[ -n "$TOK" ] || { echo "[gc-correctness] no ADMIN_TOKEN in /etc/platinum.env"; exit 2; }

echo "[gc-correctness] POST $B/internal/gc/cas-sweep?dryRun=1 (classifies, deletes nothing)…"
export GC_RESP="$(curl -s -m 180 -X POST -H "Authorization: Bearer $TOK" "$B/internal/gc/cas-sweep?dryRun=1")"

python3 <<'PYEOF'
import os, json, sys
mx = float(os.environ.get("MAX_ORPHAN_PCT", "25"))
try:
    d = json.loads(os.environ["GC_RESP"])
except Exception:
    print("FAIL: non-JSON response:", os.environ.get("GC_RESP", "")[:300]); sys.exit(1)
sc, orp = d.get("scanned", 0), d.get("orphans", 0)
pct = (100.0 * orp / sc) if sc else 0.0
fails = []
def need(c, m):
    if not c: fails.append(m)
need(d.get("ran") is True, "GC aborted (ran=false): reason=" + str(d.get("reason")))
need(d.get("dryRun") is True, "expected dryRun=true")
need(d.get("freed", 0) == 0 and d.get("bytesFreed", 0) == 0, "DRY-RUN DELETED SOMETHING")
need(d.get("liveManifests", 0) > 0, "no live manifests (fail-closed should have aborted)")
need(d.get("liveChunks", 0) > 0, "no live chunks computed")
need(pct < mx, "orphan-fraction %.1f%% >= %.0f%% — GC would over-delete" % (pct, mx))
print("  liveManifests=%s liveChunks=%s scanned=%s orphans=%s (%.1f%%) skippedFresh=%s freed=%s bytesOrphan=%s ms=%s" % (
    d.get("liveManifests"), d.get("liveChunks"), sc, orp, pct,
    d.get("skippedFresh"), d.get("freed"), d.get("bytesOrphan"), d.get("ms")))
if fails:
    print("FAIL:")
    for f in fails:
        print("  -", f)
    sys.exit(1)
print("PASS: prod CAS GC is healthy + non-destructive (would reclaim %.1f%%, deletes 0)" % pct)
PYEOF
