#!/usr/bin/env bash
# Verify postpone-with-notice host drain end-to-end (on waw-3, no kortix prod VMs):
#  A. scheduled drain -> maintenance notice stamped (reason+restartAfter), deadline
#     enforced (reconciler force-cycles + evacuates), notice cleared after evac.
#  B. scheduled drain -> notice set -> un-drain -> notice cleared.
set -uo pipefail
API=http://127.0.0.1:3000
TOK=$(sudo grep -oP 'ADMIN_TOKEN=\K.*' /etc/platinum.env|tr -d '"')
DBURL=$(sudo grep -oP 'DATABASE_URL=\K.*' /etc/platinum.env|tr -d '"')
H(){ curl -s -H "Authorization: Bearer $TOK" -H "Content-Type: application/json" "$@"; }
psql_(){ psql "$DBURL" -P pager=off -tAc "$1"; }
H1=host_01KRH0M736M3GRFRB04DFBQF7Z; H2=host_01KRH0E7EYE0D87VM5GG79556K; W3=host_7YDPWKFSYGXF2DX956SAPQTMS9
PASS=1; SBX=""
hostof(){ psql_ "SELECT host_id FROM sandboxes WHERE id='$1';"; }
stateof(){ psql_ "SELECT state FROM sandboxes WHERE id='$1';"; }
maint(){ psql_ "SELECT metadata->'maintenance' FROM sandboxes WHERE id='$1';"; }
mkvm(){ # create pt-base on h2, migrate to waw-3, leave running there
  psql_ "UPDATE hosts SET state='draining' WHERE id='$H1' AND state='ready';">/dev/null
  local s=$(H -X POST "$API/v1/sandboxes?wait_for_state=running" -d '{"template":"pt-base","cpu":1,"ram_mb":512,"metadata":{"e2e":"maint"}}'|jq -r '.id//empty')
  for i in $(seq 1 40); do [ "$(stateof "$s")" = running ] && break; sleep 1; done
  psql_ "UPDATE hosts SET state='ready' WHERE id='$H1' AND state='draining';">/dev/null
  H -X POST "$API/v1/sandboxes/$s/migrate" -d "{\"target_host_id\":\"$W3\"}" >/dev/null
  echo "$s"; }
cleanup(){ echo "== cleanup =="; [ -n "$SBX" ] && H -X DELETE "$API/v1/sandboxes/$SBX">/dev/null 2>&1; psql_ "UPDATE hosts SET state='ready' WHERE id IN ('$H1','$W3') AND state='draining';">/dev/null; echo "  done"; }
trap cleanup EXIT

echo "############ A. scheduled drain: notice + deadline enforcement ############"
SBX=$(mkvm); [ "$(hostof "$SBX")" = "$W3" ] || { echo "FAIL: setup not on waw-3"; exit 1; }
echo "  $SBX running on waw-3"
R=$(H -X POST "$API/v1/admin/hosts/$W3/drain" -d '{"mode":"scheduled","deadline_minutes":1,"reason":"test kernel update"}')
echo "  drain resp: $(echo "$R"|jq -c '{mode,notified,restart_after,note}')"
M=$(maint "$SBX")
echo "  maintenance notice on sandbox: $M"
if echo "$M" | jq -e '.reason=="test kernel update" and (.restartAfter|type=="number")' >/dev/null 2>&1; then echo "  OK notice stamped (dashboard reads metadata.maintenance)"; else echo "  FAIL notice not stamped"; PASS=0; fi
echo "  waiting for deadline (~60s) + reconciler to force-cycle + evacuate (poll up to 180s)..."
ev=0; for i in $(seq 1 90); do h=$(hostof "$SBX"); [ "$h" = "$H2" ] && { echo "  >> evacuated to h2 after ~$((i*2))s (state=$(stateof "$SBX"))"; ev=1; break; }; sleep 2; done
[ "$ev" = 1 ] || { echo "  FAIL: not evacuated in 180s (host=$(hostof "$SBX") state=$(stateof "$SBX") maint=$(maint "$SBX"))"; PASS=0; }
if [ "$ev" = 1 ]; then
  [ "$(maint "$SBX")" = "" ] && echo "  OK maintenance notice CLEARED after evac" || { echo "  FAIL notice not cleared: $(maint "$SBX")"; PASS=0; }
fi
H -X DELETE "$API/v1/sandboxes/$SBX" >/dev/null 2>&1; SBX=""
psql_ "UPDATE hosts SET state='ready' WHERE id='$W3' AND state='draining';">/dev/null

echo "############ B. scheduled drain -> un-drain clears the notice ############"
SBX=$(mkvm); [ "$(hostof "$SBX")" = "$W3" ] || { echo "FAIL: setup B not on waw-3"; exit 1; }
H -X POST "$API/v1/admin/hosts/$W3/drain" -d '{"mode":"scheduled","deadline_minutes":600,"reason":"deferred"}' >/dev/null
[ -n "$(maint "$SBX")" ] && [ "$(maint "$SBX")" != "null" ] && echo "  notice set: $(maint "$SBX"|jq -c .)" || { echo "  FAIL notice not set in B"; PASS=0; }
echo "  un-drain waw-3 (set ready) ..."
H -X POST "$API/v1/admin/hosts/$W3/state" -d '{"state":"ready"}' >/dev/null
sleep 1
m=$(maint "$SBX")
[ "$m" = "" ] || [ "$m" = "null" ] && echo "  OK notice CLEARED on un-drain" || { echo "  FAIL notice not cleared on un-drain: $m"; PASS=0; }

echo "############ RESULT: $([ $PASS -eq 1 ] && echo PASS || echo FAIL) ############"
[ $PASS -eq 1 ]
