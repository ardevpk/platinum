#!/usr/bin/env bash
# Definitive end-to-end migration verification with the REAL gate (no overrides):
#   1. native cross-TSC migrate h2->waw-3 and back (gate allows same-microarch),
#      time correct (rate test), data intact.
#   2. negative: h2->h1 (intel->amd) refused by the gate, sandbox untouched.
#   3. drain: POST /admin/hosts/:h2/drain evacuates every VM on h2 onto waw-3.
set -uo pipefail
API=http://127.0.0.1:3000
TOK=$(sudo grep -oP 'ADMIN_TOKEN=\K.*' /etc/platinum.env | tr -d '"')
DBURL=$(sudo grep -oP 'DATABASE_URL=\K.*' /etc/platinum.env | tr -d '"')
H(){ curl -s -H "Authorization: Bearer $TOK" -H "Content-Type: application/json" "$@"; }
psql_(){ psql "$DBURL" -P pager=off -tAc "$1"; }
H1=host_01KRH0M736M3GRFRB04DFBQF7Z
H2=host_01KRH0E7EYE0D87VM5GG79556K
W3=host_7YDPWKFSYGXF2DX956SAPQTMS9
PASS=1; SBX=""; DRAINSBX=()
hostof(){ psql_ "SELECT host_id FROM sandboxes WHERE id='$1';"; }
stateof(){ psql_ "SELECT state FROM sandboxes WHERE id='$1';"; }
ex(){ H -X POST "$API/v1/sandboxes/$1/exec" -d "{\"cmd\":$(printf '%s' "$2"|jq -Rs .),\"timeout_ms\":20000}" | jq -r '.result.stdout // empty'; }
ratecheck(){ local s=$1 n=$2 w=$3 t0 t1 el; t0=$(date +%s); ex "$s" "sleep $n; echo ok">/dev/null; t1=$(date +%s); el=$((t1-t0)); if [ $el -ge $((n*85/100)) ] && [ $el -le $((n*115/100+1)) ]; then echo "  RATE OK @$w: ${el}s"; else echo "  RATE FAIL @$w: ${el}s (want ~${n})"; PASS=0; fi; }
mk(){ H -X POST "$API/v1/sandboxes/$1/exec" -d "{\"cmd\":\"cat /root/m.txt\"}" | jq -r '.result.stdout//empty' | tr -d '[:space:]'; }
newsbx(){ H -X POST "$API/v1/sandboxes?wait_for_state=running" -d '{"template":"pt-base","cpu":1,"ram_mb":512,"metadata":{"e2e":"final"}}' | jq -r '.id//empty'; }
waitrun(){ for i in $(seq 1 30); do [ "$(stateof "$1")" = running ] && return 0; sleep 1; done; return 1; }
cleanup(){ echo "== cleanup =="; for s in "$SBX" "${DRAINSBX[@]:-}"; do [ -n "$s" ] && H -X DELETE "$API/v1/sandboxes/$s" >/dev/null 2>&1; done; psql_ "UPDATE hosts SET state='ready' WHERE id IN ('$H1','$W3') AND state='draining';">/dev/null; echo "  cleaned + hosts ready"; }
trap cleanup EXIT

echo "############ 1. NATIVE cross-TSC migrate + round-trip (real gate) ############"
psql_ "UPDATE hosts SET state='draining' WHERE id='$H1' AND state='ready';">/dev/null  # force intel
SBX=$(newsbx); [ -z "$SBX" ] && { echo "FAIL create"; exit 1; }; waitrun "$SBX" || { echo "FAIL not running"; exit 1; }
[ "$(hostof "$SBX")" = "$H2" ] || { echo "FAIL: not on h2"; exit 1; }
M="FINAL_$(date +%s)"; ex "$SBX" "echo $M > /root/m.txt; sync">/dev/null
echo "sbx=$SBX on h2, clocksource=$(ex "$SBX" "cat /sys/devices/system/clocksource/clocksource0/current_clocksource")"
R=$(H -X POST "$API/v1/sandboxes/$SBX/migrate" -d "{\"target_host_id\":\"$W3\"}")
echo "  h2->waw-3: $R"
[ "$(echo "$R"|jq -r '.finalState//empty')" = running ] && [ "$(hostof "$SBX")" = "$W3" ] && [ "$(mk "$SBX")" = "$M" ] && echo "  OK on waw-3, marker intact" || { echo "  FAIL forward"; PASS=0; }
ratecheck "$SBX" 8 waw-3
R=$(H -X POST "$API/v1/sandboxes/$SBX/migrate" -d "{\"target_host_id\":\"$H2\"}")
echo "  waw-3->h2: $R"
[ "$(echo "$R"|jq -r '.finalState//empty')" = running ] && [ "$(hostof "$SBX")" = "$H2" ] && [ "$(mk "$SBX")" = "$M" ] && echo "  OK back on h2, marker survived round-trip" || { echo "  FAIL round-trip"; PASS=0; }

echo "############ 2. NEGATIVE: h2 -> h1 (intel->amd) must be refused ############"
R=$(H -X POST "$API/v1/sandboxes/$SBX/migrate" -d "{\"target_host_id\":\"$H1\"}")
echo "  resp: $R"
echo "$R" | grep -qi "cross-microarch" && [ "$(stateof "$SBX")" = running ] && [ "$(hostof "$SBX")" = "$H2" ] && echo "  OK refused + untouched" || { echo "  FAIL negative"; PASS=0; }
H -X DELETE "$API/v1/sandboxes/$SBX" >/dev/null 2>&1; SBX=""

echo "############ 3. DRAIN h2 -> all VMs evacuate to waw-3 ############"
psql_ "UPDATE hosts SET state='draining' WHERE id='$W3' AND state='ready';">/dev/null  # force both onto h2
A=$(newsbx); B=$(newsbx); DRAINSBX=("$A" "$B")
waitrun "$A"; waitrun "$B"
psql_ "UPDATE hosts SET state='ready' WHERE id='$W3' AND state='draining';">/dev/null  # waw-3 now a valid target
echo "  created $A (host=$(hostof "$A")) $B (host=$(hostof "$B"))"
ma="DA_$(date +%s)"; mb="DB_$(date +%s)"; ex "$A" "echo $ma>/root/m.txt;sync">/dev/null; ex "$B" "echo $mb>/root/m.txt;sync">/dev/null
echo "  dry-run plan:"; H -X POST "$API/v1/admin/hosts/$H2/drain" -d '{"dry_run":true}' | jq -c '{candidates,running,plan}'
echo "  draining h2..."
DR=$(H -X POST "$API/v1/admin/hosts/$H2/drain" -d '{}')
echo "  drain resp: $(echo "$DR"|jq -c '{drained,running,moved:[.moved[].to],failed}')"
ha=$(hostof "$A"); hb=$(hostof "$B")
[ "$ha" = "$W3" ] && [ "$hb" = "$W3" ] && [ "$(stateof "$A")" = running ] && [ "$(stateof "$B")" = running ] && echo "  OK both on waw-3 running" || { echo "  FAIL drain: A on $ha($(stateof "$A")), B on $hb($(stateof "$B"))"; PASS=0; }
[ "$(mk "$A")" = "$ma" ] && [ "$(mk "$B")" = "$mb" ] && echo "  OK markers survived drain" || { echo "  FAIL drain markers"; PASS=0; }
psql_ "UPDATE hosts SET state='ready' WHERE id='$H2' AND state='draining';">/dev/null

echo "############ RESULT: $([ $PASS -eq 1 ] && echo PASS || echo FAIL) ############"
[ $PASS -eq 1 ]
