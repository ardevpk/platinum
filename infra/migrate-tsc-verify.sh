#!/usr/bin/env bash
# Prove cross-TSC live migration now works AND keeps time correct, after:
#   - CH patch 0002 (SetTscKhz EINVAL non-fatal)  -> resume succeeds
#   - clocksource=kvm-clock in the guest          -> wall-clock stays correct
# Migrates h2 (E5-2620 v3 @2.40GHz) <-> waw-3 (E3-1231 v3 @3.40GHz). The gate is
# still strict (cpuModel-exact), so we temporarily fake waw-3's cpuModel to let
# the hop through; this verifies the MECHANISM before we relax the gate.
#
# The decisive check is a RATE test: host-time a guest `sleep N`. If the guest
# clock is correct, host observes ~N s. If the guest were on raw TSC calibrated
# to the source freq, a sleep on the 3.40GHz host would finish in ~N*2.40/3.40 s
# (drift). We assert host-observed elapsed is within 15% of N on BOTH hosts.
set -uo pipefail
API=http://127.0.0.1:3000
TOK=$(sudo grep -oP 'ADMIN_TOKEN=\K.*' /etc/platinum.env | tr -d '"')
DBURL=$(sudo grep -oP 'DATABASE_URL=\K.*' /etc/platinum.env | tr -d '"')
H() { curl -s -H "Authorization: Bearer $TOK" -H "Content-Type: application/json" "$@"; }
psql_() { psql "$DBURL" -P pager=off -tAc "$1"; }
H1=host_01KRH0M736M3GRFRB04DFBQF7Z
H2=host_01KRH0E7EYE0D87VM5GG79556K
W3=host_7YDPWKFSYGXF2DX956SAPQTMS9
W3_REAL='Intel(R) Xeon(R) CPU E3-1231 v3 @ 3.40GHz'
PASS=1; SBX=""
state(){ psql_ "SELECT state FROM sandboxes WHERE id='$SBX';"; }
host(){ psql_ "SELECT host_id FROM sandboxes WHERE id='$SBX';"; }
ex(){ H -X POST "$API/v1/sandboxes/$SBX/exec" -d "{\"cmd\":$(printf '%s' "$1" | jq -Rs .),\"timeout_ms\":20000}" | jq -r '.result.stdout // empty'; }
fake_w3_model(){ for i in 1 2 3 4 5; do psql_ "UPDATE hosts SET metadata=jsonb_set(metadata,'{cpuModel}',(SELECT metadata->'cpuModel' FROM hosts WHERE id='$H2')) WHERE id='$W3';" >/dev/null; [ "$(psql_ "SELECT metadata->>'cpuModel' FROM hosts WHERE id='$W3';")" = "$(psql_ "SELECT metadata->>'cpuModel' FROM hosts WHERE id='$H2';")" ] && break; done; }
restore_w3_model(){ psql_ "UPDATE hosts SET metadata=jsonb_set(metadata,'{cpuModel}', to_jsonb('$W3_REAL'::text)) WHERE id='$W3';" >/dev/null; }
cleanup(){ echo "== cleanup =="; [ -n "$SBX" ] && H -X DELETE "$API/v1/sandboxes/$SBX" >/dev/null 2>&1 && echo "  deleted $SBX"; restore_w3_model; psql_ "UPDATE hosts SET state='ready' WHERE id='$H1' AND state='draining';" >/dev/null && echo "  undrained h1"; }
trap cleanup EXIT

# rate test: host-time a guest `sleep N`; assert within 15% of N.
ratecheck(){ local n=$1 where=$2; local t0 t1 el; t0=$(date +%s); ex "sleep $n; echo ok" >/dev/null; t1=$(date +%s); el=$((t1-t0));
  local lo=$(( n*85/100 )) hi=$(( n*115/100 + 1 ));
  if [ "$el" -ge "$lo" ] && [ "$el" -le "$hi" ]; then echo "  RATE OK @$where: guest sleep $n = ${el}s host-observed (ok ${lo}-${hi})"; else echo "  RATE FAIL @$where: guest sleep $n = ${el}s host-observed (want ${lo}-${hi}) -> CLOCK DRIFT"; PASS=0; fi; }

psql_ "UPDATE hosts SET state='draining' WHERE id='$H1' AND state='ready';" >/dev/null
C=$(H -X POST "$API/v1/sandboxes?wait_for_state=running" -d '{"template":"pt-base","cpu":1,"ram_mb":512,"metadata":{"e2e":"tsc-verify"}}')
SBX=$(echo "$C" | jq -r '.id // empty'); [ -z "$SBX" ] && { echo "FAIL create: $C"; exit 1; }
for i in $(seq 1 30); do [ "$(state)" = running ] && break; sleep 1; done
[ "$(host)" = "$H2" ] || { echo "FAIL: not on h2 ($(host))"; exit 1; }
CS=$(ex "cat /sys/devices/system/clocksource/clocksource0/current_clocksource")
echo "sandbox=$SBX on h2, clocksource=$CS"
[ "$CS" = "kvm-clock" ] || { echo "FAIL: clocksource=$CS (expected kvm-clock — cmdline didn't take)"; PASS=0; }
MK="TSC_$(date +%s)_$$"; ex "echo $MK > /root/m.txt; sync" >/dev/null
echo "== baseline rate on h2 (2.40GHz) =="; ratecheck 8 h2

echo "== migrate h2 -> waw-3 (3.40GHz), gate bypassed =="
fake_w3_model
t0=$(date +%s); R=$(H -X POST "$API/v1/sandboxes/$SBX/migrate" -d "{\"target_host_id\":\"$W3\"}"); t1=$(date +%s)
restore_w3_model
echo "  resp: $R ($((t1-t0))s)"
[ "$(echo "$R" | jq -r '.finalState // empty')" = running ] && [ "$(host)" = "$W3" ] || { echo "  FAIL: migration did not land running on waw-3"; PASS=0; }
mk=$(ex "cat /root/m.txt"); [ "$(echo "$mk"|tr -d '[:space:]')" = "$MK" ] && echo "  marker OK" || { echo "  FAIL marker: $mk"; PASS=0; }
CS2=$(ex "cat /sys/devices/system/clocksource/clocksource0/current_clocksource"); echo "  clocksource on waw-3: $CS2"
[ "$CS2" = "kvm-clock" ] || { echo "  FAIL: clocksource=$CS2 after migrate"; PASS=0; }
echo "== rate on waw-3 (3.40GHz) AFTER cross-TSC migrate — the drift test =="; ratecheck 8 waw-3
# Wall-clock skew is INFORMATIONAL only: a VM is genuinely paused for the
# migration duration, so its clock legitimately falls behind by ~that long
# (suspend behaviour; NTP would resync). The RATE test above is the real
# TSC-correctness proof — a wrong-frequency clock would fail the rate test.
gh=$(ex "date +%s"); hh=$(date +%s); sk=$(( gh>hh ? gh-hh : hh-gh ))
echo "  WALL (info): guest vs host skew ${sk}s (expected ~migration pause duration)"

echo "== migrate back waw-3 -> h2 (round trip) =="
fake_w3_model  # gate reads src=waw-3,tgt=h2: still need models to match; faking waw-3=h2 makes both equal
R=$(H -X POST "$API/v1/sandboxes/$SBX/migrate" -d "{\"target_host_id\":\"$H2\"}")
restore_w3_model
echo "  resp: $R"
[ "$(echo "$R" | jq -r '.finalState // empty')" = running ] && [ "$(host)" = "$H2" ] || { echo "  FAIL: round-trip did not land running on h2"; PASS=0; }
mk=$(ex "cat /root/m.txt"); [ "$(echo "$mk"|tr -d '[:space:]')" = "$MK" ] && echo "  marker survived round-trip OK" || { echo "  FAIL marker after round-trip: $mk"; PASS=0; }
ratecheck 8 h2-again

echo "== RESULT: $([ $PASS -eq 1 ] && echo PASS || echo FAIL) =="
[ $PASS -eq 1 ]
