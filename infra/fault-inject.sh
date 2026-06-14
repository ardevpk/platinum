#!/usr/bin/env bash
# Fault-injection batch (prod-safe: pt-base on h2↔waw-3, h1 drained for placement,
# never touches kortix prod). Probes the migrate guards + concurrency/race paths.
set -uo pipefail
API=http://127.0.0.1:3000
TOK=$(sudo grep -oP 'ADMIN_TOKEN=\K.*' /etc/platinum.env|tr -d '"')
DBURL=$(sudo grep -oP 'DATABASE_URL=\K.*' /etc/platinum.env|tr -d '"')
H(){ curl -s -H "Authorization: Bearer $TOK" -H "Content-Type: application/json" "$@"; }
HC(){ curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $TOK" -H "Content-Type: application/json" "$@"; }
psql_(){ psql "$DBURL" -P pager=off -tAc "$1"; }
H1=host_01KRH0M736M3GRFRB04DFBQF7Z; H2=host_01KRH0E7EYE0D87VM5GG79556K; W3=host_7YDPWKFSYGXF2DX956SAPQTMS9
PASS=1; SBX=""
st(){ psql_ "SELECT state FROM sandboxes WHERE id='$1';"; }
ho(){ psql_ "SELECT host_id FROM sandboxes WHERE id='$1';"; }
chk(){ [ "$1" = "$2" ] && echo "  PASS: $3 ($1)" || { echo "  FAIL: $3 — got '$1' want '$2'"; PASS=0; }; }
cleanup(){ echo "== cleanup =="; [ -n "$SBX" ] && H -X DELETE "$API/v1/sandboxes/$SBX">/dev/null 2>&1; psql_ "UPDATE hosts SET state='ready' WHERE id IN ('$H1','$W3') AND state='draining';">/dev/null; echo done; }
trap cleanup EXIT

psql_ "UPDATE hosts SET state='draining' WHERE id='$H1' AND state='ready';">/dev/null
SBX=$(H -X POST "$API/v1/sandboxes?wait_for_state=running" -d '{"template":"pt-base","cpu":1,"ram_mb":512,"metadata":{"e2e":"fault"}}'|jq -r '.id//empty')
for i in $(seq 1 40); do [ "$(st "$SBX")" = running ] && break; sleep 1; done
psql_ "UPDATE hosts SET state='ready' WHERE id='$H1' AND state='draining';">/dev/null
echo "subject: $SBX on h2, state=$(st "$SBX")"

echo "== H1: guards =="
chk "$(HC -X POST "$API/v1/sandboxes/$SBX/migrate" -d "{\"target_host_id\":\"$H2\"}")" "409" "migrate-to-self → 409"
echo "$(H -X POST "$API/v1/sandboxes/$SBX/migrate" -d "{\"target_host_id\":\"$H2\"}"|jq -r .error)" | grep -qi "already on target" && echo "  PASS: self error msg" || { echo "  FAIL self msg"; PASS=0; }
chk "$(HC -X POST "$API/v1/sandboxes/$SBX/migrate" -d '{"target_host_id":"host_DOESNOTEXIST"}')" "409" "migrate-to-invalid-host → 409"
chk "$(HC -X POST "$API/v1/sandboxes/sbx_DOESNOTEXIST/migrate" -d "{\"target_host_id\":\"$W3\"}")" "404" "migrate-nonexistent-sbx → 404"
chk "$(st "$SBX")" "running" "subject untouched by refused migrates"

echo "== H2: authz (org-key cannot drain; admin-only) =="
# drain requires admin; an unauth/none call must be refused (use no token)
code=$(curl -s -o /dev/null -w '%{http_code}' -X POST -H "Content-Type: application/json" "$API/v1/admin/hosts/$W3/drain" -d '{}')
[ "$code" = "401" ] || [ "$code" = "403" ] && echo "  PASS: drain rejects no-auth ($code)" || { echo "  FAIL: drain no-auth got $code"; PASS=0; }

echo "== H3: concurrent migrate ×2 (same sbx, same target) — race/lock =="
# fire two migrates in parallel; expect NOT both succeed + no stuck/corrupt state
( H -X POST "$API/v1/sandboxes/$SBX/migrate" -d "{\"target_host_id\":\"$W3\"}" > /tmp/m1.json 2>&1 ) &
( H -X POST "$API/v1/sandboxes/$SBX/migrate" -d "{\"target_host_id\":\"$W3\"}" > /tmp/m2.json 2>&1 ) &
wait
echo "  m1: $(cat /tmp/m1.json | jq -c '{ok,error,finalState}' 2>/dev/null || cat /tmp/m1.json)"
echo "  m2: $(cat /tmp/m2.json | jq -c '{ok,error,finalState}' 2>/dev/null || cat /tmp/m2.json)"
sleep 3
fs=$(st "$SBX"); fh=$(ho "$SBX")
echo "  after: state=$fs host=$([ "$fh" = "$W3" ] && echo waw-3 || ([ "$fh" = "$H2" ] && echo h2 || echo "$fh"))"
# SAFETY INVARIANT: must end in a terminal, recoverable state (running|stopped), NOT stuck migrating
[ "$fs" = "running" ] || [ "$fs" = "stopped" ] && echo "  PASS: ended terminal/recoverable (not stuck)" || { echo "  FAIL: stuck in '$fs' after concurrent migrate"; PASS=0; }
# bring it back to a known host if it moved
[ "$fs" = stopped ] && { H -X POST "$API/v1/sandboxes/$SBX/start?wait_for_state=running">/dev/null; for i in $(seq 1 30); do [ "$(st "$SBX")" = running ] && break; sleep 1; done; }

echo "== H4: migrate + immediate DELETE race =="
( H -X POST "$API/v1/sandboxes/$SBX/migrate" -d "{\"target_host_id\":\"$W3\"}" >/tmp/m3.json 2>&1 ) &
sleep 0.3
H -X DELETE "$API/v1/sandboxes/$SBX" >/dev/null 2>&1
wait
sleep 4
dl=$(psql_ "SELECT deleted_at IS NOT NULL FROM sandboxes WHERE id='$SBX';")
echo "  migrate resp: $(cat /tmp/m3.json|jq -c '{ok,error}' 2>/dev/null||cat /tmp/m3.json); deleted=$dl"
[ "$dl" = "t" ] && echo "  PASS: delete won, row deleted cleanly" || echo "  NOTE: deleted=$dl (check no stuck migrating)"
# ensure not stuck migrating
ms=$(st "$SBX"); [ "$ms" = "migrating" ] && { echo "  FAIL: stuck migrating after delete"; PASS=0; } || echo "  PASS: not stuck migrating (state=$ms)"
SBX=""  # deleted

echo "== RESULT: $([ $PASS -eq 1 ] && echo PASS || echo FAIL) =="
[ $PASS -eq 1 ]
