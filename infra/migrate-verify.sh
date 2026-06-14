#!/usr/bin/env bash
# Verify migration safety on the prod fleet (no migratable pair exists — all 3
# CPUs differ):
#   A. the compat gate REFUSES incompatible targets WITHOUT touching the sandbox
#   B. when an incompatible migration is forced past the gate, the failure is
#      NON-DESTRUCTIVE: the sandbox rolls back to its source, running, marker intact
set -uo pipefail
API=http://127.0.0.1:3000
TOK=$(sudo grep -oP 'ADMIN_TOKEN=\K.*' /etc/platinum.env | tr -d '"')
DBURL=$(sudo grep -oP 'DATABASE_URL=\K.*' /etc/platinum.env | tr -d '"')
H() { curl -s -H "Authorization: Bearer $TOK" -H "Content-Type: application/json" "$@"; }
psql_() { psql "$DBURL" -P pager=off -tAc "$1"; }
H1=host_01KRH0M736M3GRFRB04DFBQF7Z   # amd
H2=host_01KRH0E7EYE0D87VM5GG79556K   # intel E5-2620 v3 @2.40
W3=host_7YDPWKFSYGXF2DX956SAPQTMS9   # intel E3-1231 v3 @3.40
W3_REAL='Intel(R) Xeon(R) CPU E3-1231 v3 @ 3.40GHz'
PASS=1
SBX=""
state() { psql_ "SELECT state FROM sandboxes WHERE id='$SBX';"; }
host()  { psql_ "SELECT host_id FROM sandboxes WHERE id='$SBX';"; }
marker(){ H -X POST "$API/v1/sandboxes/$SBX/exec" -d '{"cmd":"cat /root/m.txt"}' | jq -r '.result.stdout // empty' | tr -d '[:space:]'; }
cleanup() {
  echo "== cleanup =="
  [ -n "$SBX" ] && H -X DELETE "$API/v1/sandboxes/$SBX" >/dev/null 2>&1 && echo "  deleted $SBX"
  psql_ "UPDATE hosts SET metadata=jsonb_set(metadata,'{cpuModel}', to_jsonb('$W3_REAL'::text)) WHERE id='$W3';" >/dev/null && echo "  restored waw-3 cpuModel"
  psql_ "UPDATE hosts SET state='ready' WHERE id='$H1' AND state='draining';" >/dev/null && echo "  undrained h1"
}
trap cleanup EXIT

psql_ "UPDATE hosts SET state='draining' WHERE id='$H1' AND state='ready';" >/dev/null
C=$(H -X POST "$API/v1/sandboxes?wait_for_state=running" -d '{"template":"pt-base","cpu":1,"ram_mb":512,"metadata":{"e2e":"migrate-verify"}}')
SBX=$(echo "$C" | jq -r '.id // empty'); [ -z "$SBX" ] && { echo "FAIL create: $C"; exit 1; }
for i in $(seq 1 30); do [ "$(state)" = running ] && break; sleep 1; done
[ "$(host)" = "$H2" ] || { echo "FAIL: not on h2 ($(host))"; exit 1; }
MK="VERIFY_$(date +%s)_$$"
H -X POST "$API/v1/sandboxes/$SBX/exec" -d "{\"cmd\":\"echo $MK > /root/m.txt; sync\"}" >/dev/null
echo "sandbox=$SBX running on h2, marker=$MK"

# ---- A. gate refuses, sandbox untouched (run 3x against each incompatible target) ----
for round in 1 2 3; do
  for pair in "waw-3:$W3" "h1-amd:$H1"; do
    name=${pair%%:*}; tgt=${pair##*:}
    R=$(H -X POST "$API/v1/sandboxes/$SBX/migrate" -d "{\"target_host_id\":\"$tgt\"}")
    err=$(echo "$R" | jq -r '.error // empty')
    ok_refused=$(echo "$err" | grep -ciE 'incompatible-CPU|cross-family')
    st=$(state); hh=$(host); mk=$(marker)
    if [ "$ok_refused" -ge 1 ] && [ "$st" = running ] && [ "$hh" = "$H2" ] && [ "$mk" = "$MK" ]; then
      echo "A[$round $name]: REFUSED + untouched OK (err: ${err:0:60}...)"
    else
      echo "A[$round $name]: FAIL refused=$ok_refused state=$st host=$hh marker=$mk err=$err"; PASS=0
    fi
  done
done

# ---- B. forced-past-gate migration must roll back non-destructively (run 2x) ----
for round in 1 2; do
  # lie to the gate: make waw-3's cpuModel match h2's so the gate passes
  psql_ "UPDATE hosts SET metadata=jsonb_set(metadata,'{cpuModel}', (SELECT metadata->'cpuModel' FROM hosts WHERE id='$H2')) WHERE id='$W3';" >/dev/null
  # confirm override stuck (heartbeat re-stamps every 5s); retry a few times
  for i in 1 2 3 4 5; do
    [ "$(psql_ "SELECT metadata->>'cpuModel' FROM hosts WHERE id='$W3';")" = "$(psql_ "SELECT metadata->>'cpuModel' FROM hosts WHERE id='$H2';")" ] && break
    psql_ "UPDATE hosts SET metadata=jsonb_set(metadata,'{cpuModel}', (SELECT metadata->'cpuModel' FROM hosts WHERE id='$H2')) WHERE id='$W3';" >/dev/null
  done
  echo "B[$round]: gate bypassed, migrating h2 -> waw-3 (expect resume to die + rollback)..."
  t0=$(date +%s)
  R=$(H -X POST "$API/v1/sandboxes/$SBX/migrate" -d "{\"target_host_id\":\"$W3\"}")
  t1=$(date +%s)
  err=$(echo "$R" | jq -r '.error // empty')
  # restore real cpuModel immediately
  psql_ "UPDATE hosts SET metadata=jsonb_set(metadata,'{cpuModel}', to_jsonb('$W3_REAL'::text)) WHERE id='$W3';" >/dev/null
  # the migrate must have FAILED (start on waw-3 dies on SetTscKhz)...
  # ...but the sandbox must be back on h2, running, marker intact (non-destructive)
  for i in $(seq 1 20); do [ "$(state)" = running ] && break; sleep 1; done
  st=$(state); hh=$(host); mk=$(marker)
  if [ -n "$err" ] && [ "$st" = running ] && [ "$hh" = "$H2" ] && [ "$mk" = "$MK" ]; then
    echo "B[$round]: ROLLBACK OK ($((t1-t0))s) — failed migrate, sandbox running on h2, marker intact (err: ${err:0:50})"
  else
    echo "B[$round]: FAIL err='$err' state=$st host=$hh marker=$mk"; PASS=0
  fi
done

echo "== RESULT: $([ $PASS -eq 1 ] && echo PASS || echo FAIL) =="
[ $PASS -eq 1 ]
