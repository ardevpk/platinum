#!/usr/bin/env bash
# Load test: build N cold custom templates (the REAL custom-template path:
# capture:none, host-local rootfs + CAS-chunked) sharing python:3.12-slim, as the
# kortix org (enterprise tier, templates=500). Proves the quota now exceeds the old
# 10 cap and measures CAS dedup (deduped cas-chunks vs full materialized rootfs).
set -u
PK=$(grep '^PLATINUM_API_KEY=' /Users/vukasinkubet/dev/comp/apps/api/.env.local | head -1 | cut -d= -f2-)
K=~/.ssh/platinum_prod_ed25519
API=https://api.platinum.dev
N=${1:-12}
H() { ssh -i "$K" -o StrictHostKeyChecking=no -o ConnectTimeout=15 -o BatchMode=yes ubuntu@51.158.248.121 "$@"; }
measure() { H 'echo "df_used=$(df -BM /var/platinum/data|tail -1|awk "{print \$3}") cas=$(sudo du -sm /var/platinum/data/cas-chunks 2>/dev/null|cut -f1)M tpls_dir=$(sudo du -sm /var/platinum/data/templates 2>/dev/null|cut -f1)M n_tpl_dirs=$(sudo ls /var/platinum/data/templates 2>/dev/null|wc -l)"'; }
post() { curl -s -m40 -o /tmp/_r.json -w '%{http_code}' -X POST "$API/v1/templates/from-spec" -H "Authorization: Bearer $PK" -H 'Content-Type: application/json' -d "$1"; }
ready_of() { curl -s -m12 "$API/v1/templates" -H "Authorization: Bearer $PK" 2>/dev/null | python3 -c "import sys,json;d=json.load(sys.stdin);t=d if isinstance(d,list) else d.get('templates',[]);print(sum(1 for x in t if str(x.get('name','')).startswith('pt-load-') and x.get('state')=='ready'))"; }
state_of() { curl -s -m12 "$API/v1/templates" -H "Authorization: Bearer $PK" 2>/dev/null | python3 -c "import sys,json;d=json.load(sys.stdin);t=d if isinstance(d,list) else d.get('templates',[]);print(next((x.get('state') for x in t if x.get('name')=='$1'),'?'))"; }

echo "=== BASELINE (host storage) ==="; measure

echo "=== FIRE $N cold custom builds (shared python:3.12-slim, unique layer each) ==="
ok=0; cap=0; other=0
for i in $(seq 1 "$N"); do
  nm=$(printf 'pt-load-%02d' "$i")
  body="{\"name\":\"$nm\",\"base_image\":\"python:3.12-slim\",\"steps\":[{\"op\":\"run\",\"cmd\":\"echo $nm > /loadtest\"}],\"entrypoint\":\"sleep infinity\"}"
  code=$(post "$body")
  case "$code" in
    200|201|202) ok=$((ok+1)); tag="ok($code)" ;;
    429)     cap=$((cap+1)); tag="QUOTA-429 $(python3 -c "import json;d=json.load(open('/tmp/_r.json'));print(d.get('error',''))" 2>/dev/null)" ;;
    *)       other=$((other+1)); tag="HTTP $code $(head -c 120 /tmp/_r.json)" ;;
  esac
  echo "  $nm -> $tag"
  sleep 0.4
done
echo "  POST results: ok=$ok quota429=$cap other=$other  (any 429 with the NEW tier = FAIL)"

echo "=== poll builds -> ready (max ~4m) ==="
for s in $(seq 1 80); do r=$(ready_of); echo -ne "  ready $r/$N  (~$((s*3))s)\r"; [ "$r" -ge "$ok" ] && { echo; break; }; sleep 3; done

echo "=== AFTER batch (host storage) ==="; measure
echo "  ^ compare cas (deduped CAS store) vs tpls_dir (full materialized rootfs per template) — dedup shows in cas growth being ≪ N×rootfs"

echo "=== BOUNDARY PROOF: build one more while used is well past the old cap of 10 ==="
nm="pt-load-boundary"
body="{\"name\":\"$nm\",\"base_image\":\"python:3.12-slim\",\"steps\":[{\"op\":\"run\",\"cmd\":\"echo boundary > /loadtest\"}],\"entrypoint\":\"sleep infinity\"}"
code=$(post "$body"); case "$code" in 200|201|202) echo "  build at used≫10 -> HTTP $code  OK — old cap of 10 would have 429ed";; *) echo "  build at used≫10 -> HTTP $code  UNEXPECTED: $(head -c 160 /tmp/_r.json)";; esac

echo "=== SPAWN from pt-load-01 (verify a load template actually runs) ==="
SBX=$(curl -s -m90 -X POST "$API/v1/sandboxes?wait_for_state=running" -H "Authorization: Bearer $PK" -H 'Content-Type: application/json' -d '{"template":"pt-load-01","type":"ephemeral","auto_stop_minutes":5}' 2>/dev/null | python3 -c "import sys,json;d=json.load(sys.stdin);print(d.get('id','')+' '+str(d.get('state','')))" 2>/dev/null)
echo "  sandbox: $SBX"
sid=$(echo "$SBX" | awk '{print $1}'); [ -n "$sid" ] && curl -s -m15 -o /dev/null -X DELETE "$API/v1/sandboxes/$sid" -H "Authorization: Bearer $PK" && echo "  (spawned sandbox deleted)"

echo "=== CLEANUP test templates ==="
for nm in $(seq -f 'pt-load-%02g' 1 "$N") pt-load-boundary; do
  id=$(curl -s -m12 "$API/v1/templates" -H "Authorization: Bearer $PK" 2>/dev/null | python3 -c "import sys,json;d=json.load(sys.stdin);t=d if isinstance(d,list) else d.get('templates',[]);print(next((x.get('id') for x in t if x.get('name')=='$nm'),''))" 2>/dev/null)
  [ -n "$id" ] && curl -s -m15 -o /dev/null -w "  del $nm %{http_code}\n" -X DELETE "$API/v1/templates/$id" -H "Authorization: Bearer $PK"
done
echo DONE
