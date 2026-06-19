#!/usr/bin/env bash
PK=$(grep '^PLATINUM_API_KEY=' /Users/vukasinkubet/dev/comp/apps/api/.env.local | head -1 | cut -d= -f2-)
K=~/.ssh/platinum_prod_ed25519
H() { ssh -i "$K" -o StrictHostKeyChecking=no -o ConnectTimeout=15 -o BatchMode=yes ubuntu@51.158.248.121 "$@"; }
poll() { for i in $(seq 1 100); do st=$(curl -s -m12 "https://api.platinum.dev/v1/templates" -H "Authorization: Bearer $PK" 2>/dev/null | python3 -c "import sys,json;d=json.load(sys.stdin);t=d if isinstance(d,list) else d.get('templates',[]);print(next((x.get('state') for x in t if x.get('name')=='$1'),'?'))" 2>/dev/null); [ "$st" = ready ] && { echo "  ready ~$((i*5))s"; return; }; [ "$st" = failed ] && { echo "  FAILED"; return; }; sleep 5; done; }

echo "=== KORTIX-DEFAULT real stateful footprint (per materialized snapshot) ==="
H 'for d in /var/platinum/data/snapshot-templates/*/; do rf=$(sudo du -sh "$d/rootfs-template.ext4" 2>/dev/null|cut -f1); mr=$(sudo ls -la "$d/memory-ranges" 2>/dev/null|awk "{printf \"%.1fG\", \$5/1073741824}"); echo "  $(basename $d): rootfs=$rf mem=$mr"; done'
echo "  cas-chunks total (deduped, all snapshots): $(H "sudo du -sh /var/platinum/data/cas-chunks 2>/dev/null|cut -f1")"
echo "  df: $(H "df -BG /var/platinum/data|tail -1|awk '{print \$3\" used / \"\$4\" free\"}'")"

echo "=== BUILD from-image STATEFUL (python http.server) ==="
cat > /tmp/fi.json <<EOF
{"name":"stateful-probe","image":"python:3.12-slim","entrypoint":"python3 -m http.server 8000","capture":"stateful","captureCondition":{"http":{"port":8000,"path":"/"}}}
EOF
r=$(curl -s -m30 -X POST "https://api.platinum.dev/v1/templates/from-image" -H "Authorization: Bearer $PK" -H 'Content-Type: application/json' --data @/tmp/fi.json)
echo "  resp: $(echo "$r"|head -c 150)"; poll stateful-probe
echo "  chunk uploads (rootfs + memory, new vs total = dedup):"
H 'sudo journalctl -u platinum-host-agent --no-pager -n 60 2>/dev/null | grep -iE "\[cas\] uploaded|stateful-tpl.*built" | tail -4 | sed "s/^.*]: /    /"'
echo "  new snapshot dir size:"; H 'sudo du -sh /var/platinum/data/snapshot-templates/* 2>/dev/null | tail -1'

echo "=== WARM-FORK from the stateful custom template ==="
SBX=$(curl -s -m90 -X POST "https://api.platinum.dev/v1/sandboxes?wait_for_state=running" -H "Authorization: Bearer $PK" -H 'Content-Type: application/json' -d '{"template":"stateful-probe","type":"ephemeral","auto_stop_minutes":5}' 2>/dev/null | python3 -c "import sys,json;print(json.load(sys.stdin).get('id',''))")
echo "  sbx=$SBX"; sleep 2
H 'sudo journalctl -u platinum-host-agent --no-pager -n 30 2>/dev/null | grep -iE "restore_clone|restoreClone" | tail -2 | sed "s/^.*]: /    /"'
curl -s -m15 -X DELETE "https://api.platinum.dev/v1/sandboxes/$SBX" -H "Authorization: Bearer $PK" >/dev/null 2>&1

echo "=== from-spec capture:stateful → stateful or rootfs-only? ==="
cat > /tmp/fs.json <<EOF
{"name":"spec-stateful-probe","base_image":"python:3.12-slim","steps":[{"op":"run","cmd":"true"}],"entrypoint":"python3 -m http.server 8000","capture":"stateful","captureCondition":{"http":{"port":8000,"path":"/"}}}
EOF
r2=$(curl -s -m30 -X POST "https://api.platinum.dev/v1/templates/from-spec" -H "Authorization: Bearer $PK" -H 'Content-Type: application/json' --data @/tmp/fs.json)
echo "  resp: $(echo "$r2"|head -c 150)"; poll spec-stateful-probe
echo "  did from-spec create a memory snapshot? (stateful-tpl built log = yes):"
H 'sudo journalctl -u platinum-host-agent --no-pager -n 40 2>/dev/null | grep -iE "spec-stateful|stateful-tpl.*built|chunk-upload done" | tail -3 | sed "s/^.*]: /    /"'

echo "=== cleanup ==="
for n in stateful-probe spec-stateful-probe; do id=$(curl -s -m12 "https://api.platinum.dev/v1/templates" -H "Authorization: Bearer $PK" 2>/dev/null | python3 -c "import sys,json;d=json.load(sys.stdin);t=d if isinstance(d,list) else d.get('templates',[]);print(next((x.get('id') for x in t if x.get('name')=='$n'),''))" 2>/dev/null); [ -n "$id" ] && curl -s -m15 -o /dev/null -w "  del $n %{http_code}\n" -X DELETE "https://api.platinum.dev/v1/templates/$id" -H "Authorization: Bearer $PK"; done
echo DONE
