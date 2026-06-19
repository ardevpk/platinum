#!/usr/bin/env bash
# Empirical CAS dedup test: build 3 stateful templates sharing python:3.12-slim,
# measure cas-chunks + materialized snapshot + df growth after each.
PK=$(grep '^PLATINUM_API_KEY=' /Users/vukasinkubet/dev/comp/apps/api/.env.local | head -1 | cut -d= -f2-)
K=~/.ssh/platinum_prod_ed25519
H() { ssh -i "$K" -o StrictHostKeyChecking=no -o ConnectTimeout=15 -o BatchMode=yes ubuntu@51.158.248.121 "$@"; }
measure() { H 'echo "  df_used_avail=$(df -BM /var/platinum/data|tail -1|awk "{print \$3\"/\"\$4}") cas=$(sudo du -sm /var/platinum/data/cas-chunks 2>/dev/null|cut -f1)M snaps=$(sudo du -sm /var/platinum/data/snapshot-templates 2>/dev/null|cut -f1)M n_snaps=$(sudo ls /var/platinum/data/snapshot-templates 2>/dev/null|wc -l)"'; }
echo "=== BASELINE ==="; measure
NAMES=""
for pkg in requests flask numpy; do
  cat > /tmp/cs.json <<EOF
{"name":"cas-test-$pkg","base_image":"python:3.12-slim","steps":[{"op":"pip","packages":["$pkg"]}],"entrypoint":"python3 -m http.server 8000","capture":"stateful","captureCondition":{"http":{"port":8000,"path":"/"}}}
EOF
  r=$(curl -s -m30 -X POST "https://api.platinum.dev/v1/templates/from-spec" -H "Authorization: Bearer $PK" -H 'Content-Type: application/json' --data @/tmp/cs.json)
  nm=$(echo "$r" | python3 -c "import sys,json;print(json.load(sys.stdin).get('name',''))" 2>/dev/null)
  st0=$(echo "$r" | python3 -c "import sys,json;print(json.load(sys.stdin).get('state',''))" 2>/dev/null)
  echo "=== build cas-test-$pkg -> name=$nm state=$st0 ==="
  [ -z "$nm" ] && { echo "  FAILED: $(echo "$r"|head -c 250)"; continue; }
  NAMES="$NAMES $nm"
  for i in $(seq 1 100); do st=$(curl -s -m12 "https://api.platinum.dev/v1/templates" -H "Authorization: Bearer $PK" 2>/dev/null | python3 -c "import sys,json;d=json.load(sys.stdin);t=d if isinstance(d,list) else d.get('templates',[]);print(next((x.get('state') for x in t if x.get('name')=='$nm'),'?'))" 2>/dev/null); [ "$st" = ready ] && { echo "  ready ~$((i*5))s"; break; }; [ "$st" = failed ] && { echo "  BUILD FAILED"; break; }; sleep 5; done
  echo "  AFTER $pkg:"; measure
  H 'sudo journalctl -u platinum-host-agent --no-pager -n 120 2>/dev/null | grep -iE "chunk|cas |dedup|materialized|uploaded|stateful-tpl.*built" | tail -3 | sed "s/^/    /"'
done
echo "=== cleanup test templates ==="
for nm in $NAMES; do
  id=$(curl -s -m12 "https://api.platinum.dev/v1/templates" -H "Authorization: Bearer $PK" 2>/dev/null | python3 -c "import sys,json;d=json.load(sys.stdin);t=d if isinstance(d,list) else d.get('templates',[]);print(next((x.get('id') for x in t if x.get('name')=='$nm'),''))" 2>/dev/null)
  [ -n "$id" ] && curl -s -m15 -o /dev/null -w "  del $nm %{http_code}\n" -X DELETE "https://api.platinum.dev/v1/templates/$id" -H "Authorization: Bearer $PK"
done
echo "DONE"
