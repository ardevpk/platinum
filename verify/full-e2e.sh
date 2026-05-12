#!/usr/bin/env bash
# Final mega-E2E: exercises every shipped feature in one run.
# Uses ram_mb=512 to bypass the warm pool (so each create goes through the cold-boot
# path and we can deterministically verify the underlying VM mechanics).
set -uo pipefail

API=${DNAH_API_URL:-http://127.0.0.1:3000}
TOKEN=${DNAH_TOKEN:-dev_admin_token_change_me}
H="Authorization: Bearer $TOKEN"; J="Content-Type: application/json"
PASS=0; FAIL=0

run() {
  local name="$1"; shift
  local out
  out=$("$@" 2>&1) && { PASS=$((PASS+1)); printf "  \033[32m✓\033[0m %s\n" "$name"; return 0; } \
                  || { FAIL=$((FAIL+1)); printf "  \033[31m✗\033[0m %s\n     %s\n" "$name" "$(echo "$out" | head -2)"; return 1; }
}

curl_json() { curl -fsS "$@"; }

echo "════════════════════════════════════════════════════════════════"
echo " DaytoNah full mega-E2E"
echo "════════════════════════════════════════════════════════════════"

echo
echo "── 1. Provisioning ──"
RESP=$(curl_json -X POST $API/v1/sandboxes -H "$H" -H "$J" -d '{"template":"dnah-base","ram_mb":512,"cpu":1,"disk_gb":1,"ssh_keys":[]}')
ID=$(echo "$RESP" | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
echo "  sandbox: $ID"

for i in $(seq 1 200); do
  S=$(curl_json $API/v1/sandboxes/$ID -H "$H" | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])')
  [ "$S" = "running" ] && break
  sleep 0.05
done
[ "$S" = "running" ] && PASS=$((PASS+1)) && echo "  ✓ sandbox reached running" || { FAIL=$((FAIL+1)); echo "  ✗ never reached running ($S)"; exit 1; }

INFO=$(curl_json $API/v1/sandboxes/$ID -H "$H")
IP=$(echo "$INFO" | python3 -c 'import json,sys;print(json.load(sys.stdin)["internalIp"])')
echo "  internal IP: $IP"

echo
echo "── 2. Exec ──"
R=$(curl_json -X POST $API/v1/sandboxes/$ID/exec -H "$H" -H "$J" --data-binary '{"cmd":["uname","-a"]}')
echo "$R" | grep -q "Linux" && PASS=$((PASS+1)) && echo "  ✓ exec uname returned kernel info" || { FAIL=$((FAIL+1)); echo "  ✗ exec failed: $R"; }

echo
echo "── 3. File API (write + read + stat + list + mkdir + delete) ──"
echo -n "hello-e2e-$(date +%s)" > /tmp/_in
SHA1=$(sha256sum /tmp/_in | awk '{print $1}')
curl_json -X PUT "$API/v1/sandboxes/$ID/files?path=/root/marker.txt" -H "$H" --data-binary @/tmp/_in >/dev/null
PASS=$((PASS+1)); echo "  ✓ PUT /root/marker.txt"

curl_json "$API/v1/sandboxes/$ID/files?path=/root/marker.txt" -H "$H" -o /tmp/_out
SHA2=$(sha256sum /tmp/_out | awk '{print $1}')
[ "$SHA1" = "$SHA2" ] && PASS=$((PASS+1)) && echo "  ✓ GET roundtrip sha matches" || FAIL=$((FAIL+1))

curl_json "$API/v1/sandboxes/$ID/files/stat?path=/root/marker.txt" -H "$H" | grep -q '"size"' && PASS=$((PASS+1)) && echo "  ✓ stat" || FAIL=$((FAIL+1))
curl_json "$API/v1/sandboxes/$ID/files/list?path=/root" -H "$H" | grep -q "marker.txt" && PASS=$((PASS+1)) && echo "  ✓ list /root" || FAIL=$((FAIL+1))
curl_json -X POST "$API/v1/sandboxes/$ID/files/mkdir?path=/root/nested/dir" -H "$H" >/dev/null
curl_json "$API/v1/sandboxes/$ID/files/list?path=/root/nested" -H "$H" | grep -q '"dir"' && PASS=$((PASS+1)) && echo "  ✓ mkdir nested" || FAIL=$((FAIL+1))
curl_json -X DELETE "$API/v1/sandboxes/$ID/files?path=/root/nested&recurse=true" -H "$H" >/dev/null && PASS=$((PASS+1)) && echo "  ✓ delete recursive" || FAIL=$((FAIL+1))

echo
echo "── 4. Port expose + HTTP proxy ──"
curl_json -X POST $API/v1/sandboxes/$ID/exec -H "$H" -H "$J" --data-binary '{"cmd":["sh","-c","cd /tmp; mkdir -p www; echo MARKER > www/index.html; cd www; nohup python3 -m http.server 8000 >/tmp/http.log 2>&1 &"]}' >/dev/null
sleep 1
EXP=$(curl_json -X POST $API/v1/sandboxes/$ID/expose -H "$H" -H "$J" -d '{"port":8000,"public":true}')
URL=$(echo "$EXP" | python3 -c 'import json,sys;print(json.load(sys.stdin)["url"])')
echo "  exposed: $URL"
B=$(curl_json -m 5 "$URL/index.html")
[ "$B" = "MARKER" ] && PASS=$((PASS+1)) && echo "  ✓ HTTP proxy returns MARKER" || { FAIL=$((FAIL+1)); echo "  ✗ HTTP proxy: '$B'"; }

echo
echo "── 5. Snapshot ──"
SNAP=$(curl_json -X POST $API/v1/sandboxes/$ID/snapshot -H "$H" -H "$J" -d '{}')
SNAP_ID=$(echo "$SNAP" | python3 -c 'import json,sys;print(json.load(sys.stdin).get("id","")) ' 2>/dev/null)
[ -n "$SNAP_ID" ] && PASS=$((PASS+1)) && echo "  ✓ snapshot: $SNAP_ID" || { FAIL=$((FAIL+1)); echo "  ✗ snapshot: $SNAP"; }

echo
echo "── 6. Stop/start (identity preserved) ──"
curl_json -X POST $API/v1/sandboxes/$ID/stop -H "$H" >/dev/null
for i in $(seq 1 200); do
  S=$(curl_json $API/v1/sandboxes/$ID -H "$H" | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])')
  [ "$S" = "stopped" ] && break; sleep 0.05
done
[ "$S" = "stopped" ] && PASS=$((PASS+1)) && echo "  ✓ stopped" || { FAIL=$((FAIL+1)); echo "  ✗ never stopped ($S)"; }

curl_json -X POST $API/v1/sandboxes/$ID/start -H "$H" >/dev/null
for i in $(seq 1 600); do
  S=$(curl_json $API/v1/sandboxes/$ID -H "$H" | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])')
  [ "$S" = "running" ] || [ "$S" = "failed-start" ] && break; sleep 0.05
done
[ "$S" = "running" ] && PASS=$((PASS+1)) && echo "  ✓ restarted" || { FAIL=$((FAIL+1)); echo "  ✗ restart failed ($S)"; }

INFO2=$(curl_json $API/v1/sandboxes/$ID -H "$H")
IP2=$(echo "$INFO2" | python3 -c 'import json,sys;print(json.load(sys.stdin)["internalIp"])')
[ "$IP" = "$IP2" ] && PASS=$((PASS+1)) && echo "  ✓ same IP ($IP)" || { FAIL=$((FAIL+1)); echo "  ✗ IP changed: $IP → $IP2"; }

# wait for invm-agent to be reachable on the resumed VM
for i in $(seq 1 60); do
  R=$(curl -fsS -X POST $API/v1/sandboxes/$ID/exec -H "$H" -H "$J" --data-binary '{"cmd":["true"]}' 2>/dev/null)
  echo "$R" | grep -q '"ok":true' && break; sleep 0.2
done

GOT=$(curl_json "$API/v1/sandboxes/$ID/files?path=/root/marker.txt" -H "$H")
[ "$(cat /tmp/_in)" = "$GOT" ] && PASS=$((PASS+1)) && echo "  ✓ marker file survived stop/start" || { FAIL=$((FAIL+1)); echo "  ✗ marker mismatch"; }

echo
echo "── 7. Archive / unarchive ──"
curl_json -X POST $API/v1/sandboxes/$ID/stop -H "$H" >/dev/null
for i in $(seq 1 200); do
  S=$(curl_json $API/v1/sandboxes/$ID -H "$H" | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])')
  [ "$S" = "stopped" ] && break; sleep 0.05
done

curl_json -X POST $API/v1/sandboxes/$ID/archive -H "$H" >/dev/null
for i in $(seq 1 200); do
  S=$(curl_json $API/v1/sandboxes/$ID -H "$H" | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])')
  [ "$S" = "archived" ] && break; sleep 0.05
done
[ "$S" = "archived" ] && PASS=$((PASS+1)) && echo "  ✓ archived" || { FAIL=$((FAIL+1)); echo "  ✗ archive failed ($S)"; }

curl_json -X POST $API/v1/sandboxes/$ID/start -H "$H" >/dev/null  # auto-unarchives
for i in $(seq 1 600); do
  S=$(curl_json $API/v1/sandboxes/$ID -H "$H" | python3 -c 'import json,sys;print(json.load(sys.stdin)["state"])')
  [ "$S" = "running" ] || [ "$S" = "failed-start" ] && break; sleep 0.05
done
[ "$S" = "running" ] && PASS=$((PASS+1)) && echo "  ✓ unarchived + restarted" || { FAIL=$((FAIL+1)); echo "  ✗ unarchive failed ($S)"; }

# wait + verify marker persists across archive
for i in $(seq 1 60); do
  R=$(curl -fsS -X POST $API/v1/sandboxes/$ID/exec -H "$H" -H "$J" --data-binary '{"cmd":["true"]}' 2>/dev/null)
  echo "$R" | grep -q '"ok":true' && break; sleep 0.2
done
GOT=$(curl_json "$API/v1/sandboxes/$ID/files?path=/root/marker.txt" -H "$H")
[ "$(cat /tmp/_in)" = "$GOT" ] && PASS=$((PASS+1)) && echo "  ✓ marker file survived archive+unarchive" || { FAIL=$((FAIL+1)); echo "  ✗ marker mismatch after archive"; }

echo
echo "── 8. Billing roll-up ──"
USAGE=$(curl_json $API/v1/billing/usage -H "$H")
echo "$USAGE" | grep -q '"total_micros"' && PASS=$((PASS+1)) && echo "  ✓ billing endpoint returns rollup" || FAIL=$((FAIL+1))
USD=$(echo "$USAGE" | python3 -c 'import json,sys;print(json.load(sys.stdin)["total_usd"])')
echo "  total_usd: $USD"

echo
echo "── 9. Cleanup ──"
curl_json -X DELETE $API/v1/sandboxes/$ID -H "$H" >/dev/null && PASS=$((PASS+1)) && echo "  ✓ deleted"

rm -f /tmp/_in /tmp/_out
echo
echo "════════════════════════════════════════════════════════════════"
echo "  RESULT: $PASS passed, $FAIL failed"
echo "════════════════════════════════════════════════════════════════"
exit $FAIL
