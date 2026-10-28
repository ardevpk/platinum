#!/usr/bin/env bash
# bench-candidate.sh <pr> <test-live|benchmark|prepare>   — run from a platinum checkout (laptop)
#   prepare: steps 1, 3 and 4 only (lane + worker on the PR's commit, no label), e.g. to run single
#   loads with one-load experiments before spending a 65-run cohort.
#
# Put one PR's exact source on the load lane and label it, the only supported way to start a
# Benchmaxxer cohort (README.md in this folder):
#   1. candidate = the PR's merge commit (merged) or head (open); its instrument fingerprint must
#      equal main's, or the bot's comment ends instrument_policy_mismatch;
#   2. benchmark mode: the installed worker's instrument must already equal the candidate's — the
#      reference runs were measured with it, so a harness change needs a new reference first;
#   3. lane-roll.sh <sha> --proof; refuses to label unless the proof is 0 fail / 0 error and
#      ch_round PASS;
#   4. record the lane's environment (lane-env.sh) for this job; benchmark mode refuses when it
#      differs from the environment the reference was measured on;
#   5. test-live mode: upgrade the worker when the instrument changed (upgrade-worker.sh);
#   6. add the label; the controller submits on its next event or 10-minute schedule.
set -euo pipefail
PR=${1:?pr number}; MODE=${2:?test-live or benchmark}
case "$MODE" in test-live|benchmark|prepare) ;; *) echo "mode must be test-live, benchmark or prepare" >&2; exit 2 ;; esac
HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(git -C "$HERE" rev-parse --show-toplevel)
TMP=$(mktemp -d "${TMPDIR:-/tmp}/bench-candidate.XXXXXX")
# A failed run keeps $TMP: roll.log is the only full record of a failed lane roll.
trap 'rc=$?; if [ "$rc" = 0 ]; then rm -rf "$TMP"; else echo "kept $TMP (roll.log)" >&2; fi' EXIT
CP_URL=http://78.232.61.154:3000
SSHO=(-o BatchMode=yes -o ConnectTimeout=20 -o ServerAliveInterval=15)
bench() { ssh -i ~/.ssh/pt_bench_ed25519 "${SSHO[@]}" root@78.232.61.137 "$@"; }
log() { printf '[%s] %s\n' "$(date -u +%H:%M:%SZ)" "$*"; }
die() { log "FAIL: $*"; exit 1; }
instrument() {
  local d; d=$(mktemp -d "$TMP/ifp.XXXX")
  git -C "$REPO" archive "$1" verify/giga | tar -x -C "$d"
  (cd "$d/verify/giga" && python3 -c 'import sys; sys.path.insert(0, "."); import pr_benchmark_github as g; print(g.instrument_fingerprint())')
}
worker_instr() {
  bench 'TOK=$(cat /etc/giga/pr-benchmark-api.token); printf "header = \"Authorization: Bearer %s\"\n" "$TOK" | curl -s -K - --max-time 90 "http://127.0.0.1:39533/v1/benchmark/runtime?target=lane"' \
    | python3 -c 'import json,sys; print(json.load(sys.stdin)["source"]["instrument_sha256"])' | sed 's/^sha256://'
}

git -C "$REPO" fetch -q origin main
read -r merged merge_sha head_sha < <(gh api "repos/kortix-ai/platinum/pulls/$PR" --jq '"\(.merged) \(.merge_commit_sha) \(.head.sha)"')
SHA=$([ "$merged" = true ] && echo "$merge_sha" || echo "$head_sha")
git -C "$REPO" cat-file -e "$SHA^{commit}" 2>/dev/null || git -C "$REPO" fetch -q origin "$SHA"
JOB="pr-$PR-$SHA"
log "#$PR candidate $SHA ($([ "$merged" = true ] && echo merge commit || echo head)), mode $MODE"
want=$(instrument "$SHA"); main=$(instrument origin/main)
[ "$want" = "$main" ] || die "candidate instrument ${want:0:12} != main's ${main:0:12}: rebase or wait for main"
installed=$(worker_instr)
if [ "$MODE" = benchmark ]; then
  [ "$installed" = "$want" ] || die "benchmark needs the reference's instrument ${installed:0:12}; the candidate has ${want:0:12}. Run a test-live baseline on main first."
  refs=$(bench "python3 -c 'import json; print(len(json.load(open(\"/etc/giga/pr-benchmark.json\"))[\"reference_run_ids\"]))'")
  [ "$refs" = 8 ] || die "no qualified reference configured (reference_run_ids has $refs entries)"
  bench "test -s /etc/giga/pr-benchmark-lane-env.ref" || die "the reference has no recorded lane environment (/etc/giga/pr-benchmark-lane-env.ref)"
fi

log "rolling the lane to $SHA (with proof)"
PROD_REMOTE=origin bash "$HERE/../lane-roll.sh" "$SHA" --proof > "$TMP/roll.log" 2>&1 \
  || die "lane roll/proof failed (log $TMP/roll.log): $(bench "cat /root/lane-roll/${SHA:0:12}/status; grep -E '^(FAIL|ERROR)' /root/lane-roll/${SHA:0:12}/giga.log | cut -c1-160 | head -8")"
st=$(bench "cat /root/lane-roll/${SHA:0:12}/status")
log "roll: $st"
case "$st" in *" 0 fail, 0 error"*"ch_round: PASS"*) ;; *) die "proof not clean: $st" ;; esac
pub=$(curl -s --max-time 10 "$CP_URL/" | python3 -c 'import json,sys; print(json.load(sys.stdin)["sourceVersion"])')
[ "$pub" = "git:${SHA:0:12}" ] || [ "$pub" = "git:$SHA" ] || die "lane serves $pub"

bench 'bash -s' < "$HERE/lane-env.sh" > "$TMP/lane-env.txt"
if [ "$MODE" = benchmark ]; then
  bench "cat /etc/giga/pr-benchmark-lane-env.ref" > "$TMP/lane-env.ref"
  diff -u "$TMP/lane-env.ref" "$TMP/lane-env.txt" > "$TMP/lane-env.diff" \
    || die "the lane differs from the one the reference was measured on: $(grep -E '^[-+][^-+]' "$TMP/lane-env.diff" | head -12)"
  log "lane environment matches the reference's"
fi
bench "mkdir -p /var/lib/giga/pr-bench/lane-env && cat > /var/lib/giga/pr-bench/lane-env/$JOB.txt" < "$TMP/lane-env.txt"
log "lane environment recorded for $JOB ($(wc -l < "$TMP/lane-env.txt" | tr -d ' ') facts)"

if [ "$installed" != "$want" ]; then
  read -r prev_root prev_want < <(bench "python3 -c 'import json,os; c=json.load(open(\"/etc/giga/pr-benchmark.json\")); print(os.path.realpath(c[\"source_root\"]), c[\"source_sha256\"])'")
  prev_sha=${prev_root##*/}
  log "upgrading the worker ${installed:0:12} -> ${want:0:12} (from release ${prev_sha:0:12})"
  scp -q -i ~/.ssh/pt_bench_ed25519 "${SSHO[@]}" "$HERE/upgrade-worker.sh" root@78.232.61.137:/root/upgrade-worker.sh
  tar_sha=$(bench "sha256sum /root/lane-roll/${SHA:0:12}/tree.tar | cut -c1-64")
  bench "bash /root/upgrade-worker.sh $SHA $tar_sha $prev_sha $prev_want" 2>&1 | tail -3 | while read -r l; do log "  $l"; done
  [ "$(worker_instr)" = "$want" ] || die "worker instrument still differs after the upgrade"
fi
if [ "$MODE" = prepare ]; then log "lane and worker on $SHA; no label (prepare)"; exit 0; fi
gh pr edit "$PR" --repo kortix-ai/platinum --add-label "$MODE" >/dev/null
log "labelled #$PR $MODE on $SHA"
