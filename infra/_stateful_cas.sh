#!/usr/bin/env bash
# Stateful CAS dedup measurement: build 3 STATEFUL templates sharing python:3.12-slim
# with a curl-free capture condition (marker file), wait for the seedBaker to bake the
# memory snapshots, then read the chunk-upload new= (deduped chunks) + cas/snapshot deltas.
set -u
PK=$(grep '^PLATINUM_API_KEY=' /Users/vukasinkubet/dev/comp/apps/api/.env.local | head -1 | cut -d= -f2-)
K=~/.ssh/platinum_prod_ed25519
API=https://api.platinum.dev
H(){ ssh -i "$K" -o StrictHostKeyChecking=no -o ConnectTimeout=15 -o BatchMode=yes ubuntu@51.158.248.121 "$@"; }
measure(){ H 'echo "  cas=$(sudo du -sm /var/platinum/data/cas-chunks 2>/dev/null|cut -f1)M snaps=$(sudo du -sm /var/platinum/data/snapshot-templates 2>/dev/null|cut -f1)M n_stateful=$(sudo ls -d /var/platinum/data/snapshot-templates/stateful-* 2>/dev/null|wc -l)"'; }
poll_ready(){ for i in $(seq 1 60); do st=$(curl -s -m12 "$API/v1/templates" -H "Authorization: Bearer $PK"|python3 -c "import sys,json;d=json.load(sys.stdin);t=d if isinstance(d,list) else d.get('templates',[]);print(next((x.get('state') for x in t if x.get('name')=='$1'),'?'))" 2>/dev/null); [ "$st" = ready ] && { echo "    template ready ~$((i*4))s"; return 0; }; [ "$st" = failed ] && { echo "    FAILED"; return 1; }; sleep 4; done; echo "    timeout"; }
wait_snaps(){ want=$1; for i in $(seq 1 75); do n=$(H 'sudo ls -d /var/platinum/data/snapshot-templates/stateful-* 2>/dev/null|wc -l'); [ "$n" -ge "$want" ] && { echo "    baked $n/$want (~$((i*4))s)"; return; }; [ $((i%5)) -eq 0 ] && echo "    baking $n/$want (~$((i*4))s)"; sleep 4; done; echo "    bake timeout ($n/$want)"; }
del(){ for nm in "$@"; do id=$(curl -s -m12 "$API/v1/templates" -H "Authorization: Bearer $PK"|python3 -c "import sys,json;d=json.load(sys.stdin);t=d if isinstance(d,list) else d.get('templates',[]);print(next((x.get('id') for x in t if x.get('name')=='$nm'),''))" 2>/dev/null); [ -n "$id" ] && curl -s -m20 -o /dev/null -w "  del $nm %{http_code}\n" -X DELETE "$API/v1/templates/$id" -H "Authorization: Bearer $PK"; done; }
build(){ nm=$1; body="{\"name\":\"$nm\",\"image\":\"python:3.12-slim\",\"entrypoint\":\"sh -c 'touch /ready && python3 -m http.server 8000'\",\"capture\":\"stateful\",\"captureCondition\":{\"cmd\":\"test -f /ready\"}}"; code=$(curl -s -m40 -o /tmp/_sr.json -w '%{http_code}' -X POST "$API/v1/templates/from-image" -H "Authorization: Bearer $PK" -H 'Content-Type: application/json' -d "$body"); echo "  build $nm -> HTTP $code"; poll_ready "$nm"; }

echo "=== pre-clean any sc-* ==="; del sc-1 sc-2 sc-3
base_n=$(H 'sudo ls -d /var/platinum/data/snapshot-templates/stateful-* 2>/dev/null|wc -l')
echo "=== BASELINE (existing stateful snaps=$base_n) ==="; measure
echo "=== build 3 STATEFUL (identical, shared python:3.12-slim, marker condition) ==="
build sc-1; build sc-2; build sc-3
echo "=== wait seedBaker to bake the 3 new snapshots ==="; wait_snaps $((base_n+3)); sleep 6
echo "=== AFTER ==="; measure
echo "=== chunk-upload logs (new=DEDUPED chunks actually uploaded per snapshot) ==="
H 'sudo journalctl -u platinum-host-agent --since "10 min ago" --no-pager 2>/dev/null | grep -iE "\[cas\] uploaded|chunk-upload done" | tail -16 | sed "s/^.*]: /    /"'
echo "=== 3 newest snapshot materialized sizes (full host-local files) ==="
H 'for d in $(sudo ls -dt /var/platinum/data/snapshot-templates/stateful-*/ 2>/dev/null|head -3); do echo "    $(basename $d): rootfs=$(sudo du -sh "$d"rootfs-template.ext4 2>/dev/null|cut -f1) mem=$(sudo du -sh "$d"memory-ranges 2>/dev/null|cut -f1)"; done'
echo "=== warm-fork sc-1 (verify the stateful template restores) ==="
SBX=$(curl -s -m90 -X POST "$API/v1/sandboxes?wait_for_state=running" -H "Authorization: Bearer $PK" -H 'Content-Type: application/json' -d '{"template":"sc-1","type":"ephemeral","auto_stop_minutes":5}'|python3 -c "import sys,json;d=json.load(sys.stdin);print(d.get('id','')+' '+str(d.get('state','')))" 2>/dev/null)
echo "  sandbox: $SBX"
sid=$(echo "$SBX"|awk '{print $1}'); [ -n "$sid" ] && curl -s -m15 -o /dev/null -X DELETE "$API/v1/sandboxes/$sid" -H "Authorization: Bearer $PK"
echo "=== CLEANUP ==="; del sc-1 sc-2 sc-3
echo DONE
