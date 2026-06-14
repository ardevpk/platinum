#!/usr/bin/env bash
# Verify SEAMLESS host drain: a stopped kortix VM alone on waw-3 is cold-migrated
# off by the reconciler when waw-3 is drained, then resumes on the new host with
# data intact (the "user comes back" path). No live migration of a running VM.
set -uo pipefail
API=http://127.0.0.1:3000
TOK=$(sudo grep -oP 'ADMIN_TOKEN=\K.*' /etc/platinum.env|tr -d '"')
DBURL=$(sudo grep -oP 'DATABASE_URL=\K.*' /etc/platinum.env|tr -d '"')
H(){ curl -s -H "Authorization: Bearer $TOK" -H "Content-Type: application/json" "$@"; }
psql_(){ psql "$DBURL" -P pager=off -tAc "$1"; }
H1=host_01KRH0M736M3GRFRB04DFBQF7Z; H2=host_01KRH0E7EYE0D87VM5GG79556K; W3=host_7YDPWKFSYGXF2DX956SAPQTMS9
SBX=""
hostof(){ psql_ "SELECT host_id FROM sandboxes WHERE id='$1';"; }
stateof(){ psql_ "SELECT state FROM sandboxes WHERE id='$1';"; }
cleanup(){ echo "== cleanup =="; [ -n "$SBX" ] && H -X DELETE "$API/v1/sandboxes/$SBX">/dev/null 2>&1 && echo "  deleted $SBX"; psql_ "UPDATE hosts SET state='ready' WHERE id IN ('$H1','$W3') AND state='draining';">/dev/null; echo "  hosts ready"; }
trap cleanup EXIT

echo "== create kortix-computer on h2, migrate to waw-3, stop it there =="
psql_ "UPDATE hosts SET state='draining' WHERE id='$H1' AND state='ready';">/dev/null
SBX=$(H -X POST "$API/v1/sandboxes?wait_for_state=running" -d '{"template":"pt-base","cpu":1,"ram_mb":512,"metadata":{"e2e":"drain"}}'|jq -r '.id//empty')
[ -z "$SBX" ] && { echo "FAIL create"; exit 1; }
for i in $(seq 1 60); do [ "$(stateof "$SBX")" = running ] && break; sleep 1; done
psql_ "UPDATE hosts SET state='ready' WHERE id='$H1' AND state='draining';">/dev/null
echo "  created $SBX on $(hostof "$SBX" | sed 's/host_01KRH0E7.*/h2/')"
echo "  migrate $SBX h2 -> waw-3 ..."
echo "  migrate resp: $(H -X POST "$API/v1/sandboxes/$SBX/migrate" -d "{\"target_host_id\":\"$W3\"}")"
[ "$(hostof "$SBX")" = "$W3" ] || { echo "FAIL: not on waw-3"; exit 1; }
MK="DRAIN_$(date +%s)"; H -X POST "$API/v1/sandboxes/$SBX/exec" -d "{\"cmd\":\"echo $MK>/root/dm.txt;sync\"}">/dev/null
echo "  stop it (becomes a STOPPED sandbox alone on waw-3) ..."
H -X POST "$API/v1/sandboxes/$SBX/stop?wait_for_state=stopped" >/dev/null
for i in $(seq 1 40); do [ "$(stateof "$SBX")" = stopped ] && break; sleep 1; done
echo "  state=$(stateof "$SBX") host=waw-3, marker=$MK"
echo "  waw-3 non-pool sandboxes (must be just ours): $(psql_ "SELECT count(*) FROM sandboxes WHERE host_id='$W3' AND deleted_at IS NULL AND state IN ('running','stopped') AND (metadata->>'pool') IS NULL;")"

echo "== DRAIN waw-3 (lazy) — reconciler should cold-migrate our stopped VM off =="
H -X POST "$API/v1/admin/hosts/$W3/drain" -d '{}' | jq -c '{state,stopped_evacuating,running_remaining,compatible_targets,note}'
echo "  waiting for the reconciler to evacuate (poll host_id, up to 120s)..."
moved=0
for i in $(seq 1 60); do
  h=$(hostof "$SBX")
  if [ "$h" != "$W3" ]; then echo "  >> evacuated to $([ "$h" = "$H2" ] && echo h2 || echo "$h") after ~$((i*2))s, state=$(stateof "$SBX")"; moved=1; break; fi
  sleep 2
done
[ "$moved" = 1 ] || { echo "  FAIL: not evacuated after 120s (host still $(hostof "$SBX"))"; exit 1; }
[ "$(hostof "$SBX")" = "$H2" ] && [ "$(stateof "$SBX")" = stopped ] && echo "  OK: drain-migrated to h2, still stopped (seamless — no user was connected)" || { echo "  FAIL: host=$(hostof "$SBX") state=$(stateof "$SBX")"; exit 1; }

echo "== user comes back: start it -> must resume on the NEW host (h2) with data intact =="
H -X POST "$API/v1/sandboxes/$SBX/start?wait_for_state=running" >/dev/null
for i in $(seq 1 40); do [ "$(stateof "$SBX")" = running ] && break; sleep 1; done
got=$(H -X POST "$API/v1/sandboxes/$SBX/exec" -d '{"cmd":"cat /root/dm.txt"}'|jq -r '.result.stdout//empty'|tr -d '[:space:]')
if [ "$(stateof "$SBX")" = running ] && [ "$(hostof "$SBX")" = "$H2" ] && [ "$got" = "$MK" ]; then
  echo "  OK: resumed running on h2, marker intact ($got)"
  echo "== RESULT: PASS — seamless drain works =="
else
  echo "  FAIL: state=$(stateof "$SBX") host=$(hostof "$SBX") marker=$got"
  echo "== RESULT: FAIL =="; exit 1
fi
