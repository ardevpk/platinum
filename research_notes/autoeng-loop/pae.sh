#!/bin/sh
# pae — the operator's handle on the Platinum Auto-Engineering loop.
#
# The bench half runs by itself on the bench CP: the 24/7 suite (every 3 h), the
# eval queue (bench-rate.timer, every 10 min) and the leaderboard the panel shows.
# The parts below need this laptop's credentials (prod read-only SSH, GitHub push,
# the operator's Codex login), so they run from here:
#
#   pae status                      what the system is doing: NOW, queue, leaderboard, last suite run
#   pae observe [hours]             read-only prod health → the panel's PROD WATCH card
#   pae sync                        merge gh/main into bench/autoeng, push, queue a rating of the new head
#   pae submit <ref> [args]         queue any ref for the eval (see submit.sh)
#   pae swarm [args]                run producers in parallel (see swarm.py)
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "$HERE/../.." && pwd)
BENCH=http://78.232.61.137:8080
SB=sbx_01M4VPT5H44XHDSNBHHFN6JXHW
cmd=${1:-status}; [ $# -gt 0 ] && shift

case "$cmd" in
status)
  curl -s -m 15 "$BENCH/leaderboard.json" | python3 -c '
import json, sys, datetime as dt
d = json.load(sys.stdin)
f = lambda x: dt.datetime.fromtimestamp(x, dt.timezone.utc).strftime("%H:%M UTC") if x else "?"
n = d.get("now") or {}
if n.get("state") == "rating":
    print(f"NOW     rating {n[\"id\"]} block {n.get(\"block\")}/{n.get(\"blocks\")} {n.get(\"scenario\")} ETA {f(n.get(\"eta\"))}")
else:
    print(f"NOW     idle (last: {n.get(\"last\", \"-\")} {n.get(\"last_verdict\", \"\")})")
print(f"SUITE   next run {f(d.get(\"next_suite\"))}")
for p in d.get("plan") or []:
    print(f"QUEUE   {p[\"id\"]} starts ~{f(p[\"start\"])} ({p[\"minutes\"]} min)")
print(f"EXAM    {d[\"exam\"]} weights {d[\"weights\"][\"default\"]}")
for i, e in enumerate(d.get("entries") or [], 1):
    sp = e.get("speedup_pct"); tl = e.get("tail_speedup_pct")
    print(f"#{i:<3}   {e[\"verdict\"]:8s} {sp if sp is not None else \"-\":>6}% (p90 {tl if tl is not None else \"-\"}%)  {e[\"id\"]}  [{e.get(\"exam\")}] {e.get(\"producer\") or \"\"}")
'
  curl -s -m 15 "$BENCH/suite-latest.json" | python3 -c '
import json, sys, datetime as dt
d = json.load(sys.stdin).get("latest") or {}
sc = d.get("scenarios") or {}
inv = d.get("invalid") or []
print("SUITE   last", dt.datetime.fromtimestamp(d.get("ts", 0), dt.timezone.utc).strftime("%H:%M UTC"),
      " ".join(f"{k}={(v.get(\"stat\") or {}).get(\"value\") or (v.get(\"phases\") or {}).get(\"total\", {}).get(\"p50\")}" for k, v in sc.items()),
      ("INVALID " + "; ".join(inv)) if inv else "", "FLAGS " + ",".join(k for k, r in (d.get("regressions") or {}).items() if r.get("flag")) if any(r.get("flag") for r in (d.get("regressions") or {}).values()) else "no regression")
' ;;

observe)
  H=${1:-24}
  OUT=$(mktemp -d)
  python3 "$HERE/prod_tail.py" --hours "$H" --summary "$OUT/prodwatch.json" | tail -25
  for i in $(seq 1 20); do
    pt --profile prod sandbox cp "$OUT/prodwatch.json" "$SB:/root/prodwatch.json" >/dev/null 2>&1 && { echo "PROD WATCH published to the panel"; break; }
    sleep 3
  done
  rm -rf "$OUT" ;;

sync)
  cd "$REPO"
  git fetch -q gh main bench/autoeng
  head=$(git rev-parse gh/bench/autoeng); main=$(git rev-parse gh/main)
  if git merge-base --is-ancestor "$main" "$head"; then echo "bench/autoeng already contains gh/main ($main)"; exit 0; fi
  out=$(git merge-tree --write-tree --name-only --no-messages "$head" "$main") || { echo "CONFLICT merging gh/main into bench/autoeng — resolve by hand:"; echo "$out" | tail -n +2; exit 1; }
  tree=$(echo "$out" | head -1)
  new=$(git commit-tree "$tree" -p "$head" -p "$main" -m "Merge gh/main into bench/autoeng")
  git push -q gh "$new:refs/heads/bench/autoeng"
  echo "bench/autoeng: $head -> $new (merged gh/main $main)"
  git fetch -q gh bench/autoeng
  sh "$HERE/submit.sh" gh/bench/autoeng --base prod --producer "pae sync" --note "bench/autoeng after merging gh/main $(echo "$main" | cut -c1-9)" PT_TEMPLATE_COMPACTION=1 ;;

submit) sh "$HERE/submit.sh" "$@" ;;
swarm) python3 "$HERE/swarm.py" "$@" ;;
*) sed -n '2,16p' "$0"; exit 2 ;;
esac
