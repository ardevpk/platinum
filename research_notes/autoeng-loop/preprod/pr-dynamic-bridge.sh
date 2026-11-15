#!/bin/bash
# pr-dynamic bridge: the ONLY command the pr-dynamic controller's key may run on the bench
# (root's authorized_keys2: restrict,command="/opt/pr-dynamic-bridge/bridge.sh").
# The controller (platinum .github/workflows/pr-dynamic.yml) submits a PR head and reads its result. It sends a PR
# number and a 40-hex commit, nothing else; the worker fetches that head itself and reads its evidence as data.
#   submit <pr> <sha40> [regress] [prio]   queue the head (mtime = first submit; a re-submit keeps its place, and a new
#                         head of a PR still queued takes that PR's place in line);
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
  # A re-submit after an infra error must read as queued again, not as the old error.
  if [ -s "$R/$SHA.json" ] && grep -q '"state": *"error"' "$R/$SHA.json"; then mv -f "$R/$SHA.json" "$R/$SHA.json.prev-error"; fi
  # A queued head keeps its place: the worker serves both queues oldest first, so a re-submit must not
  # send it to the back.
  # regress (a PR that is not a feature): the file says so, and the worker runs the light suite + lifecycle
  # without a named check. Written aside and renamed in, so the worker never reads it half written.
  if [ ! -e "$Q/$PR-$SHA" ]; then
    printf '%s' "$MODE" > "$Q/.$PR-$SHA.tmp"
    # A PR keeps its place in line when its head changes (2026-11-15). A new head used to be queued at "now", the
    # back of a 20-deep queue (8-12 h), so a PR that main kept conflicting with never reached the front: #3298 was
    # superseded unrun 5 times in 2.7 days. The new head takes the PR's oldest queued time plus one second: the worker
    # (oldest first; a head is superseded only by a strictly newer one of its PR) drops the old head at that spot and
    # runs the new one there. Never later than now. A head that already ran left the queue, so its successor still
    # goes to the back: it had its turn.
    OLD=$(ls -1tr "$Q/$PR"-* 2>/dev/null | head -1 || true)
    if [ -n "$OLD" ]; then
      T=$(( $(stat -c %Y "$OLD") + 1 )); NOW=$(date +%s); [ "$T" -le "$NOW" ] || T=$NOW
      touch -d "@$T" "$Q/.$PR-$SHA.tmp"
    fi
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
