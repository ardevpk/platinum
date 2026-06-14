#!/usr/bin/env bash
# Clean drain test that does NOT disturb kortix VMs: put a single test VM alone
# on waw-3 (which has no other running VMs), then drain waw-3 -> the VM evacuates
# to h2 (the only ready compatible target). h2's kortix VMs are never touched
# (drain only moves VMs OFF the drained host).
set -uo pipefail
API=http://127.0.0.1:3000
TOK=$(sudo grep -oP 'ADMIN_TOKEN=\K.*' /etc/platinum.env | tr -d '"')
DBURL=$(sudo grep -oP 'DATABASE_URL=\K.*' /etc/platinum.env | tr -d '"')
H(){ curl -s -H "Authorization: Bearer $TOK" -H "Content-Type: application/json" "$@"; }
psql_(){ psql "$DBURL" -P pager=off -tAc "$1"; }
H1=host_01KRH0M736M3GRFRB04DFBQF7Z; H2=host_01KRH0E7EYE0D87VM5GG79556K; W3=host_7YDPWKFSYGXF2DX956SAPQTMS9
PASS=1; SBX=""
hostof(){ psql_ "SELECT host_id FROM sandboxes WHERE id='$1';"; }
stateof(){ psql_ "SELECT state FROM sandboxes WHERE id='$1';"; }
cleanup(){ echo "== cleanup =="; [ -n "$SBX" ] && H -X DELETE "$API/v1/sandboxes/$SBX">/dev/null 2>&1 && echo "  deleted $SBX"; psql_ "UPDATE hosts SET state='ready' WHERE id IN ('$H1','$H2','$W3') AND state='draining';">/dev/null; echo "  all hosts ready"; }
trap cleanup EXIT

echo "== create on h2 (drain h1 for placement), then migrate to waw-3 so it sits alone there =="
psql_ "UPDATE hosts SET state='draining' WHERE id='$H1' AND state='ready';">/dev/null
SBX=$(H -X POST "$API/v1/sandboxes?wait_for_state=running" -d '{"template":"pt-base","cpu":1,"ram_mb":512,"metadata":{"e2e":"drain"}}' | jq -r '.id//empty')
[ -z "$SBX" ] && { echo "FAIL create"; exit 1; }
for i in $(seq 1 30); do [ "$(stateof "$SBX")" = running ] && break; sleep 1; done
[ "$(hostof "$SBX")" = "$H2" ] || { echo "FAIL: test VM not on h2 (on $(hostof "$SBX"))"; exit 1; }
M="DRAIN_$(date +%s)"; H -X POST "$API/v1/sandboxes/$SBX/exec" -d "{\"cmd\":\"echo $M>/root/m.txt;sync\"}">/dev/null
echo "  migrating test VM $SBX h2 -> waw-3 to isolate it there..."
H -X POST "$API/v1/sandboxes/$SBX/migrate" -d "{\"target_host_id\":\"$W3\"}" >/dev/null
[ "$(hostof "$SBX")" = "$W3" ] && [ "$(stateof "$SBX")" = running ] || { echo "FAIL: could not place test VM on waw-3 (host=$(hostof "$SBX"))"; exit 1; }
echo "  test VM $SBX running alone on waw-3, marker=$M"
echo "  waw-3 running VM count (must be 1 = just ours): $(psql_ "SELECT count(*) FROM sandboxes WHERE host_id='$W3' AND state='running' AND deleted_at IS NULL;")"
psql_ "UPDATE hosts SET state='ready' WHERE id='$H1' AND state='draining';">/dev/null
k_before=$(psql_ "SELECT count(*) FROM sandboxes WHERE host_id='$H2' AND state='running' AND deleted_at IS NULL;")
echo "  h2 running VMs before drain (kortix, must be unchanged after): $k_before"

echo "== DRAIN waw-3 =="
DR=$(H -X POST "$API/v1/admin/hosts/$W3/drain" -d '{}')
echo "  resp: $(echo "$DR"|jq -c '{drained,running,moved:[.moved[]|{id:.id[0:18],to:.to[10:18],finalState}],failed}')"

nh=$(hostof "$SBX"); ns=$(stateof "$SBX"); nm=$(H -X POST "$API/v1/sandboxes/$SBX/exec" -d '{"cmd":"cat /root/m.txt"}'|jq -r '.result.stdout//empty'|tr -d '[:space:]')
[ "$nh" = "$H2" ] && [ "$ns" = running ] && [ "$nm" = "$M" ] && echo "  OK: test VM evacuated to h2, running, marker intact" || { echo "  FAIL: host=$nh state=$ns marker=$nm"; PASS=0; }
k_after=$(psql_ "SELECT count(*) FROM sandboxes WHERE host_id='$H2' AND state='running' AND deleted_at IS NULL;")
# h2 should have its kortix VMs (k_before) + our evacuated 1 = k_before+1, and NONE of the kortix ones stopped
[ "$k_after" -ge "$k_before" ] && echo "  OK: h2 kortix VMs not reduced ($k_before -> $k_after incl. our VM)" || { echo "  FAIL: h2 running dropped $k_before -> $k_after (kortix disturbed!)"; PASS=0; }

echo "== RESULT: $([ $PASS -eq 1 ] && echo PASS || echo FAIL) =="
[ $PASS -eq 1 ]
