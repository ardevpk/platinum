#!/bin/bash
# pr-dynamic bridge: the ONLY command the pr-dynamic controller's key may run on the bench
# (root's authorized_keys2: restrict,command="/opt/pr-dynamic-bridge/bridge.sh").
# The controller (platinum .github/workflows/pr-dynamic.yml) submits a PR head and reads its result. It sends a PR
# number and a 40-hex commit, nothing else; the worker fetches that head itself and reads its evidence as data.
#   submit <pr> <sha40> [regress] [prio]   queue the head (mtime = first submit, a re-submit keeps it; a new head is
#                         stamped now, the newest of its PR; the worker keeps the PR's place in line itself);
#                         clears an earlier infra error. regress: a PR that is not a feature, no named check needed.
#                         prio: the PR carries the `bench-priority` label (break glass): the worker runs it before
#                         other PR heads. A head already queued without it gains it in place (its mtime kept).
#   status <sha40>        the worker's result JSON, else {"state":"queued"} or {"state":"none"}
# The release gate (the same worker, preprod-gate.sh on the bench; it gates only commits on staging or main):
#   gate-submit <sha40>   queue a release candidate (an empty file, keeps its place); a scheduled retry runs now
#   gate-status <sha40>   the gate's result JSON, else {"state":"queued"} or {"state":"none"}
set -euo pipefail
read -r -a A <<< "${SSH_ORIGINAL_COMMAND:-}"
Q=/var/lib/pr-dynamic/queue; R=/var/lib/pr-dynamic/results
GQ=/var/lib/release-gate/queue; GR=/var/lib/release-gate/results
case "${A[0]:-}" in
submit)
  usage() { echo '{"error":"usage: submit <pr> <sha40> [regress] [prio]"}'; exit 2; }
  [ "${#A[@]}" -ge 3 ] && [ "${#A[@]}" -le 5 ] && [[ ${A[1]} =~ ^[1-9][0-9]{0,6}$ ]] && [[ ${A[2]} =~ ^[0-9a-f]{40}$ ]] || usage
  REG=; PRIO=
  for w in "${A[@]:3}"; do
    case "$w" in
      regress) [ -z "$REG" ] || usage; REG=regress ;;
      prio) [ -z "$PRIO" ] || usage; PRIO=prio ;;
      *) usage ;;
    esac
  done
  PR=${A[1]}; SHA=${A[2]}; MODE=$(echo $REG $PRIO)
  mkdir -p "$Q" "$R"
  # A head the worker already replaced stays settled: its result says "superseded by <newer head>" or "#<pr> moved
  # to <head>". Re-queued, it became the PR's newest file and made the real head look superseded at the lane.
  # 2026-11-16 13:03:29: a controller pass that had read #3490 before the 13:00:41 push re-submitted 1c77720e6,
  # this branch turned its "superseded" error back into a queued head, and 0c8adedbf was cancelled at roll time as
  # "superseded by 1c77720e6". (A PR pushed back to such a head runs again on its next commit.)
  if [ -s "$R/$SHA.json" ] && grep -q '"state": *"error"' "$R/$SHA.json" \
     && grep -qE '"description": *"(superseded by |#[0-9]+ moved to )' "$R/$SHA.json"; then
    printf '{"submitted":false,"pr":%s,"sha":"%s","why":"superseded"}\n' "$PR" "$SHA"; exit 0
  fi
  # A re-submit after an infra error must read as queued again, not as the old error.
  if [ -s "$R/$SHA.json" ] && grep -q '"state": *"error"' "$R/$SHA.json"; then mv -f "$R/$SHA.json" "$R/$SHA.json.prev-error"; fi
  # A queued head keeps its place: the worker serves both queues oldest first, so a re-submit must not
  # send it to the back.
  # regress (a PR that is not a feature): the file says so, and the worker runs the light suite + lifecycle
  # without a named check. Written aside and renamed in, so the worker never reads it half written.
  if [ ! -e "$Q/$PR-$SHA" ]; then
    printf '%s' "$MODE" > "$Q/.$PR-$SHA.tmp"
    # A new head is stamped now: the newest of its PR, so it supersedes every older head. Its PR keeps its place in
    # line in the worker's own record (pr-dynamic-worker.py place_of, 2026-11-16). Until then the new head took
    # the PR's OLDEST queued time + 1 s to keep that place, so a third head tied with the second (#3469's
    # 889227bff and f5353706b, 22:56:17), and a head is superseded only by a strictly newer one: both stayed
    # live and the stale one could spend a whole run.
    mv -f "$Q/.$PR-$SHA.tmp" "$Q/$PR-$SHA"
  elif [ -n "$PRIO" ] && ! grep -qw prio "$Q/$PR-$SHA"; then
    # The label came after the head was queued: add the word, keep the file's mtime (its place among its peers).
    W=$(head -c 64 "$Q/$PR-$SHA"); printf '%s' "$(echo $W prio)" > "$Q/.$PR-$SHA.tmp" \
      && touch -r "$Q/$PR-$SHA" "$Q/.$PR-$SHA.tmp" && mv -f "$Q/.$PR-$SHA.tmp" "$Q/$PR-$SHA"
  fi
  printf '{"submitted":true,"pr":%s,"sha":"%s"}\n' "$PR" "$SHA" ;;
status)
  [ "${#A[@]}" -eq 2 ] && [[ ${A[1]} =~ ^[0-9a-f]{40}$ ]] || { echo '{"error":"usage: status <sha40>"}'; exit 2; }
  SHA=${A[1]}
  # The controller asks about every eligible open PR's pending head each pass: the stamp tells the worker which
  # queued heads it still cares about (pr-dynamic-worker.py POLL; a closed PR's head is dropped, 2026-11-18).
  mkdir -p /var/lib/pr-dynamic/polled 2>/dev/null && touch "/var/lib/pr-dynamic/polled/$SHA" 2>/dev/null || true
  # 16 KiB: a result carries each named check's before (the reference run's row) beside its own numbers.
  if [ -s "$R/$SHA.json" ]; then head -c 16384 "$R/$SHA.json"; echo
  elif compgen -G "$Q/*-$SHA" >/dev/null; then echo '{"state":"queued"}'
  else echo '{"state":"none"}'; fi ;;
gate-submit)
  [ "${#A[@]}" -eq 2 ] && [[ ${A[1]} =~ ^[0-9a-f]{40}$ ]] || { echo '{"error":"usage: gate-submit <sha40>"}'; exit 2; }
  SHA=${A[1]}
  mkdir -p "$GQ" "$GR"
  # A due candidate keeps its place too. A retry the worker scheduled (mtime in the future) is brought to now.
  if [ ! -e "$GQ/$SHA" ] || [ "$(date -r "$GQ/$SHA" +%s)" -gt "$(date +%s)" ]; then touch "$GQ/$SHA"; fi
  printf '{"submitted":true,"sha":"%s"}\n' "$SHA" ;;
gate-status)
  [ "${#A[@]}" -eq 2 ] && [[ ${A[1]} =~ ^[0-9a-f]{40}$ ]] || { echo '{"error":"usage: gate-status <sha40>"}'; exit 2; }
  SHA=${A[1]}
  if [ -s "$GR/$SHA.json" ]; then head -c 4096 "$GR/$SHA.json"; echo
  elif [ -e "$GQ/$SHA" ]; then echo '{"state":"queued"}'
  else echo '{"state":"none"}'; fi ;;
*) echo '{"error":"verbs: submit <pr> <sha40> [regress] [prio] | status <sha40> | gate-submit <sha40> | gate-status <sha40>"}'; exit 2 ;;
esac
