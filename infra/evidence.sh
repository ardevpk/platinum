#!/usr/bin/env bash
# FMEA fix EVIDENCE (prod-safe: pt-base on h2/waw-3, never kortix prod).
set -uo pipefail
API=http://127.0.0.1:3000
TOK=$(sudo grep -oP 'ADMIN_TOKEN=\K.*' /etc/platinum.env|tr -d '"')
DBURL=$(sudo grep -oP 'DATABASE_URL=\K.*' /etc/platinum.env|tr -d '"')
H2KEY=$(cat /tmp/h2key.txt|tr -d '\n')
A(){ curl -s -H "Authorization: Bearer $TOK" -H "Content-Type: application/json" "$@"; }   # admin
psql_(){ psql "$DBURL" -P pager=off -tAc "$1"; }
H1=host_01KRH0M736M3GRFRB04DFBQF7Z; H2=host_01KRH0E7EYE0D87VM5GG79556K; W3=host_7YDPWKFSYGXF2DX956SAPQTMS9
PASS=1; SBX=""
st(){ psql_ "SELECT state FROM sandboxes WHERE id='$1';"; }
cleanup(){ echo "== cleanup =="; [ -n "$SBX" ] && A -X DELETE "$API/v1/sandboxes/$SBX">/dev/null 2>&1; psql_ "UPDATE hosts SET state='ready' WHERE id IN ('$H1','$W3') AND state='draining';">/dev/null; echo done; }
trap cleanup EXIT

echo "######## T1 — G1: cross-tenant snap-refs rejected, own accepted ########"
psql_ "UPDATE hosts SET state='draining' WHERE id='$H1' AND state='ready';">/dev/null
SBX=$(A -X POST "$API/v1/sandboxes?wait_for_state=running" -d '{"template":"pt-base","cpu":1,"ram_mb":512,"metadata":{"e2e":"evi"}}'|jq -r '.id//empty')
for i in $(seq 1 40); do [ "$(st "$SBX")" = running ] && break; sleep 1; done
psql_ "UPDATE hosts SET state='ready' WHERE id='$H1' AND state='draining';">/dev/null
SR(){ curl -s -o /dev/null -w '%{http_code}' -X POST -H "Authorization: Bearer $H2KEY" -H "Content-Type: application/json" "$API/internal/hosts/$H2/sandboxes/$SBX/snap-refs" -d "$1"; }
forged=$(SR '{"rootfsManifestKey":"prod/vms/sbx_VICTIM00000000000000000000/rootfs.manifest","memManifestKey":"prod/vms/sbx_VICTIM00000000000000000000/memory.manifest","s3Bucket":"platinum","rootfsSizeBytes":1,"memSizeBytes":1}')
valid=$(SR "{\"rootfsManifestKey\":\"prod/vms/$SBX/rootfs.manifest\",\"memManifestKey\":\"prod/vms/$SBX/memory.manifest\",\"s3Bucket\":\"platinum\",\"rootfsSizeBytes\":1,\"memSizeBytes\":1}")
echo "  forged (other-sandbox manifest) → HTTP $forged   (want 403)"
echo "  valid  (own-sandbox manifest)   → HTTP $valid   (want 200)"
[ "$forged" = "403" ] && [ "$valid" = "200" ] && echo "  PASS: cross-tenant snap-refs blocked, own accepted" || { echo "  FAIL"; PASS=0; }
A -X DELETE "$API/v1/sandboxes/$SBX">/dev/null 2>&1; SBX=""

echo "######## T9 — G7a: malformed maintenance.restartAfter must NOT crash the reconcile cycle ########"
psql_ "UPDATE hosts SET state='draining' WHERE id='$H1' AND state='ready';">/dev/null
SBX=$(A -X POST "$API/v1/sandboxes?wait_for_state=running" -d '{"template":"pt-base","cpu":1,"ram_mb":512,"metadata":{"e2e":"evi"}}'|jq -r '.id//empty')
for i in $(seq 1 40); do [ "$(st "$SBX")" = running ] && break; sleep 1; done
psql_ "UPDATE hosts SET state='ready' WHERE id='$H1' AND state='draining';">/dev/null
A -X POST "$API/v1/sandboxes/$SBX/migrate" -d "{\"target_host_id\":\"$W3\"}">/dev/null
A -X POST "$API/v1/sandboxes/$SBX/stop?wait_for_state=stopped">/dev/null; for i in $(seq 1 40); do [ "$(st "$SBX")" = stopped ] && break; sleep 1; done
# inject a malformed (non-numeric) restartAfter + draining host
psql_ "UPDATE sandboxes SET metadata = jsonb_set(metadata,'{maintenance}','{\"reason\":\"malformed\",\"restartAfter\":\"soon\"}'::jsonb) WHERE id='$SBX';">/dev/null
psql_ "UPDATE hosts SET state='draining' WHERE id='$W3' AND state='ready';">/dev/null
echo "  injected restartAfter='soon' on $SBX (stopped on waw-3, draining); watching reconciler 25s..."
sleep 25
errs=$(sudo journalctl -u 'platinum-control-plane@*' --since '30 sec ago' --no-pager 2>/dev/null | grep -iE 'cycle err.*bigint|invalid input syntax.*bigint|cycle err.*maintenance' | wc -l)
drained=$(sudo journalctl -u 'platinum-control-plane@*' --since '30 sec ago' --no-pager 2>/dev/null | grep -c 'reconciler' || true)
echo "  reconciler cast/cycle errors in last 30s: $errs (want 0); reconciler log lines: $drained (cycle alive)"
[ "$errs" = "0" ] && echo "  PASS: malformed row did NOT crash the cycle (regex guard skips it)" || { echo "  FAIL: cycle errored on the cast"; PASS=0; }

echo "######## RESULT: $([ $PASS -eq 1 ] && echo PASS || echo FAIL) ########"
[ $PASS -eq 1 ]
