#!/bin/bash
# pr-dynamic bridge: the ONLY command the pr-dynamic controller's key may run on the bench
# (root's authorized_keys2: restrict,command="/opt/pr-dynamic-bridge/bridge.sh").
# The controller (platinum .github/workflows/pr-dynamic.yml) submits a PR head and reads its result. It sends a PR
# number and a 40-hex commit, nothing else; the worker fetches that head itself and reads its evidence as data.
#   submit <pr> <sha40>   queue the head (an empty file, mtime = first submit; a re-submit keeps its place);
#                         clears an earlier infra error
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
  [ "${#A[@]}" -eq 3 ] && [[ ${A[1]} =~ ^[1-9][0-9]{0,6}$ ]] && [[ ${A[2]} =~ ^[0-9a-f]{40}$ ]] \
    || { echo '{"error":"usage: submit <pr> <sha40>"}'; exit 2; }
  PR=${A[1]}; SHA=${A[2]}
  mkdir -p "$Q" "$R"
  # A re-submit after an infra error must read as queued again, not as the old error.
  if [ -s "$R/$SHA.json" ] && grep -q '"state": *"error"' "$R/$SHA.json"; then mv -f "$R/$SHA.json" "$R/$SHA.json.prev-error"; fi
  # A queued head keeps its place: the worker serves both queues oldest first, so a re-submit must not
  # send it to the back.
  [ -e "$Q/$PR-$SHA" ] || touch "$Q/$PR-$SHA"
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
*) echo '{"error":"verbs: submit <pr> <sha40> | status <sha40> | gate-submit <sha40> | gate-status <sha40>"}'; exit 2 ;;
esac
