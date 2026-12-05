#!/usr/bin/env bash
# Shared-volume correctness suites, run on the rig's metad box (B, jang: it has
# FoundationDB, /dev/fuse and root). SAFETY.md says what each tier proves.
#
#   safety.sh [WORKTREE] [TIER...]      default: this checkout, tiers "ci fuse fdb named"
#
# Tiers:
#   ci     go test -race ./... in hosts/sharedfs, exactly as CI's go job (memKV store)
#   fuse   the real-kernel FUSE tests (SFS_FUSE_TEST=1, root), -race
#   fdb    metad, checker (+acked) and client2 suites on the rig's real FoundationDB
#          (-tags fdb SFS_FDB=1 SFS_FDB_CLIENTS=4; keys under fresh sfstest-* prefixes, wiped after)
#   named  the lock / proof / durability cases, -count=3 on memKV and once on FDB:
#          LockFailover*, LockHostDeath*, NeverContradictServer, Acked*, CleanRun*, TimeTravel*
#   drill  end-to-end kill drill on the live rig (drill.py): acked fsyncs survive
#          kill -9 of the writer's client and a metad restart, read back from the other host
#
# Logs: B:/srv/sfsperf/res/safety-<sha>-<utc>/<tier>.log; the summary line per tier is printed here.
# Do not run it while run.sh is benchmarking: both use B's CPUs and the fdb tier uses its FDB.
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
[ -f "$HERE/rig.env" ] && . "$HERE/rig.env"
B=${SFSPERF_B:-ubuntu@100.84.113.65}
KEY=${SFSPERF_KEY:-$HOME/.ssh/id_ed25519}
SSH=(ssh -i "$KEY" -o BatchMode=yes -o ServerAliveInterval=30)
WT="$HERE/../.."
if [ $# -gt 0 ] && [ -d "$1" ]; then WT=$1; shift; fi
WT=$(cd "$WT" && pwd)
TIERS=${*:-ci fuse fdb named}
SHA=$(git -C "$WT" rev-parse --short=12 HEAD)
[ -z "$(git -C "$WT" status --porcelain -- hosts/sharedfs hosts/volfmt)" ] || SHA="$SHA-dirty"
TS=$(date -u +%Y%m%dT%H%M%SZ)
SRC=/srv/sfsperf/src/test-$SHA
OUT=/srv/sfsperf/res/safety-$SHA-$TS
echo "safety: git:$SHA tiers [$TIERS] -> $B:$OUT"
"${SSH[@]}" "$B" "rm -rf $SRC && mkdir -p $SRC $OUT"
(cd "$WT" && COPYFILE_DISABLE=1 tar --no-xattrs -cf - --exclude .git hosts/sharedfs hosts/volfmt) | "${SSH[@]}" "$B" "tar -xf - -C $SRC"

NAMED='LockFailover|LockHostDeath|NeverContradictServer|Acked|CleanRun|TimeTravel|CheckerResolves'
FDBENV='SFS_FDB=1 SFS_FDB_CLUSTER=/etc/foundationdb/fdb.cluster SFS_FDB_CLIENTS=4'
PKGS=$("${SSH[@]}" "$B" "cd $SRC/hosts/sharedfs && GOTOOLCHAIN=go1.26.10 go list ./..." | sed 's#github.com/kortix-ai/platinum/hosts/sharedfs#.#')
# Each unit is ONE locked ssh call on B (flock -w 1800 /tmp/sfsperf.lock timeout 900): the rig is
# shared and a lock is held 15 min at most, so tiers run a package (or a test group) per unit.
units=()
for t in $TIERS; do
  case $t in
    ci)    for p in $PKGS; do units+=("ci|$p|GOMAXPROCS=4 go test -race -timeout 14m $p"); done ;;
    fuse)  units+=("fuse|client2-FUSE|go test -race -c -o /tmp/sfsperf-client2.test ./internal/client2 && cd internal/client2 && sudo -E SFS_FUSE_TEST=1 /tmp/sfsperf-client2.test -test.run 'FUSE|Fuse' -test.timeout 14m -test.v") ;;
    fdb)   for p in ./internal/metad ./internal/checker ./internal/checker/acked ./internal/client2; do units+=("fdb|$p|$FDBENV go test -tags fdb -timeout 14m $p"); done ;;
    named) units+=("named|memKV x3|go test -race -timeout 14m -count=3 -run '$NAMED' ./internal/client2/ ./internal/checker/...")
           units+=("named|fdb x1|$FDBENV go test -tags fdb -timeout 14m -count=1 -run '$NAMED' ./internal/client2/ ./internal/checker/...") ;;
    drill) units+=("drill|drill.py|LOCAL") ;;
    *) echo "unknown tier $t"; rc=1 ;;
  esac
done
rc=0
for u in "${units[@]}"; do
  t=${u%%|*}; rest=${u#*|}; name=${rest%%|*}; cmd=${rest#*|}
  t0=$(date +%s)
  if [ "$cmd" = LOCAL ]; then python3 "$HERE/drill.py" > "$HERE/results/drill-$TS.log" 2>&1; r=$?
    printf '%-6s %-28s %s in %ss (results/drill-%s.log)\n' "$t" "$name" "$([ $r = 0 ] && echo PASS || echo FAIL)" $(( $(date +%s) - t0 )) "$TS"
    rc=$((rc | r)); continue; fi
  log="$OUT/$t-$(echo "$name" | tr '/ .' '___').log"
  inner="cd $SRC/hosts/sharedfs && export GOTOOLCHAIN=go1.26.10; ($cmd) > $log 2>&1"
  "${SSH[@]}" "$B" "flock -w 1800 /tmp/sfsperf.lock timeout 900 bash -c $(printf '%q' "$inner")"
  r=$?
  fails=$("${SSH[@]}" "$B" "grep -E '^(--- FAIL|FAIL|panic:)' $log | sort -u | head -12")
  [ $r = 124 ] && fails="TIMEOUT: the 15 min lock limit cut it ($log)"
  printf '%-6s %-28s %s in %ss%s\n' "$t" "$name" "$([ $r = 0 ] && echo PASS || echo FAIL)" $(( $(date +%s) - t0 )) "${fails:+
$fails}"
  rc=$((rc | r))
done
echo "logs: $B:$OUT"
exit $rc
